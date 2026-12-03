# RELink Web Runtime Public API Reference

This is the canonical Public API Reference for the Draft 5 Runtime migration. The package remains experimental and versions below `1.0.0` do not guarantee backward compatibility.

日本語訳: [Public API Reference（日本語）](api.ja.md)

```ts
import { ARRuntime } from "@relink/web-runtime";
```

## Runtime / specification baseline

| Runtime | AR-XML Core | Resolver Core | Manifest |
| --- | --- | --- | --- |
| 0.2.0 | 0.1 Draft 5 | 0.1 | 0.1 |
| 0.3.0 | 0.1 Draft 5 | 0.1 | 0.1 |

## Loading and explicit invocation

`ARRuntime.load()` performs Entity resolution, resource fetching, XML parsing, Core validation, and AR-DOM exposure. It never invokes a Capability.

```ts
const runtime = new ARRuntime();
const document = await runtime.load("https://example.test/entity.arxml");
const capability = document.getCapability("light");
const result = await capability?.invoke({ on: true }, { accept: "application/json" });
```

`RuntimeCapability.invoke()` is the explicit Application/Human request boundary. It validates Inputs, requires a unique READY route (or an explicit `routeId`/unambiguous `interfaceRef`), performs the supported Extension mapping once, and returns semantic Outputs. It never retries another route after transport, Interface, Representation, or Capability errors.

The default `ARRuntime` document format is Draft 5. Draft 4 is an explicit migration compatibility mode, not a Draft 5 conformance mode: pass `{ documentFormat: "draft4" }`; Draft 4 Capability children are rejected by the default Draft 5 validator.

In Draft 4 compatibility mode, a Result may omit `outputs` or contain an empty `outputs`. An HTTP 204 response succeeds with empty values only when no Output is declared; it does not require response Content-Type or body decoding. A declared Output makes HTTP 204 a `RepresentationError`. Draft 5 still requires at least one Output whenever a Result is declared.

## RuntimeDocument

```ts
readonly url: string
readonly category: string | undefined
readonly identifiers: readonly Identifier[]
readonly properties: readonly Property[]
readonly propertyExtensions: readonly OpaqueExtensionElement[]
readonly subjects: readonly Subject[]
readonly profileClaims: readonly ProfileClaim[]
readonly interfaces: readonly InterfaceDefinition[]
readonly capabilities: readonly Capability[]
getCapability(localId: string): RuntimeCapability | undefined
evaluateCapability(localId: string): CapabilityEvaluation | undefined
evaluateProfile(identifier: string): ProfileEvaluation
```

`url` is the final AR-XML retrieval URL and is the base for relative HTTP `http:api` and `http:operation` URI resolution.

When multiple READY `InterfaceUse` routes exist, the caller must pass `routeId`. A route handle is exposed as `RouteEvaluation.routeId`; routes sharing an `interfaceRef` are not implicitly selected by document order.

## Draft 5 description model

- `Capability` contains issuer-authored `Invocation` and `InterfaceUse` description data. It does not contain mutable Runtime state.
- `InterfaceDefinition` is an Entity-shared Interface with an optional foreign `Attachment` or `Realization` Extension and Interface Requirements.
- `InterfaceUse` references an Interface and optionally contains one Mapping Extension. Multiple uses may reference the same Interface; order is never preference.
- `OpaqueExtensionElement` preserves unknown foreign subtrees in permitted Extension Slots.
- `Result` contains one or more named Outputs and optional Representations. Draft 5 does not define the Draft 4 `errors` child.

Runtime-derived state is exposed through `CapabilityEvaluation`:

```ts
interface CapabilityEvaluation {
  contractResolution: "RESOLVED" | "UNRESOLVED";
  projectionValidation: "VALIDATED" | "UNVALIDATED" | "CONFLICT";
  availability?: "READY" | "UNAVAILABLE" | "UNKNOWN";
  routes: readonly RouteEvaluation[];
}
```

An absent Invocation has no Capability availability value. Loading, inspection, Contract resolution, and availability evaluation have no Capability side effects.

## Semantic Registry

Contract and Profile identifiers are resolved by exact identity. No `latest` substitution or first-wins conflict handling is performed.

```ts
new ARRuntime({
  semanticRegistry: new InMemorySemanticRegistry([contract], [profile]),
});
```

`EmptySemanticRegistry` is the default and produces `UNRESOLVED` Contract/Profile states. Registry resolution does not authenticate definitions or grant authorization.

`CapabilityContract.permittedInputRequirednessNarrowing` explicitly lists Contract Input names for which Entity-side `required: false` → `true` strengthening is permitted. Without that declaration, strengthening and weakening are known `CONFLICT` states; opaque Requirement additions are evaluated separately from projection compatibility.

`RuntimeDocument.evaluateProfile()` evaluates the complete loaded document, including Capability, Property, Identifier, and Interface requirements. Missing evidence for a required invocation/output constraint produces `UNDETERMINED` rather than false conformance.

## HTTP Standard Interface Extension

Draft 5 HTTP behavior is not Core Interface syntax. It recognizes:

```xml
<interface id="web">
  <realization>
    <http:api base="./api/" />
  </realization>
</interface>
<interface-use ref="web">
  <mapping>
    <http:operation method="POST" path="light/state" />
  </mapping>
</interface-use>
```

The baseline supports GET scalar query mapping and POST/PUT/PATCH JSON-object mapping. A declared JSON Result requires `application/json`; the response must be a top-level JSON object containing every declared Output. Any `2xx` status is HTTP success, while non-`2xx` is an Interface failure. HTTP status is never inferred as a Capability semantic error. The default browser HTTP adapter uses `redirect: "error"` so an invocation cannot silently cross an unapproved redirect origin.

## Ports and errors

`XMLParser`, `ResourceFetcher`, `HTTPInvoker`, `NetworkPolicy`, and `ResourceNetworkPolicy` are injectable boundaries for browser adapters and tests. `SemanticRegistry` is the exact-identity definition boundary.

All errors derive from `ARRuntimeError`. `ParseError`, `ValidationError`, `TransportError`, `InterfaceError`, `RepresentationError`, `ContractResolutionError`, and `ContractError` remain separate categories. Unknown Extensions remain Core-valid when they occur in a permitted Slot, but their Runtime support is not guessed.

## Experimental Resolver L2 verification

Import `ResolverL2Verifier` from `@relink/web-runtime` and call `verify(request)` explicitly. This is a separate Resolver **L2 0.1-draft** API; `ARRuntime.load()` is unchanged. It performs anonymous HTTPS requests to the statement and authority endpoints; in `l1-bound` mode it can additionally observe the initial L1 303 without following it. It never fetches AR-XML, Manifest, or device resources, and it never authorizes or invokes capabilities.

### Inputs and trust

- `resolverService`: the HTTPS service base, such as `https://resolver.example/relink`, not the full Anchor URL. `anchorId` is the expected lowercase UUID from your application, not from the response.
- `trustAnchorBindings`: supply the expected Anchor and Entity ID, the initial algorithm (`ed25519`), the raw 32-byte public key in unpadded Base64URL, its key ID, initial epoch identifier, statement floor and start time. Include `minimumRecord`: an independently trusted Record generation and the lowercase SHA-256 hex digest of its canonical **payload**, not the envelope. The checkpoint must already be effective (`issuedAt <= now()`); a future checkpoint yields `UNVERIFIED` without using an older prefix. Provision the complete binding and a current trusted lower bound from your deployment policy, not from a public Resolver response, TLS, Manifest, or an admin login session. Never reuse the spec's public test keys in deployment.
- `now`: return trusted Unix seconds; return `undefined` when the clock is not dependable. `maxAuthorityAgeSeconds` is your deployment's finite upper bound on snapshot age. It should reflect the publisher's revocation publication policy. Signed time, not HTTP revalidation, determines freshness.
- The public verifier expects an `active` statement and an absolute HTTPS `descriptionLocation` without credentials. WebCrypto Ed25519 support is required; an unsupported browser returns `UNSUPPORTED_ALGORITHM`.
- `resourceNetworkPolicy` optionally accepts the same policy interface as `ARRuntime`. Pass the application's policy to both if they share one. L2 responses require HTTP 200; redirects are rejected without following them. Cross-origin public endpoints must allow CORS. No credentials are sent.
- The verifier stores accepted Record digests and the highest statement generation/digest per Anchor and epoch **in memory**, and serializes evaluations for each Anchor. At the end of a non-aborted evaluation, contiguous verified authority records consistent with the prior state and an effective policy checkpoint advance the authority history even if the statement fails. When a well-formed authority response contains an invalid Record, retain only the verified prefix before the failure; the response cannot verify the statement. Incomplete or ambiguous JSON framing does not update state. The effective snapshot must still be fresh to verify a statement; retaining an expired Record in the chain does not make it fresh. Only `VERIFIED` statements advance the statement maximum. Rejected authority material never advances either checkpoint. Reuse one verifier instance. After a reload or state loss, re-establish the binding and current checkpoint via the trusted policy channel before verifying again; restarting with the old checkpoint loses protection above that point. Recovery from compromise of the initial key requires re-bootstrap, not merely a re-fetch. A verdict is point-in-time, not a guarantee about later revocations.

### Reading the result

| Verdict | Meaning |
| --- | --- |
| `VERIFIED` | The signed location passed the requested checks at `evaluatedAt` (Unix seconds). It is not permission to fetch or invoke it. |
| `UNVERIFIED` | No conclusion: missing trust, clock, fresh authority or observable L1; or a transport failure. |
| `INVALID` / `ANCHOR_MISMATCH` | Invalid signed material, or it refers to a different Anchor. |
| `UNKNOWN_AUTHORITY` / `UNSUPPORTED_ALGORITHM` | Signer or identity is not trusted, or the signing algorithm is unavailable. |
| `EXPIRED` / `REVOKED` / `STALE` | Outside the statement window, signer revoked/compromised, or rollback/epoch mismatch. |
| `CONFLICT` / `MISMATCH` | Conflicting evidence, or the observed L1 Location differs from the signed Location. |

Results include `verificationMode`. For a protocol failure, inspect `phase` (the draft's §15.2 order) and `reason`. For an HTTP or other fetch failure, inspect `transport.endpoint`, `transport.reason`, and `transport.status` if present (e.g. `501` means the endpoint does not implement the requested operation). Some browser failures (such as blocked CORS and DNS errors) cannot be distinguished. `AbortSignal` cancels verification; it does not choose L1 instead.

`statement-only` does not confirm where L1 points. For `l1-bound`, the verifier compares the original Resolver 303 `Location` field to the signed string without URL normalization. Standard browser manual Fetch generally exposes only an opaque redirect, even with a CORS-exposed `Location`. That is `UNVERIFIED`, not a downgrade. A trusted application integration that can observe the original 303 for the exact L1 request may explicitly provide `l1Observation: { requestUrl, status: 303, location }` for that evaluation. Do not construct it from the signed URL, a final response URL, or redirect metadata that has lost the original field value.

See the [Resolver L2 0.1 draft](https://github.com/ranmaru50/relink-resolver/blob/26b05a9162f72f99c585b4e67050098d4ba3bf5e/docs/specs/resolver-l2-0.1-draft.md) and the [library guide](library-guide.md#verify-a-signed-resolver-announcement).
