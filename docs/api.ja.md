# RELink Web Runtime Public API Reference

これは Draft 5 Runtime 移行版の正式な Public API Reference です。Experimental API のため、`1.0.0`未満では Release 間の後方互換性を保証しません。

英語版: [Public API Reference](api.md)

```ts
import { ARRuntime } from "@relink/web-runtime";
```

## Runtime / Specification Baseline

| Runtime | AR-XML Core | Resolver Core | Manifest |
| --- | --- | --- | --- |
| 0.2.0 | 0.1 Draft 5 | 0.1 | 0.1 |
| 0.3.0 | 0.1 Draft 5 | 0.1 | 0.1 |

## Loading と明示 Invocation

`ARRuntime.load()` は Entity 解決、リソース取得、XML Parsing、Core Validation、AR-DOM の公開を行います。Capability を自動実行することはありません。

```ts
const runtime = new ARRuntime();
const document = await runtime.load("https://example.test/entity.arxml");
const capability = document.getCapability("light");
const result = await capability?.invoke({ on: true }, { accept: "application/json" });
```

`RuntimeCapability.invoke()` が Application/Human による明示的な要求の境界です。Input を検証し、一意な READY Route（複数ある場合は `routeId`、または一意な `interfaceRef` を明示）を選択し、対応する Extension Mapping を1回だけ実行して semantic Output を返します。Transport、Interface、Representation、Capability error の後に別 Route を自動 retry しません。

既定の `ARRuntime` document format は Draft 5 です。Draft 4 は Draft 5 conformance mode ではなく、`{ documentFormat: "draft4" }` を指定した明示的な移行互換 mode としてのみ利用します。既定の Draft 5 validator は Draft 4 Capability child を拒否します。

Draft 4 互換 mode の Result では `outputs` の省略または空の `outputs` を許可します。HTTP 204 は Output が宣言されていない場合のみ空の値で成功し、応答 Content-Type や本文の decode を必要としません。Output が宣言されていれば HTTP 204 は `RepresentationError` になります。Draft 5 は引き続き Result の宣言時に1件以上の Output を必須とします。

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

`url` は最終的な AR-XML 取得 URL です。相対 HTTP `http:api` / `http:operation` URI の解決基準になります。

READY な `InterfaceUse` route が複数ある場合、呼び出し側は `routeId` を指定する必要があります。Route handle は `RouteEvaluation.routeId` で公開され、同じ `interfaceRef` を共有する route を document order で暗黙選択しません。

## Draft 5 Description Model

- `Capability` は issuer-authored な `Invocation` と `InterfaceUse` の記述データを持ちます。変更可能な Runtime 状態は持ちません。
- `InterfaceDefinition` は Entity 共有の Interface で、foreign `Attachment` または `Realization` Extension と Interface Requirements を持てます。
- `InterfaceUse` は Interface を参照し、任意で1つの Mapping Extension を持ちます。同じ Interface への複数参照が可能で、順序は Preference を示しません。
- `OpaqueExtensionElement` は許可された Extension Slot 内の未知 foreign subtree を保存します。
- `Result` は1件以上の名前付き Output と任意の Representation を持ちます。Draft 4 の `errors` child は Draft 5 Core にありません。

Runtime から導出された状態は `CapabilityEvaluation` で公開します。

```ts
interface CapabilityEvaluation {
  contractResolution: "RESOLVED" | "UNRESOLVED";
  projectionValidation: "VALIDATED" | "UNVALIDATED" | "CONFLICT";
  availability?: "READY" | "UNAVAILABLE" | "UNKNOWN";
  routes: readonly RouteEvaluation[];
}
```

Invocation がない Capability には Availability 値がありません。Load、Inspection、Contract Resolution、Availability Evaluation は Capability の副作用を発生させません。

## Semantic Registry

Contract と Profile は exact identity で解決します。`latest` の置換や first-wins の競合処理は行いません。

```ts
new ARRuntime({
  semanticRegistry: new InMemorySemanticRegistry([contract], [profile]),
});
```

既定の `EmptySemanticRegistry` は Contract/Profile を `UNRESOLVED` とします。Registry の解決は定義の認証や Authorization を意味しません。

`CapabilityContract.permittedInputRequirednessNarrowing` には、Entity 側で `required: false` → `true` の strengthening を許可する Contract Input 名を明示します。この宣言がない strengthening と weakening は既知の `CONFLICT` です。opaque な Requirement の追加と projection compatibility は分離して評価します。

`RuntimeDocument.evaluateProfile()` は、Capability、Property、Identifier、Interface 要件を含むロード済み文書全体を評価します。必須の Invocation/Output 制約について証拠が不足する場合は、誤って適合とせず `UNDETERMINED` を返します。

## HTTP Standard Interface Extension

Draft 5 の HTTP 動作は Core Interface の構文ではありません。次の2つを認識します。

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

Baseline は GET の scalar query mapping と、POST/PUT/PATCH の JSON object mapping をサポートします。JSON Result を宣言した場合は `application/json` が必須で、Response は全 Output を含む top-level JSON object でなければなりません。`2xx` は HTTP success、non-`2xx` は Interface failure です。HTTP status を Capability の semantic error へ推測変換しません。既定の Browser HTTP adapter は `redirect: "error"` を使用し、未承認の redirect origin へ Invocation が暗黙に移動しないようにします。

## Ports と Errors

`XMLParser`、`ResourceFetcher`、`HTTPInvoker`、`NetworkPolicy`、`ResourceNetworkPolicy` は Browser Adapter と Test のために差し替え可能です。`SemanticRegistry` は exact-identity definition の境界です。

すべての Error は `ARRuntimeError` を継承します。`ParseError`、`ValidationError`、`TransportError`、`InterfaceError`、`RepresentationError`、`ContractResolutionError`、`ContractError` は別カテゴリです。許可された Slot 内の未知 Extension は Core-valid のまま保持されますが、Runtime support を推測しません。

## 実験機能：Resolver L2 の検証

`@relink/web-runtime` の `ResolverL2Verifier` を使い、`verify(request)` を明示的に呼び出します。これは **Resolver L2 0.1-draft** 用の独立した API です。従来の `ARRuntime.load()` は変わりません。検証時は署名付き案内と発行権限の履歴を匿名の HTTPS GET で取得します。`l1-bound` では必要に応じて最初の L1 303 を転送せずに確認します。AR-XML、Manifest、デバイスへのアクセスや Capability の実行・認可は行いません。

### 検証を始める前に

- `resolverService` は `https://resolver.example/relink` のようなサービスのベース URL です。`anchorId` は、応答ではなくアプリが元から知っている小文字の UUID を指定します。
- `trustAnchorBindings` には、Anchor、Entity ID、初期の署名方式（`ed25519`）、32バイトの初期公開鍵（パディングなしの Base64URL）、鍵 ID、初期 epoch ID・開始時刻・最小の案内世代を指定します。`minimumRecord` には、信頼済み権限レコードの世代と、その **payload** の正準バイト列の SHA-256（小文字の16進数）を指定します。指定したチェックポイントは評価時刻に発効済み（`issuedAt <= now()`）である必要があります。未発効なら古いレコードで代用せず、`UNVERIFIED` を返します。初期情報と信頼できる最新の下限は、公開 Resolver の応答や HTTPS 接続先、Manifest、管理ログインではなく、導入先の信頼済み経路から受け取ってください。仕様書の公開テスト鍵は本番用ではありません。
- `now` は信頼できる UNIX 秒を返します。時刻を保証できないときは `undefined` を返してください。`maxAuthorityAgeSeconds` は発行側の失効情報の更新方針に合わせた、権限レコードの有効鮮度の上限です。HTTP 再取得時刻ではなく、署名された発行時刻を使います。
- 公開 Resolver の検証では、`active` の案内と、認証情報を含まない絶対 HTTPS の `descriptionLocation` を受け付けます。WebCrypto の Ed25519 に未対応のブラウザでは `UNSUPPORTED_ALGORITHM` を返します。
- `resourceNetworkPolicy` は `ARRuntime` と同じポリシー型です。両者に共通の方針を適用する場合は同じ設定を渡します。L2 の取得は HTTP 200 が必要で、リダイレクトは追いません。別オリジンからの取得には CORS の許可が必要です。認証情報は送りません。
- 検証器は Anchor ごとに、受理済みレコードと epoch ごとの最大案内世代を**メモリ内**に記録します。同じ Anchor の判定は順に処理します。中断せずに評価を終えた場合、発効済みのチェックポイントに達し、それまでの履歴と矛盾しない連続した検証済みレコードを保持します。形式が正しいレスポンス内に不正なレコードがあれば、直前までの検証済み履歴だけを保持し、今回の案内は合格にしません。JSON 応答が途中で途切れたり、外側の構造が曖昧だったりする場合は、履歴を更新しません。案内の検証には最新の発効済みレコードが鮮度を満たす必要があり、期限切れのレコードを履歴に保持しても有効にはなりません。案内の最大世代を進めるのは `VERIFIED` の場合だけです。未検証の権限資料では、どちらの状態も進めません。検証器を使い回し、ページ再読込などで状態を失ったら、信頼済み経路から現行のチェックポイントを再取得してください。古いチェックポイントで作り直すと、それ以降の巻き戻しを検出できません。初期鍵が侵害された場合は信頼情報の再設定が必要です。判定はその時点のもので、将来の失効を保証しません。

### 判定の見方

| 判定 | 意味 |
| --- | --- |
| `VERIFIED` | `evaluatedAt`（UNIX 秒）時点で、選んだモードの検証を通過。リンクを開いたり機器を操作したりする許可ではありません。 |
| `UNVERIFIED` | 判断材料不足。信頼情報・時刻・鮮度・L1 観測の不足や、通信エラーが含まれます。 |
| `INVALID` / `ANCHOR_MISMATCH` | 署名資料が不正、または期待した Anchor と異なります。 |
| `UNKNOWN_AUTHORITY` / `UNSUPPORTED_ALGORITHM` | 発行者を信頼できない、または署名方式を検証できません。 |
| `EXPIRED` / `REVOKED` / `STALE` | 有効期間外、鍵の失効・侵害、または古い世代・異なる epoch です。 |
| `CONFLICT` / `MISMATCH` | 署名資料に矛盾がある、または元の L1 転送先と署名された案内先が一致しません。 |

判定には `verificationMode` が付きます。検証が失敗したら `phase`（仕様 §15.2）と `reason` を、取得が失敗したら `transport.endpoint`、`transport.reason`、取得できた場合は `transport.status` を確認します。例：`501` はその操作を実装していない応答です。ブラウザは CORS 拒否と一部の通信障害を区別できません。`AbortSignal` で中断できますが、L1 には自動で切り替えません。

`statement-only` は L1 の転送先まで確認したことにはなりません。`l1-bound` は最初の Resolver 303 の `Location` と署名された文字列を URL 正規化せずに比較します。通常のブラウザ Fetch では、CORS で `Location` を公開しても手動リダイレクト応答が不透明になるため、`UNVERIFIED` になります。元の 303 を観測できる信頼済みの連携先がある場合に限り、その評価に `l1Observation: { requestUrl, status: 303, location }` を渡せます。署名された URL や最終到達 URL から観測値を作ってはいけません。

参照：[Resolver L2 0.1 ドラフト](https://github.com/ranmaru50/relink-resolver/blob/26b05a9162f72f99c585b4e67050098d4ba3bf5e/docs/specs/resolver-l2-0.1-draft.md)、[ライブラリ利用ガイド](library-guide.ja.md#署名付きの案内を検証する)。
