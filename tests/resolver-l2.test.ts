// @vitest-environment node
import { createHash, createPrivateKey, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResolverL2Verifier, type ResolverL2TrustAnchorBinding } from "../src/index";
import fixtures from "./fixtures/resolver-l2-appendix-a5.json";

type Vector = { payload: string; signature: string };
const wire = (v: Vector) => '{"payload":' + v.payload + ',"signature":' + JSON.stringify(v.signature) + '}';
const authority = (...vs: Vector[]) => '{"records":[' + vs.map(wire).join(",") + "]}";
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const anchorId = "550e8400-e29b-41d4-a716-446655440000";
const resolverService = "https://resolver.example/relink";
const requestUrl = resolverService + "/" + anchorId;
const req = { resolverService, anchorId, verificationMode: "statement-only" } as const;
const binding: ResolverL2TrustAnchorBinding = {
  anchorId, entityId: "urn:relink:entity:thermal-sensor-42", initialAlgorithm: "ed25519",
  initialPublicKey: "s-3uYHWJqOApUHGAeMxzdQfh9Htni5M2NfZz7UWRn-I", initialKeyId: "ECMERdvpV0k",
  initialEpochId: "epoch-0", initialStatementFloor: 0, initialEpochStart: 1769996400,
  minimumRecord: { generation: 0, payloadSha256: hash(fixtures.R0.payload) },
};
const chain = [fixtures.R0, fixtures.R1, fixtures.R2, fixtures.R3];
const extended = [...chain, fixtures.R4A, fixtures.R4R];
const location = JSON.parse(fixtures.S.payload).descriptionLocation as string;
const fixedT = 1769998400;

function setup(time = fixedT, opt: Partial<ConstructorParameters<typeof ResolverL2Verifier>[0]> = {}) {
  let response = wire(fixtures.S);
  let current = authority(...chain);
  let l1 = () => new Response(null, { status: 303, headers: { Location: location } });
  let status = 200;
  let authorityStatus = 200;
  let t = time;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    if (url === requestUrl + "?l=2") return new Response(response, { status });
    if (url === requestUrl + "/authority") return new Response(current, { status: authorityStatus });
    if (url === requestUrl) return l1();
    throw new Error("unexpected endpoint");
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    fetcher, verifier: new ResolverL2Verifier({ trustAnchorBindings: [binding], now: () => t, maxAuthorityAgeSeconds: 600, ...opt }),
    resolve: (v: Vector) => { response = wire(v); },
    raw: (v: string) => { response = v; },
    authority: (...v: Vector[]) => { current = authority(...v); },
    time: (v: number) => { t = v; },
    status: (v: number) => { status = v; },
    authorityStatus: (v: number) => { authorityStatus = v; },
    l1: (v: () => Response) => { l1 = v; },
  };
}

// Appendix A.5's public test-only seed 3, used for additional independent assertions.
function signed(changes: Record<string, unknown>): Vector {
  const payloadObj = { ...JSON.parse(fixtures.S.payload), ...changes };
  const payload = JSON.stringify(Object.fromEntries(Object.keys(payloadObj).sort().map(k => [k, payloadObj[k]])));
  const seed = createHash("sha256").update("relink-l2-0.1-draft-test-vector-seed-3").digest("hex");
  const privateKey = createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"), format: "der", type: "pkcs8" });
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64url") };
}

afterEach(() => vi.unstubAllGlobals());

describe("Resolver L2 explicit verification (pinned Resolver Appendix A.5)", () => {
  it("verifies from bootstrap through rotation and transfer, with only anonymous L2 fetches", async () => {
    const { verifier, fetcher } = setup();
    expect(await verifier.verify(req)).toEqual({ verdict: "VERIFIED", verificationMode: "statement-only", descriptionLocation: location, evaluatedAt: fixedT });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([requestUrl + "?l=2", requestUrl + "/authority"]);
    for (const [, options] of fetcher.mock.calls) expect(options).toMatchObject({
      redirect: "manual", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", mode: "cors",
    });
  });

  it.each([
    (x: string) => x.replace('"payload":', '"payload":null,"pa\\u0079load":'),
    (x: string) => x.replace('"l2Version":"0.1"', '"l2Version": "0.1"'),
    (x: string) => x.replace(/"generation":\d+/, '"generation":9007199254740992'),
    (x: string) => x.replace(/"generation":(\d+)/, '"generation":$1.0'),
    (x: string) => x.replace('"l2Version":"0.1"', '"l2Version":"0.2"'),
    (x: string) => x.replace('"l2Version":"0.1"', '"l2Version":"0.1","signature":"bad"'),
    (x: string) => x.replace('"l2Version":"0.1"', '"l2Version":"0.1","l2Version":"0.1"'),
  ])("rejects malformed or noncanonical wire (%#)", async change => {
    const s = setup();
    s.raw(change(wire(fixtures.S)));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "INVALID", phase: 1 });
    expect(s.fetcher).toHaveBeenCalledTimes(1);
  });

  it("separates raw UTF-8 failures, signature failures, unsupported algorithm and wrong Anchor", async () => {
    const s = setup();
    s.raw(wire(fixtures.S).replace('"payload":', '"payload":\ufeff'));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "INVALID", phase: 1 });
    s.resolve({ ...fixtures.S, signature: (fixtures.S.signature[0] === "A" ? "B" : "A") + fixtures.S.signature.slice(1) });
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "INVALID", phase: 8 });
    s.resolve(signed({ anchorId: "550e8400-e29b-41d4-a716-446655440001", algorithm: "ES256" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "ANCHOR_MISMATCH", phase: 2 });
    s.resolve(signed({ algorithm: "ES256" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNSUPPORTED_ALGORITHM", phase: 3 });
  });

  it("requires a trusted clock, a policy binding and its independently pinned checkpoint", async () => {
    let s = setup(fixedT, { now: () => undefined });
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 4 });
    s = setup(fixedT, { trustAnchorBindings: [] });
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 5 });
    s = setup(fixedT, { trustAnchorBindings: [{ ...binding, minimumRecord: { generation: 3, payloadSha256: hash("different") } }] });
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "CONFLICT", phase: 5 });
  });

  it("rejects chain gaps, unsigned or mismatched authority and an unknown signer", async () => {
    const s = setup();
    s.authority(fixtures.R0, fixtures.R2, fixtures.R3);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 5 });
    s.authority(...chain, fixtures.R4, fixtures.R5);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 5 });
    s.authority(...chain);
    s.resolve(signed({ keyId: "AAAAAAAAAAA" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNKNOWN_AUTHORITY", phase: 5 });
  });

  it("uses the effective-latest Record; neither the future nor an expired tip extends freshness", async () => {
    const s = setup();
    s.authority(...chain, fixtures.R4E);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 6 });
    s.authority(...chain, fixtures.R4F);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
    s.time(1769999001);
    // Re-fetching identical signed bytes does not refresh the snapshot.
    s.authority(...chain);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 6 });
  });

  it("rejects epoch replays and expired statements (separate from Record freshness)", async () => {
    const s = setup();
    s.resolve(signed({ epochId: "epoch-0" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "STALE", phase: 10 });
    s.resolve(signed({ issuedAt: fixedT + 1 }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "EXPIRED", phase: 10 });
    s.resolve(signed({ entityId: "urn:relink:entity:other" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNKNOWN_AUTHORITY", phase: 9 });
  });

  it("detects revocation at the signed boundary and does not accept a reactivated terminal key", async () => {
    const s = setup();
    s.authority(...extended);
    s.resolve(fixtures.S7);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "REVOKED", phase: 9 });
    s.authority(...extended, fixtures.R4C);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "UNVERIFIED", phase: 5 });
  });

  it("serializes per-Anchor evaluations, rejecting rollback and same-generation equivocation", async () => {
    const s = setup();
    const v = signed({ generation: 42 });
    s.resolve(v);
    const [a, b] = await Promise.all([s.verifier.verify(req), s.verifier.verify(req)]);
    expect([a.verdict, b.verdict]).toEqual(["VERIFIED", "VERIFIED"]);
    s.resolve(signed({ generation: 42, descriptionLocation: "https://example.org/other" }));
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "CONFLICT", phase: 10 });
    s.resolve(fixtures.S);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "STALE", phase: 10 });
    s.authority(...chain, fixtures.R4F);
    s.resolve(v);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
    s.authority(...chain);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "STALE", phase: 7 });
    s.authority(...chain, fixtures.R4A);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "CONFLICT", phase: 7 });
  });

  it("compares only the original 303 Location; failed observations do not advance state", async () => {
    const s = setup();
    const bound = { ...req, verificationMode: "l1-bound" } as const;
    s.resolve(signed({ generation: 42 }));
    s.l1(() => new Response(null, { status: 303, headers: { Location: location.replace("https:", "HTTPS:") } }));
    expect(await s.verifier.verify(bound)).toMatchObject({ verdict: "MISMATCH", phase: 11 });
    s.resolve(fixtures.S);
    s.l1(() => Response.error());
    expect(await s.verifier.verify(bound)).toMatchObject({ verdict: "UNVERIFIED", phase: 11, verificationMode: "l1-bound" });
    expect(await s.verifier.verify({ ...bound, l1Observation: { requestUrl: requestUrl + "/other", status: 303, location } }))
      .toMatchObject({ verdict: "UNVERIFIED", phase: 11 });
    expect(await s.verifier.verify({ ...bound, l1Observation: { requestUrl, status: 303, location: " " + location + "\t" } }))
      .toMatchObject({ verdict: "VERIFIED", verificationMode: "l1-bound" });
    s.l1(() => new Response(null, { status: 303, headers: { Location: location } }));
    expect(await s.verifier.verify(bound)).toMatchObject({ verdict: "VERIFIED", verificationMode: "l1-bound" });
  });

  it("returns explicit transport outcomes for 501, authority outage, redirect and cancellation", async () => {
    let s = setup();
    s.status(501);
    expect(await s.verifier.verify(req)).toMatchObject({ transport: { endpoint: "statement", reason: "http", status: 501 } });
    expect(s.fetcher).toHaveBeenCalledTimes(1);
    s = setup();
    s.authorityStatus(503);
    expect(await s.verifier.verify(req)).toMatchObject({ transport: { endpoint: "authority", reason: "http", status: 503 } });
    s.fetcher.mockImplementationOnce(async () => new Response(null, { status: 303, headers: { Location: "http://resolver.example/elsewhere" } }));
    expect(await s.verifier.verify(req)).toMatchObject({ transport: { endpoint: "statement", reason: "redirect" } });
    const ctl = new AbortController();
    ctl.abort();
    expect(await s.verifier.verify({ ...req, signal: ctl.signal })).toMatchObject({ transport: { reason: "aborted" } });
    s = setup(fixedT, { resourceNetworkPolicy: { permits: () => false } });
    expect(await s.verifier.verify(req)).toMatchObject({ transport: { reason: "policy" } });
    expect(s.fetcher).not.toHaveBeenCalled();
  });

  it("keeps future transfer evidence out of the effective epoch and detects a replay after transfer", async () => {
    const s = setup(1769996600);
    s.resolve(fixtures.S0);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
    s.time(fixedT);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "STALE", phase: 10 });
    s.resolve(fixtures.S);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
  });

  it("uses UTF-16 JCS member ordering for a fixed non-BMP signed extension", async () => {
    const s = setup(1769996600);
    s.resolve(fixtures.SUnicode);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
  });

  it("does not commit a high generation if cancelled while awaiting the 303", async () => {
    const s = setup();
    s.resolve(signed({ generation: 42 }));
    const controller = new AbortController();
    s.l1(() => {
      controller.abort();
      return new Response(null, { status: 303, headers: { Location: location } });
    });
    expect(await s.verifier.verify({ ...req, verificationMode: "l1-bound", signal: controller.signal }))
      .toMatchObject({ verdict: "UNVERIFIED", transport: { endpoint: "l1", reason: "aborted" } });
    s.resolve(fixtures.S);
    expect(await s.verifier.verify(req)).toMatchObject({ verdict: "VERIFIED" });
  });
});
