# 学習データベース（learning-db-v1）

更新: 2026-12-31。分析専用のDB。予想の材料と結果を「1レース1頭1行」で残し、後からモデルを学習・検証できる形にする。
**本番のCore DBは読み書きしない。** 元のCSVから何度でも作り直せるので、壊れたら消して作り直す。

## 場所と作り方

| ファイル（`<DataHome>/learning/`） | 内容 |
|---|---|
| `learning.sqlite` | レース・出走馬・結果・特徴量・予想・仮想の買い目・実験・教訓 |
| `learning-odds.sqlite` | 確定オッズ（全券種）。整数の小さい行で持ち、新しいファイルだけ追加する |
| `build-report.json` / `odds-report.json` | 件数、月別件数、内容のハッシュ、読めなかった列や行 |
| `last-build.json` | Workerが作った日と結果。画面の状態 `learning_db` にも出る |
| `math-m1-frozen.json` | 毎日の数式予想が使う、固定した重み |

Workerは1日1回、60分以内に発走するレースが無い周期に作り直す。手動では次のとおり。

```
npm run learning:db -- build --csv-dir <nar-csv> --csv-dir <nar-archive> --exchange-dir <exchange> --out <...>/learning.sqlite --report <...>/build-report.json
npm run learning:db -- odds  --odds-dir <nar-archive> --out <...>/learning-odds.sqlite
npm run learning:db -- check --db <...>/learning.sqlite
```

- 入力は**本人が保存したCSV/ZIPだけ**。ダウンロードはしない。原本は読むだけで、PCの外にもGitHubにも出さない。
- 一時ファイルに作り、完成したときだけ置き換える。同じ入力からは同じ `content_sha256` になる。
- 払戻表は `nar-archive/` のZIPにだけある。同じ中身のファイルは一度だけ読む。
- 同じ月を保存し直したとき、結果の無い古い行は結果のある行に置き換える。結果どうしが食い違うレースだけ隔離する。
- 着順の付いた馬がいないレース（中止、保存時に未発走など）は残すが、`dev_*` には出さない。件数は `races_without_finish`。
- numpyが無い環境では特徴量だけを省き、ほかの表は作る。

## 表と、混ぜてはいけないもの

| 区分 | 表 |
|---|---|
| 発走前に分かる | `races`（条件・賞金・距離ほか）、`runners`（枠・斤量・馬体重・血統・生年月日・騎手・調教師ほか） |
| 発走後に分かる | `race_results`、`runner_results` |
| 市場（精算と比較の基準だけ） | `market_popularity`、`payouts`、確定オッズ |
| 計算・記録 | `features`（計算の版と「この日より前だけ」の日付つき）、`forecasts`、`bets`、`experiments`、`lessons` |
| 使わない行 | `quarantine`（重複の内容が食い違うレース、認識できないファイル） |

- 発走前と発走後は別の表にする。人気・オッズ・払戻は能力の特徴量に使わない。
- 馬場と天候は、CSVに載るのが確定後の値なので結果側に置く。
- CSVの「全成績」「騎手成績」などは、そのレース自身を含む数字か確認できないため、結果側の `printed_records_json` に残すだけで特徴量にしない。過去成績は前の行から計算する。
- 馬は「馬名・生年月日・母馬名」で区別する（`horse_key`）。公式の馬IDはCSVに無い。
- `lessons` は振り返りの仮説で、すべて `unverified`。検証しないまま予想には使わない。

## 最終確認用の期間

`races.period` は 2026-10-13 より前が `dev`、以後が `sealed`。開発には `dev_races` / `dev_runs` / `dev_features` だけを使う。
`sealed` の結果でモデルを選んだり採点したりするのは、本人が承認した最終確認の1回だけ。

## 毎日の数式予想と比較

1. Workerは予想の段階で、固定した同じ資料から数式モデルM1の勝率を先に作り、`exchange/forecasts/<日>/<レース>/math-m1.json` に一度だけ保存する。
2. 重みは 2026-10-12 までのレースで一度だけ決め、`math-m1-frozen.json` に固定する。結果が増えても変わらない。動くのは各馬の過去走だけ。CSVに無い直近の走は、固定資料の近走で補い、件数を `training.history` に残す。
3. AIには数式の答え・外部予想・前日の振り返りを渡さない。条件が変わったので記録名は `ai-independent-v3`。以前の `ai-independent-v2`（数式と外部予想を見ていた）とは合算しない。
4. 公式結果が入ると同じレースどうしを比べ、`forecast-comparison.json` と画面の「数式とAIの勝率くらべ」に出す。30R未満は判定しない。重みは変えない。

中央競馬は学習データが無いので `out_of_scope` と記録する。CSVやnumpyが無い、計算が失敗した、発走に間に合わなかった場合も理由を `math_forecasts` に残し、AIの予想は止めない。

numpyが必要。`python -m pip install -r scripts\python\requirements-forecast.txt`。別の環境に入れるときは `TURFLAB_FORECAST_PYTHON_BIN` でそのPythonを指定する。

## 実データでの確認（2026-12-30、本番とは別のフォルダーで実行）

- 公式CSV 2026-06-01〜11-20: 7,716R・79,064頭・払戻 90,495件（9券種）。作成は約16秒、約100MB。2回作って `content_sha256` が一致。
- 確定オッズ: 9,295,779行のうち 9,164,625行を保存（約45秒、約177MB）。残り131,154行はすべてオッズが0の組（売れなかった組と推定）で、`unusable` に数える。同じファイルの2回目は追加0件。
- 払戻と確定オッズ×100の一致率（10/12まで）: 単勝99.6%、馬複99.6%、馬単99.2%、3連複99.7%、3連単99.0%。不一致171件のうち170件は同着とみられるレース。残る1件（2026-07-21 門別1Rの馬単）は原因不明。
- 着順の付いた馬がいないレースは dev 25件、sealed 151件。dev の25件は払戻も無い。
- 数式予想は1レース約4〜6秒。重みは10/12までの5,922Rで決めた。最終確認用の期間の採点はしていない。
- 月を保存し直したときの置き換えは、実データでは未確認（テストのみ）。
