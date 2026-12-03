import { absoluteUri, b64url, field, object, trail, uint, uuid, type JsonObject, type SignedPayload } from "./l2Wire";

import type { ResolverL2TrustAnchorBinding } from "./ResolverL2Verifier";

type Status = "current" | "retired" | "revoked" | "compromised";
interface Key {
  keyId: string; publicKey: string; algorithm: string;
  validFrom: number; validUntil: number; status: Status; revokedFrom?: number;
}
interface Common {
  anchorId: string; entityId: string; algorithm: string; epochId: string; issuedAt: number; expiresAt: number;
}
interface RecordData extends Common {
  signed: SignedPayload; generation: number; signer: string; floor: number;
  prev: unknown; keys: Map<string, Key>;
}

export class UnknownAuthority extends Error {}
export class AuthorityConflict extends Error {}
export class UnsupportedCrypto extends Error {}

export function shape(p: JsonObject, type: string): void {
  if (p.l2Version !== "0.1" || p.statementType !== type) throw new Error("unsupported L2 object");
}
export function common(p: JsonObject, type: string): Common {
  shape(p, type);
  const anchorId = field(p, "anchorId");
  const entityId = field(p, "entityId");
  const issuedAt = uint(p, "issuedAt");
  const expiresAt = uint(p, "expiresAt");
  if (!uuid.test(anchorId) || expiresAt <= issuedAt) throw new Error("invalid Anchor or validity");
  absoluteUri(entityId);
  return { anchorId, entityId, issuedAt, expiresAt, algorithm: field(p, "algorithm"), epochId: field(p, "epochId") };
}
export function keyId(id: string): string { b64url(id, 8); return id; }

export async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
}

async function verifyKey(key: Pick<Key, "algorithm" | "keyId" | "publicKey">): Promise<void> {
  if (key.algorithm !== "ed25519") throw new Error("unsupported Record key algorithm");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", b64url(key.publicKey, 32)));
  const expected = btoa(String.fromCharCode(...hash.slice(0, 8))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (key.keyId !== expected) throw new UnknownAuthority("public key does not match keyId");
}

export async function verifySignature(signed: SignedPayload, publicKey: string): Promise<boolean> {
  const bytes = b64url(publicKey, 32);
  const signature = b64url(signed.signature, 64);
  try {
    const key = await crypto.subtle.importKey("raw", bytes, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, signature, signed.bytes);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotSupportedError") throw new UnsupportedCrypto();
    throw error;
  }
}

function inWindow(k: Key, t: number): boolean { return k.validFrom <= t && t <= k.validUntil; }
function currentAt(k: Key | undefined, t: number): k is Key {
  return k?.status === "current" && inWindow(k, t);
}

async function readRecord(signed: SignedPayload): Promise<RecordData> {
  const p = signed.payload;
  const c = common(p, "authority");
  const generation = uint(p, "recordGeneration");
  const floor = uint(p, "statementFloor");
  const signer = keyId(field(p, "signerKeyId"));
  const prev = p.prevRecordDigest;
  if (c.algorithm !== "ed25519" || !Array.isArray(p.keys) || p.keys.length === 0 ||
    !(prev === null || typeof prev === "string" && /^[0-9a-f]{64}$/.test(prev))) {
    throw new Error("invalid authority payload");
  }
  const keys = new Map<string, Key>();
  for (const raw of p.keys) {
    const row = object(raw);
    const status = field(row, "status");
    if (status !== "current" && status !== "retired" && status !== "revoked" && status !== "compromised") {
      throw new Error("invalid key status");
    }
    const k: Key = {
      keyId: keyId(field(row, "keyId")), algorithm: field(row, "algorithm"), publicKey: field(row, "publicKey"),
      validFrom: uint(row, "validFrom"), validUntil: uint(row, "validUntil"), status,
    };
    if (status === "revoked" || status === "compromised") {
      k.revokedFrom = uint(row, "revokedFrom");
      if (k.revokedFrom === 0 || k.revokedFrom > generation) throw new Error("invalid revocation position");
    } else if ("revokedFrom" in row) throw new Error("unexpected revocation position");
    // A terminal window may be empty when a scheduled key was retired before its validFrom.
    if (status === "current" && k.validUntil < k.validFrom || keys.has(k.keyId)) throw new Error("invalid key");
    await verifyKey(k);
    keys.set(k.keyId, k);
  }
  return { ...c, signed, generation, floor, signer, prev, keys };
}

function checkTransition(previous: RecordData, next: RecordData, transfer: boolean): void {
  const newKeys = [...next.keys.values()].filter(k => !previous.keys.has(k.keyId));
  for (const k of newKeys) if (k.status !== "current") throw new Error("new key not current");
  for (const old of previous.keys.values()) {
    const k = next.keys.get(old.keyId);
    if (!k || k.algorithm !== old.algorithm || k.publicKey !== old.publicKey || k.validFrom !== old.validFrom) {
      throw new Error("key identity not preserved");
    }
    if (old.status !== "current") {
      if (k.status !== old.status || k.validUntil !== old.validUntil || k.revokedFrom !== old.revokedFrom) {
        throw new Error("terminal key mutation");
      }
    } else if (transfer && k.status !== "retired") {
      throw new Error("old key survives transfer");
    } else if (k.status === "retired") {
      if (k.validUntil !== Math.min(old.validUntil, next.issuedAt)) throw new Error("invalid retirement window");
    } else if (k.status === "revoked" || k.status === "compromised") {
      if (k.revokedFrom !== next.generation || k.validUntil !== old.validUntil) throw new Error("invalid revocation transition");
    } else if (k.validUntil !== old.validUntil && newKeys.length === 0) {
      throw new Error("key window changed without rotation");
    }
  }
}

async function checkTransfer(previous: RecordData, next: RecordData, key: Key): Promise<void> {
  const proof = trail(next.signed);
  const p = proof.payload;
  shape(p, "transfer");
  const incoming = next.keys.get(field(p, "incomingKeyId"));
  if (["keyId", "generation", "issuedAt", "expiresAt", "descriptionLocation", "lifecycleStatus", "effectiveGeneration"].some(name => name in p) ||
    p.anchorId !== next.anchorId || p.entityId !== next.entityId || p.outgoingKeyId !== key.keyId ||
    p.algorithm !== next.algorithm || p.epochId !== previous.epochId || p.newEpochId !== next.epochId ||
    uint(p, "recordGeneration") !== next.generation || uint(p, "statementFloor") !== next.floor ||
    !currentAt(incoming, next.issuedAt) || previous.keys.has(incoming.keyId) ||
    [...next.keys.values()].filter(k => k.status === "current").length !== 1 ||
    !await verifySignature(proof, key.publicKey)) throw new Error("unverified transfer trail");
}

export async function walk(signed: Iterable<SignedPayload>, binding: ResolverL2TrustAnchorBinding, signal?: AbortSignal) {
  const records: RecordData[] = [];
  const hashes: string[] = [];
  const epochs = new Set<string>();
  let stop: Error | undefined;
  try {
    if (binding.initialAlgorithm !== "ed25519") throw new UnknownAuthority("unsupported binding algorithm");
    await verifyKey({ algorithm: binding.initialAlgorithm, keyId: binding.initialKeyId, publicKey: binding.initialPublicKey });
    for (const raw of signed) {
      signal?.throwIfAborted();
      const record = await readRecord(raw);
      const previous = records.at(-1);
      if (record.generation !== records.length) throw new Error("missing or unordered authority generation");
      if (record.anchorId !== binding.anchorId || record.entityId !== binding.entityId) throw new UnknownAuthority("authority identity mismatch");
      if (!previous) {
        const initial = record.keys.get(binding.initialKeyId);
        if (record.signer !== binding.initialKeyId || record.algorithm !== binding.initialAlgorithm ||
          record.epochId !== binding.initialEpochId || record.floor !== binding.initialStatementFloor ||
          record.issuedAt !== binding.initialEpochStart || record.prev !== null || "transfer" in raw.payload ||
          record.keys.size !== 1 || !currentAt(initial, record.issuedAt) || initial.publicKey !== binding.initialPublicKey ||
          initial.validFrom !== record.issuedAt) {
          throw new UnknownAuthority("Record 0 does not match trust binding");
        }
        if (!await verifySignature(raw, binding.initialPublicKey)) throw new Error("unverified initial Record");
      } else {
        if (record.prev !== hashes.at(-1) || record.issuedAt < previous.issuedAt) throw new Error("authority chain break");
        const signer = previous.keys.get(record.signer);
        if (!currentAt(signer, record.issuedAt) || signer.algorithm !== record.algorithm) {
          throw new UnknownAuthority("Record signer not authorized by parent");
        }
        if (!await verifySignature(raw, signer.publicKey)) throw new Error("unverified authority signature");
        const transfer = record.epochId !== previous.epochId;
        if (transfer) {
          if (record.floor !== 0 || epochs.has(record.epochId)) throw new Error("invalid epoch transition");
          await checkTransfer(previous, record, signer);
        } else if ("transfer" in raw.payload || record.floor !== previous.floor) throw new Error("unexpected transfer or floor change");
        checkTransition(previous, record, transfer);
      }
      hashes.push(await digest(raw.bytes));
      records.push(record);
      epochs.add(record.epochId);
    }
  } catch (error) {
    stop = error instanceof Error ? error : new Error("authority walk failed");
  }
  const pin = binding.minimumRecord;
  const pinnedHash = hashes[pin.generation];
  const reachedCheckpoint = pinnedHash !== undefined && pinnedHash === pin.payloadSha256;
  if (pinnedHash === undefined) stop ??= new Error("trusted checkpoint not reached");
  else if (!reachedCheckpoint) stop = new AuthorityConflict("trusted checkpoint mismatch");
  return { records, hashes, reachedCheckpoint, stop };
}
