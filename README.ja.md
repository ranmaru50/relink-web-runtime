# RELink Web Runtime

**AR-XML Core 0.1 Draft 5** 向けの Experimental Web Browser Runtime です。

英語 README: [README.md](README.md)

利用ガイド: [Web開発者向けライブラリ利用ガイド](docs/library-guide.ja.md) / [English](docs/library-guide.md)

## Scope

Runtime は宣言的な AR-XML を読み込み、記述された Capability を自動実行せずに公開します。

```text
Entity 解決 → Fetch → Parse → Core Validate → AR-DOM 公開
                                                    ↓
                                      Application による明示 Invocation
```

Draft 5 では Entity、Capability、Invocation、Interface、InterfaceUse、Contract、Profile、Availability、Authorization、Execution を別概念として扱います。Capability や Interface を持たない Passive / Physical Entity も有効です。Draft 5 が既定の parser mode です。Draft 4 は `documentFormat: "draft4"` を指定した明示的な移行互換 mode としてのみ利用でき、Draft 5 conformance mode ではありません。

## Draft 5 の例

```xml
<ar-entity xmlns="https://relink.dev/ns/arxml/core/0.1"
           xmlns:http="https://relink.dev/ns/arxml/http/0.1"
           version="0.1">
  <interfaces>
    <interface id="web-api">
      <realization><http:api base="./api/" /></realization>
    </interface>
  </interfaces>
  <capabilities>
    <capability id="light" type="https://example.org/contracts/light/set/1">
      <invocation>
        <inputs><input name="on" type="boolean" /></inputs>
        <result>
          <outputs><output name="state" type="boolean" /></outputs>
          <representations><representation media-type="application/json" /></representations>
        </result>
      </invocation>
      <interface-uses>
        <interface-use ref="web-api">
          <mapping><http:operation method="POST" path="light/state" /></mapping>
        </interface-use>
      </interface-uses>
    </capability>
  </capabilities>
</ar-entity>
```

```ts
import { ARRuntime } from "@relink/web-runtime";

const document = await new ARRuntime().load("https://example.org/entities/light.arxml");
const light = document.getCapability("light");
const result = await light?.invoke({ on: true }, { accept: "application/json" });
```

`load()` は Capability を実行しません。`invoke()` が明示的な要求の境界で、Runtime 評価が `READY` の route を一意に選択する必要があります。READY route が複数ある場合は `RouteEvaluation.routeId` を渡し、曖昧な `interfaceRef` は拒否します。失敗した route の自動 retry は行いません。

## Runtime Model

Core Parser は root/version、閉じた Core Vocabulary、Cardinality、typed local ID、Reference、Core Data Type、exact-versioned Identifier、Extension Slot envelope を検証します。許可された Slot 内の未知 foreign Extension subtree は Core-valid のまま `OpaqueExtensionElement` として保存します。

Runtime Evaluation は Description Data と分離します。

```text
ContractResolution:    RESOLVED | UNRESOLVED
ProjectionValidation:  VALIDATED | UNVALIDATED | CONFLICT
RequirementEvaluation: SATISFIED | UNSATISFIED | UNKNOWN
Support:               SUPPORTED | UNSUPPORTED | UNKNOWN
Availability:          READY | UNAVAILABLE | UNKNOWN
```

`InMemorySemanticRegistry` と `SemanticRegistry` Port は、暗黙の Version 置換や first-wins 競合処理を行わず、exact Contract/Profile identity を解決します。

## HTTP Baseline

HTTP は Standard Interface Extension です。`http:api` は Interface の Realization に、`http:operation` は InterfaceUse の Mapping に置きます。Baseline は scalar GET Query Mapping と JSON Object の POST/PUT/PATCH Mapping をサポートします。JSON Result は宣言された Output 名をキーとする top-level object です。HTTP `2xx` は Interface success、non-`2xx` は Interface failure であり、Capability の Semantic Error へ推測変換しません。既定の HTTP adapter は redirect を拒否し、Invocation が未承認の origin へ暗黙に移動しないようにします。

## Development

```text
pnpm test
pnpm typecheck
pnpm build
pnpm verify:external
pnpm verify:artifacts
```

Public API は [docs/api.md](docs/api.md) と [docs/api.ja.md](docs/api.ja.md) に、Normative Draft 5 Reference は [docs/specs/arxml-core-0.1-draft5.md](docs/specs/arxml-core-0.1-draft5.md) にあります。

`main` は現在の Runtime 0.3.x 開発ラインで、公開済み Version は不変の tag と Release で保持します。`dist/` 全体は build/prepack で生成し、追跡しません。オプトインの Resolver L2 API は [0.3.0 リリースノート](docs/releases/0.3.0.ja.md) を参照してください。Standalone ESM は SHA-256 digest とともに Version 固定の Release asset として配布します。ブランチ方針、Package 検証、Release 手順は [ビルドとリリースの方針](docs/build-release.ja.md) を参照してください。
