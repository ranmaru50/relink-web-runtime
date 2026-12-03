// Strict bounded JSON reader and RFC 8785 signing input for Resolver L2.
type Json = null | boolean | string | number | Json[] | JsonObject;
export interface JsonObject { [key: string]: Json }
interface Node { value: Json; raw: string; fields?: Map<string, Node>; items?: Node[] }
export interface SignedPayload { payload: JsonObject; bytes: Uint8Array<ArrayBuffer>; signature: string; fields: ReadonlyMap<string, Node> }

export function object(x: unknown): JsonObject {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new Error("expected object");
  return x as JsonObject;
}

function jcs(x: Json): string {
  if (Array.isArray(x)) return "[" + x.map(jcs).join(",") + "]";
  if (x !== null && typeof x === "object") return "{" + Object.keys(x).sort().map(k => JSON.stringify(k) + ":" + jcs(x[k])).join(",") + "}";
  return JSON.stringify(x);
}

function parse(bytes: Uint8Array): Node {
  const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  let i = 0;
  const gap = /[ \t\r\n]*/y;
  const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const malformed = () => new Error("invalid strict JSON");
  function ws() { gap.lastIndex = i; gap.exec(s); i = gap.lastIndex; }
  function atom(): Json {
    token.lastIndex = i;
    const m = token.exec(s);
    if (!m) throw malformed();
    i = token.lastIndex;
    const x = JSON.parse(m[0]) as Json;
    if (typeof x === "number" && !Number.isFinite(x)) throw malformed();
    if (typeof x === "string" && /[\uD800-\uDFFF]/u.test(x)) throw malformed();
    return x;
  }
  function read(depth: number): Node {
    if (depth > 48) throw malformed();
    ws();
    const start = i;
    if (s[i] === "{" || s[i] === "[") {
      const isObject = s[i++] === "{";
      const end = isObject ? "}" : "]";
      const entries = new Map<string, Node>();
      const items: Node[] = [];
      const obj: JsonObject = Object.create(null);
      ws();
      if (s[i] !== end) {
        while (true) {
          if (isObject) {
            if (s[i] !== '"') throw malformed();
            const key = atom() as string;
            ws();
            if (entries.has(key) || s[i++] !== ":") throw malformed();
            const node = read(depth + 1);
            entries.set(key, node);
            obj[key] = node.value;
          } else {
            items.push(read(depth + 1));
          }
          ws();
          if (s[i] === end) break;
          if (s[i++] !== ",") throw malformed();
          ws();
        }
      }
      i++;
      const raw = s.slice(start, i);
      return isObject ? { value: obj, raw, fields: entries } : { value: items.map(x => x.value), raw, items };
    }
    const value = atom();
    return { value, raw: s.slice(start, i) };
  }
  const root = read(0);
  ws();
  if (i !== s.length) throw malformed();
  return root;
}

function envelope(node: Node | undefined): SignedPayload {
  const fields = node?.fields;
  const payload = fields?.get("payload");
  const signature = fields?.get("signature")?.value;
  if (!payload?.fields || typeof signature !== "string" || !canonicalBase64Url(signature)) throw new Error("invalid envelope");
  const canonical = jcs(payload.value);
  if (payload.fields.has("signature") || canonical !== payload.raw) throw new Error("noncanonical payload");
  return { payload: object(payload.value), fields: payload.fields, bytes: new TextEncoder().encode(canonical), signature };
}

export function statement(bytes: Uint8Array): SignedPayload { return envelope(parse(bytes)); }
export function records(bytes: Uint8Array): SignedPayload[] {
  const arr = parse(bytes).fields?.get("records")?.items;
  if (!arr?.length) throw new Error("missing authority records");
  return arr.map(envelope);
}
export function trail(record: SignedPayload): SignedPayload { return envelope(record.fields.get("transfer")); }

const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function canonicalBase64Url(x: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(x)) return false;
  const remainder = x.length % 4;
  if (remainder === 0) return true;
  const last = base64UrlAlphabet.indexOf(x.charAt(x.length - 1));
  if (remainder === 2) return (last & 15) === 0;
  return remainder === 3 && (last & 3) === 0;
}

export function b64url(x: string, length: number): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(x) || x.length !== Math.ceil(length * 8 / 6)) throw new Error("invalid base64url");
  const bytes = atob(x.replace(/-/g, "+").replace(/_/g, "/"));
  const canonical = btoa(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (bytes.length !== length || canonical !== x) throw new Error("noncanonical base64url");
  return Uint8Array.from(bytes, c => c.charCodeAt(0));
}

export function field(x: JsonObject, k: string): string {
  const value = x[k];
  if (typeof value !== "string" || !value) throw new Error("invalid field: " + k);
  return value;
}
export function uint(x: JsonObject, k: string): number {
  const value = x[k];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("invalid integer: " + k);
  return value;
}
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function absoluteUri(value: string): URL {
  if (!/^[A-Za-z][A-Za-z0-9+.\-]*:/.test(value) || /[^\x21-\x7e]|[\\"<>`{}|^]|%(?![0-9a-f]{2})/i.test(value)) {
    throw new Error("invalid absolute URI");
  }
  return new URL(value);
}
