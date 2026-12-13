# Research Studio v1 (#173)

Initial isolated research increment, reusing `StrategySpec`, `evaluateStrategies`, existing time-series forecast caches and the existing archive loader. The plan is a versioned JSON contract shared by human and AI clients. No live purchase, deployment or runtime database operations.

## Plan format

```json
{
  "version": "research-studio-v1",
  "modelIds": ["B13", "B13v3Ex"],
  "selections": ["none", "existing", "model"],
  "targetRates": [100, 50, 20, 10],
  "from": "2026-11-01",
  "to": "2026-11-30"
}
```

From a clean TurfLab checkout:

```sh
npx tsx scripts/boatrace-research-studio.ts plan --plan plan.json
npx tsx scripts/boatrace-research-studio.ts run --plan plan.json --data <TurfLab-data> --cache <existing-strategy-backtest> --out <new-private-directory>
```

The output parent must already exist; the output directory must not exist and must be outside both Git checkouts and the cache. Store plan.json outside the code checkout (clean status required). The existing dataset loader uses Windows PowerShell and syncs the data checkout before reading. Pass `--historical` only for exploratory replay with historical assumptions. Cache report must have a matching forecastFileHash. JSON results include per-strategy results, input hash, source code/data revision and experiment identity.

This is a retrospective tool, not a holdout or prospective approval. Existing model gates remain intact. The existing payout schema only certifies trifecta, and existing StrategySpec is fixed at 200 yen per race. Exacta/trio and variable ticket counts require a separate audited data/settlement extension; do not report them as supported yet.

## Web UI

### 条件別の的中・回収率

`/boatrace/studio` の「条件別の的中・回収率」は、本人認証後にCoreの保存データを最大31日読み込み、3つのタブの選択を画面の成績カードに即時反映する。Webは `GET /api/boatrace/research-day?date=YYYY-MM-DD&view=studio` で研究に必要な値だけを取得する。

初めて開くと当日を含む7日間を自動で読み込む。期間を変えるときは「期間を適用」を押す。同じブラウザタブで詳細画面から戻ると、最後に適用した期間・設定・照合済み払戻を復元する。日別データは過去の確定済みなら60分、当日・未確定・保存データなしなら5分再利用する。「最新データに更新」で期間全体を取得し直せる。

1. **レース条件**。期間、競艇場、開催グレード、天気、風速、波高、級別・展示タイムの標準偏差で絞り込む。レース番号・場名などを空白区切りで検索でき、対象レースは締切時刻や風速などで並び替えられる。開催グレードは公式日別番組、気象は締切前の取得記録に基づく。
2. **予想方法を選ぶ**。HydroEnsなど締切前に保存されたモデルを選ぶ。複数モデルを選ぶと、選んだ全モデルの予想がそろったレースを共通の比較対象にする。結果表に使った版を表示する。
3. **買い方を選ぶ**。保存された3連単予想の先頭1点または2点を各100円で評価。2連単は1・2着、3連複は上位3艇の順不同に写し、同一組み合わせを1点にまとめる。変換後の点数を用いて投入額を計算する。

「条件別の内訳」は場×グレード・開催日などで集計し、的中率・回収率・確定数で並び替えられる。「他の値と比較する条件」を選ぶと、その条件の選択値とそれ以外の既知値を重複しない2群に分け、残りの条件・検索・モデル・券種・点数を固定して比較する。各群の確定数と的中率・回収率の差をポイントで表示する。選別結果は過去データの観察差として扱い、別開催で再現を確認する。

的中率の分母は通常の公式結果があり、変換後の買い目が全返還でなかったレース。回収率は投入額に対する払戻・返還の割合。中止・不成立・特別払戻は集計から除外する。回収率は必要な券種別公式払戻が揃った区分に表示し、最大受取の1Rを外した回収率も併記する。モデルを増やすと共通の比較対象が変わるため、件数を添えて読む。

新規に取得する通常結果では2連単・3連複の公式払戻も保存する。旧アーカイブは確定3連単の組み合わせから的中を判定する。券種別の公式払戻が得られた場合はその券種の公式的中組み合わせを使う。「未取得の公式払戻を確認」で公式ページを順次照合し、保存済み結果との一致を確認できた払戻をその画面の集計に補う。

#### AIからの条件別集計

本人認証の `Authorization: Bearer …` と `Content-Type: application/json` を付けて `POST /api/boatrace/research-query` を呼ぶ。画面の「AI用の研究条件」からも同じJSONを取得できる。

```json
{
  "version": "boatrace-conditions-v1",
  "from": "2026-12-08",
  "to": "2026-12-11",
  "models": ["HydroEns", "Hydro"],
  "kinds": ["trifecta"],
  "limit": 2,
  "group": "date",
  "filters": { "venue": "蒲郡" },
  "contrast": "venue",
  "sort": "wind"
}
```

- `kinds` は `exacta`（2連単）、`trifecta`（3連単）、`trio`（3連複）。`limit` は1または2。`filters` は `venue`、`grade`、`weather`、`wind`、`wave`、`sigma`、`exhibition` の表示値。`group` は同じ軸に加えて `meeting`、`date` を指定できる。`contrast` は絞り込みに含まれる軸から1つ指定する。
- `search` は任意。`sort` は `cutoff`（既定）、`venue`、`wind`、`wave`、`sigma`、`exhibition`。`races` は20件ずつ返し、次ページは `nextOffset` を `offset` に渡す。ページを変えても集計は対象全体で計算する。
- `rows` は合計と内訳、`contrasts` は選択値と比較先の集計および差。`hitRate`、`roi`、各差は比率で返し、たとえば `0.292` は29.2%、差 `0.05` は5ポイント。`null` は分母なし・公式払戻欠測などで算出できない値。`emptyDates`、`unavailableModels`、`options` で保存状況と選択肢を確認できる。
- `payoutRaceIds` は公式払戻を補える候補。必要なレースIDを `verifyPayouts` に最大12件指定すると、今回の応答に限って照合済みの公式払戻を集計に使う。個別結果は `payoutChecks` に入る。画面で13件以上を補った場合は、期間や条件を絞って再実行すると同じ対象をAPIで照合できる。

### 選別戦略のバックテスト

Open `/boatrace/studio` from the authenticated competition navigation. Set model IDs, selection modes, target rates, and dates; export the JSON plan. Run the local CLI and import its report.json to inspect per-strategy results. The file-based workflow remains available. The local development server also proxies the research gateway described below. No raw race data is uploaded by the page.

## Next increments

Connect the job journal to the canonical Experiment Registry (#159), multi-run comparison, approved remote access for Muse, and expand ticket types only after payout evidence and evaluation contracts are established. Preserve independent holdouts. No Muse connection, real-data execution or production deployment is claimed.


## Local research gateway (increment 2)

The job journal is operational metadata for this gateway, not a replacement canonical research registry. Each agent uses the same plan contract with a separate authenticated identity. A designated audit identity can read all job summaries but cannot submit or cancel. This gateway is intentionally retrospective only.

### Operator setup

Create an empty private research workspace outside the code/data/cache directories. Create an identities JSON file outside the Git checkouts, with a separately generated random token per client (at least 32 URL-safe characters). Keep that file private; do not commit it, share the audit token with research agents, or reuse runtime API keys. Example schema (placeholders are not usable tokens):

```json
[
  {"actor":"claude","token":"REPLACE_WITH_RANDOM_TOKEN"},
  {"actor":"muse","token":"REPLACE_WITH_ANOTHER_RANDOM_TOKEN"},
  {"actor":"auditor","token":"REPLACE_WITH_AUDIT_TOKEN","audit":true}
]
```

Generate tokens locally with e.g. `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.

```sh
npm run boatrace:studio-server -- --data DATA_CHECKOUT --cache FROZEN_BACKTEST_DIR --root PRIVATE_WORKSPACE --identities PRIVATE_IDENTITIES_JSON
```

The server binds to 127.0.0.1:8792 only. The existing evaluator reads/synchronizes the operator-selected data checkout using its Windows loader; no arbitrary paths or shell commands can be supplied by clients. Run from a clean checkout. Data revisions can change between jobs: inspect the returned data/code/cache hashes before comparing. The gateway will halt if the pinned forecast cache changes or a worker fails.

Start `npm run dev` and use the existing authenticated `/boatrace/studio` page. The local Vite proxy forwards `/research/v1` to port 8792; the research key is only held in React state. The gateway is not a production Worker route. The existing production deployment and live ledger are untouched.

### Agent contract

All requests require Authorization: Bearer <research-token>. JSON request bodies require Content-Type: application/json. Base URL is http://127.0.0.1:8792/research/v1.

| Method | Path | Purpose |
|---|---|---|
| GET | /catalog | Available models/date coverage, forecast hash, limitations |
| POST | /validate | Validate submission and count cases, no execution |
| POST | /jobs | Submit research hypothesis and plan |
| GET | /jobs | Actor-scoped history (audit sees all) |
| GET | /jobs/{id} | Status and registered hypothesis |
| GET | /jobs/{id}/result | Completed aggregate result, without raw records or local paths |
| POST | /jobs/{id}/cancel | Cancel queued own job |

Submit JSON with requestId, hypothesis and plan (same plan as above). Reusing an ID with the same input is idempotent; a different input is rejected. Use distinct request IDs and hypotheses for distinct research approaches. Statuses: queued, running, completed, failed, cancelled. Use explicit refresh/polling with reasonable intervals. Audit uses its own credentials.

The gateway is single-process, serial execution (one running job, up to 16 active globally, 4 per actor, 1,024 active cases, 256 per plan, 200 total journal records, 367 days per plan). It limits request bodies and request rate. Worker timeout is 10 minutes; failure stops queue processing until operator inspection. Queued cancellation only. Interrupted running jobs are marked failed when the journal is reopened; retry with a new request ID. After abnormal exit or worker interruption, verify no child process remains before removing the private .gateway-lock manually; do not remove it during active execution. Worker stdout/stderr is stored privately in jobs/<id>.worker.log. Journal retention/archive is operator-managed.

### External agents

Muse/Codex/Claude can use the same HTTP contract if an approved client/network route exists. The default listener is not remotely reachable. Do not expose it on the public internet; any remote access requires a separately reviewed authenticated private tunnel/proxy with encrypted transport and separate tokens. No actual Muse connectivity is claimed. No production credentials, real purchase operations, raw record downloads, or arbitrary executable endpoints are provided.

This is an initial local job gateway, not the final distributed worker/registry system. Independent holdout enforcement, cross-process locking beyond the workspace lock, multi-run analytics, distributed execution, real-data load tests, and additional ticket types remain open.
