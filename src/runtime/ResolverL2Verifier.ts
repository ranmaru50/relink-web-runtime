import { DefaultResourceNetworkPolicy, type ResourceNetworkPolicy } from "./ARRuntime";
import { AuthorityConflict, common, digest, keyId, UnknownAuthority, UnsupportedCrypto, verifySignature, walk } from "./l2Authority";
import { absoluteUri, field, records, statement, uint, uuid } from "./l2Wire";

export interface ResolverL2TrustAnchorBinding {
  readonly anchorId: string;
  readonly entityId: string;
  readonly initialAlgorithm: string;
  readonly initialPublicKey: string;
  readonly initialKeyId: string;
  readonly initialEpochId: string;
  readonly initialStatementFloor: number;
  readonly initialEpochStart: number;
  /** A policy-provisioned checkpoint that must already be effective at evaluation time. */
  readonly minimumRecord: { readonly generation: number; readonly payloadSha256: string };
}
export type ResolverL2Mode = "statement-only" | "l1-bound";
export type ResolverL2Verdict = "VERIFIED" | "UNVERIFIED" | "INVALID" | "EXPIRED" | "REVOKED" | "STALE" |
  "UNKNOWN_AUTHORITY" | "UNSUPPORTED_ALGORITHM" | "CONFLICT" | "MISMATCH" | "ANCHOR_MISMATCH";
export type ResolverL2Phase = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
export type ResolverL2TransportFailure = {
  readonly endpoint: "statement" | "authority" | "l1";
  readonly reason: "network" | "http" | "policy" | "redirect" | "opaque" | "aborted" | "too-large";
  readonly status?: number;
};
export type ResolverL2Result = { readonly verificationMode: ResolverL2Mode } & (
  | { readonly verdict: "VERIFIED"; readonly evaluatedAt: number; readonly descriptionLocation: string }
  | { readonly verdict: Exclude<ResolverL2Verdict, "VERIFIED">; readonly phase: ResolverL2Phase; readonly reason: string }
  | { readonly verdict: "UNVERIFIED"; readonly transport: ResolverL2TransportFailure }
);

export interface ResolverL2L1Observation {
  /** Exact initial L1 request URL, not the final response URL. */
  readonly requestUrl: string;
  readonly status: 303;
  /** Observed HTTP Location field value, not resolved or normalized as a URL. */
  readonly location: string;
}

export interface ResolverL2Request {
  /** HTTPS Resolver service base, e.g. https://resolver.example/relink (not an Anchor URL). */
  readonly resolverService: string;
  readonly anchorId: string;
  readonly verificationMode: ResolverL2Mode;
  readonly signal?: AbortSignal;
  /** Trusted application-supplied evidence for this evaluation only; never sourced from the L2 response. */
  readonly l1Observation?: ResolverL2L1Observation;
}

export interface ResolverL2VerifierOptions {
  readonly trustAnchorBindings: readonly ResolverL2TrustAnchorBinding[];
  /** The application's trusted Unix time in seconds; undefined means no trustworthy time. */
  readonly now: () => number | undefined;
  /** W: finite positive seconds, set according to policy and the publisher's update interval. */
  readonly maxAuthorityAgeSeconds: number;
  readonly resourceNetworkPolicy?: ResourceNetworkPolicy;
}

type AcceptedStatement = { generation: number; hash: string };

class RequestFailure extends Error {
  constructor(readonly reason: ResolverL2TransportFailure["reason"], readonly status?: number) { super(reason); }
}

const maxResponseBytes = 2 * 1024 * 1024;

async function readBody(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        throw new RequestFailure("too-large");
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

function discard(response: Response): void { void response.body?.cancel().catch(() => {}); }

function requestUrl(service: string, anchor: string): string {
  if (!uuid.test(anchor)) throw new TypeError("anchorId must be a lowercase UUID");
  const base = absoluteUri(service);
  if (!service.startsWith("https://") || base.protocol !== "https:" || base.username || base.password ||
    /[?#]/.test(service)) throw new TypeError("expected HTTPS service URL without credentials, query or fragment");
  return base.origin + base.pathname.replace(/\/+$/, "") + "/" + anchor;
}

function bindingValid(binding: ResolverL2TrustAnchorBinding): boolean {
  const uint = (x: number) => Number.isSafeInteger(x) && x >= 0;
  try {
    return uuid.test(binding.anchorId) && !!absoluteUri(binding.entityId) && !!binding.initialEpochId &&
      uint(binding.initialEpochStart) && uint(binding.initialStatementFloor) &&
      uint(binding.minimumRecord.generation) && /^[a-f0-9]{64}$/.test(binding.minimumRecord.payloadSha256);
  } catch { return false; }
}

/** Explicit Resolver L2 0.1-draft verifier. Holds accepted state for the lifetime of this instance. */
export class ResolverL2Verifier {
  private readonly bindings = new Map<string, ResolverL2TrustAnchorBinding>();
  private readonly authorityHashes = new Map<string, readonly string[]>();
  private readonly statementMaxima = new Map<string, Map<string, AcceptedStatement>>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly network: ResourceNetworkPolicy;
  private readonly now: ResolverL2VerifierOptions["now"];
  private readonly maxAge: number;

  public constructor(options: ResolverL2VerifierOptions) {
    if (!Number.isFinite(options.maxAuthorityAgeSeconds) || options.maxAuthorityAgeSeconds <= 0) {
      throw new TypeError("maxAuthorityAgeSeconds must be finite and positive");
    }
    for (const binding of options.trustAnchorBindings) {
      if (!bindingValid(binding) || this.bindings.has(binding.anchorId)) throw new TypeError("invalid or duplicate Trust Anchor Binding");
      this.bindings.set(binding.anchorId, { ...binding, minimumRecord: { ...binding.minimumRecord } });
    }
    this.network = options.resourceNetworkPolicy ?? new DefaultResourceNetworkPolicy();
    this.now = options.now;
    this.maxAge = options.maxAuthorityAgeSeconds;
  }

  /** Does not load AR-XML, follow the L1 Location, or authorize any action. */
  public verify(request: ResolverL2Request): Promise<ResolverL2Result> {
    const copy = { ...request, l1Observation: request.l1Observation && { ...request.l1Observation } };
    if (copy.verificationMode !== "statement-only" && copy.verificationMode !== "l1-bound") throw new TypeError("explicit L2 mode required");
    const l1Url = requestUrl(copy.resolverService, copy.anchorId);
    const run = (this.pending.get(copy.anchorId) ?? Promise.resolve()).then(() => this.evaluate(copy, l1Url));
    const done = run.then(() => {}, () => {});
    this.pending.set(copy.anchorId, done);
    void done.then(() => { if (this.pending.get(copy.anchorId) === done) this.pending.delete(copy.anchorId); });
    return run;
  }

  private async evaluate(request: ResolverL2Request, l1Url: string): Promise<ResolverL2Result> {
    const { verificationMode, anchorId, signal } = request;
    const result = (verdict: Exclude<ResolverL2Verdict, "VERIFIED">, phase: ResolverL2Phase, reason: string): ResolverL2Result => (
      { verdict, verificationMode, phase, reason }
    );
    const transport = (endpoint: ResolverL2TransportFailure["endpoint"], error: unknown): ResolverL2Result => ({
      verdict: "UNVERIFIED", verificationMode, transport: {
        endpoint, reason: signal?.aborted ? "aborted" : error instanceof RequestFailure ? error.reason : "network",
        ...(error instanceof RequestFailure && error.status !== undefined ? { status: error.status } : {}),
      },
    });
    const url = l1Url + "?l=2";
    let wire: Uint8Array<ArrayBuffer>;
    try { wire = await this.material(url, signal); }
    catch (error) { return transport("statement", error); }
    if (signal?.aborted) return transport("statement", signal.reason);

    const parsed = (() => {
      try {
        const signed = statement(wire);
        const p = signed.payload;
        const data = common(p, "resolution");
        const signer = keyId(field(p, "keyId"));
        const generation = uint(p, "generation");
        const location = field(p, "descriptionLocation");
        const target = absoluteUri(location);
        if (!/^https:\/\//i.test(location) || target.protocol !== "https:" || target.username || target.password ||
          p.lifecycleStatus !== "active") return undefined;
        return { ...data, signer, generation, location, signed };
      } catch { return undefined; }
    })();
    if (!parsed) return result("INVALID", 1, "statement-wire-or-schema");
    if (parsed.anchorId !== anchorId) return result("ANCHOR_MISMATCH", 2, "unexpected-anchor");
    if (parsed.algorithm !== "ed25519" || !globalThis.crypto?.subtle) return result("UNSUPPORTED_ALGORITHM", 3, "ed25519-required");
    let t: number | undefined;
    try { t = this.now(); } catch { /* no trusted time */ }
    if (t === undefined || !Number.isFinite(t) || t < 0 || t > Number.MAX_SAFE_INTEGER) return result("UNVERIFIED", 4, "no-trusted-clock");
    const binding = this.bindings.get(anchorId);
    if (!binding) return result("UNVERIFIED", 5, "no-trust-anchor-binding");

    try { wire = await this.material(l1Url + "/authority", signal); }
    catch (error) { return transport("authority", error); }

    const chain = await walk(records(wire), binding, signal);
    if (signal?.aborted) return transport("authority", signal.reason);
    const snapshot = chain.records.slice().reverse().find(r => r.issuedAt <= t);
    const checkpointEffective = chain.reachedCheckpoint && chain.records[binding.minimumRecord.generation].issuedAt <= t;
    const freshSnapshot = snapshot && t <= snapshot.expiresAt && t - snapshot.issuedAt <= this.maxAge ? snapshot : undefined;
    const priorHashes = this.authorityHashes.get(anchorId);
    const conflict = priorHashes?.some((hash, i) => i < chain.hashes.length && chain.hashes[i] !== hash);
    const rollback = priorHashes !== undefined && chain.hashes.length < priorHashes.length;

    // Commit independently verified authority evidence when a non-aborted evaluation
    // completes. A statement failure must not discard a newly learned revocation.
    const finish = (outcome: ResolverL2Result, endpoint: ResolverL2TransportFailure["endpoint"] = "statement"): ResolverL2Result => {
      if (signal?.aborted) return transport(endpoint, signal.reason);
      if (checkpointEffective && !conflict && !rollback) {
        this.authorityHashes.set(anchorId, chain.hashes);
      }
      return outcome;
    };

    // An invalid suffix cannot verify this statement, but it cannot erase the
    // authenticated prefix either. Never retain a prefix that misses the policy pin.
    if (chain.stop instanceof UnsupportedCrypto) return result("UNSUPPORTED_ALGORITHM", 3, "ed25519-unavailable");
    if (chain.stop instanceof AuthorityConflict) return result("CONFLICT", 5, "policy-checkpoint-conflict");
    if (chain.stop instanceof UnknownAuthority) return finish(result("UNKNOWN_AUTHORITY", 5, "untrusted-authority-chain"), "authority");
    if (chain.stop) return finish(result("UNVERIFIED", 5, "authority-chain-incomplete-or-invalid"), "authority");
    if (!chain.records.some(r => r.keys.has(parsed.signer))) {
      return finish(result("UNKNOWN_AUTHORITY", 5, "unknown-statement-signer"), "authority");
    }
    if (!checkpointEffective) return result("UNVERIFIED", 6, "policy-checkpoint-not-effective");
    const key = freshSnapshot?.keys.get(parsed.signer);
    if (!freshSnapshot || !key) {
      return finish(result("UNVERIFIED", 6, "no-fresh-effective-authority-snapshot"), "authority");
    }
    if (conflict) return result("CONFLICT", 7, "authority-record-equivocation");
    if (rollback) return result("STALE", 7, "authority-rollback");
    try {
      if (!await verifySignature(parsed.signed, key.publicKey)) return finish(result("INVALID", 8, "statement-signature"));
    } catch (error) {
      if (error instanceof UnsupportedCrypto) return result("UNSUPPORTED_ALGORITHM", 3, "ed25519-unavailable");
      return finish(result("INVALID", 8, "statement-signature"));
    }

    if (parsed.epochId === freshSnapshot.epochId) {
      const cutoff = key.revokedFrom === undefined ? Infinity : chain.records[key.revokedFrom].issuedAt;
      if (key.status === "compromised" || key.status === "revoked" && parsed.issuedAt >= cutoff) {
        return finish(result("REVOKED", 9, "signer-revoked-or-compromised"));
      }
      if (freshSnapshot.keys.get(binding.initialKeyId)?.status === "compromised") return finish(result("UNVERIFIED", 9, "policy-rebootstrap-required"));
      if (key.status === "retired" || parsed.issuedAt < key.validFrom || parsed.issuedAt > key.validUntil) {
        return finish(result("UNVERIFIED", 9, "signer-outside-current-window"));
      }
      if (parsed.entityId !== binding.entityId) return finish(result("UNKNOWN_AUTHORITY", 9, "entity-identity-mismatch"));
    }
    if (t < parsed.issuedAt || t > parsed.expiresAt) return finish(result("EXPIRED", 10, "outside-statement-window"));
    if (freshSnapshot.epochId !== parsed.epochId) return finish(result("STALE", 10, "statement-epoch-mismatch"));
    const maxima = this.statementMaxima.get(anchorId);
    const max = maxima?.get(parsed.epochId);
    if (parsed.generation <= freshSnapshot.floor || max && parsed.generation < max.generation) {
      return finish(result("STALE", 10, "statement-rollback"));
    }
    const hash = await digest(parsed.signed.bytes);
    if (max && parsed.generation === max.generation && hash !== max.hash) {
      return finish(result("CONFLICT", 10, "statement-equivocation"));
    }

    if (verificationMode === "l1-bound") {
      const location = await this.observe(l1Url, request);
      if (signal?.aborted) return transport("l1", signal.reason);
      if (location === undefined) return finish(result("UNVERIFIED", 11, "l1-location-unobservable"), "l1");
      if (location !== parsed.location) return finish(result("MISMATCH", 11, "l1-location-differs"), "l1");
    }
    if (signal?.aborted) return transport("statement", signal.reason);
    const nextMaxima = maxima ?? new Map<string, AcceptedStatement>();
    nextMaxima.set(parsed.epochId, { generation: parsed.generation, hash });
    this.statementMaxima.set(anchorId, nextMaxima);
    return finish({ verdict: "VERIFIED", verificationMode, evaluatedAt: t, descriptionLocation: parsed.location });
  }

  private async get(url: string, signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    const target = new URL(url);
    if (target.protocol !== "https:" || !this.network.permits(target, url)) throw new RequestFailure("policy");
    return globalThis.fetch(url, {
      method: "GET", mode: "cors", redirect: "manual", credentials: "omit",
      cache: "no-store", referrerPolicy: "no-referrer", signal,
    });
  }

  private async material(url: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    // L2 endpoint redirects are not supported. Browser manual Fetch hides their target;
    // rejecting them all prevents downgrade, unexpected origins, and artifact fetching.
    const response = await this.get(url, signal);
    if (response.type === "opaqueredirect" || response.type === "opaque") {
      discard(response);
      throw new RequestFailure("opaque");
    }
    if (response.redirected || response.status >= 300 && response.status < 400) {
      discard(response);
      throw new RequestFailure("redirect", response.status);
    }
    if (response.status !== 200) {
      discard(response);
      throw new RequestFailure("http", response.status);
    }
    return readBody(response);
  }

  private async observe(url: string, request: ResolverL2Request): Promise<string | undefined> {
    try {
      if (request.l1Observation) {
        if (!this.network.permits(new URL(url), url)) return undefined;
        const evidence = request.l1Observation;
        if (evidence.status !== 303 || evidence.requestUrl !== url) return undefined;
        return this.locationField(evidence.location);
      }
      const response = await this.get(url, request.signal);
      discard(response);
      if (response.status !== 303 || response.redirected || response.type === "opaqueredirect") return undefined;
      return this.locationField(response.headers.get("Location"));
    } catch { return undefined; }
  }

  private locationField(value: string | null): string | undefined {
    const fieldValue = value?.replace(/^[ \t]+|[ \t]+$/g, "");
    return fieldValue && !/[\r\n]/.test(fieldValue) ? fieldValue : undefined;
  }
}
