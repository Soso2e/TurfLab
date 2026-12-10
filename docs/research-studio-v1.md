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

Open `/boatrace/studio` from the authenticated competition navigation. Set model IDs, selection modes, target rates, and dates; export the JSON plan. Run the local CLI and import its report.json to inspect per-strategy results. This first increment is file-based; no background jobs or API are exposed. No raw race data is uploaded by the page.

## Next increments

Connect shared registry (#159), multi-run comparison, permission-scoped external API and isolated job queue; add other ticket types only after payout evidence and evaluation contracts are established. Preserve independent holdouts. No Muse connection, real-data execution or production deployment is claimed by this initial increment.
