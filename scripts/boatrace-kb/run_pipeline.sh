#!/usr/bin/env bash
# 競艇 KB 研究パイプライン（再現用）。DATA=TurfLab-data のパス
#   bash scripts/boatrace-kb/run_pipeline.sh "C:/#Project/Server/TurfLab-data"
set -euo pipefail
DATA="${1:?TurfLab-data path}"
HERE="$(cd "$(dirname "$0")" && pwd)"
KB="$DATA/boatrace-research/official-kb"
OUT="$DATA/boatrace-research/kb-research"
mkdir -p "$OUT"
cd "$HERE"
# 0) 公式 K/B 取得（既存はスキップ）
# python download_kb.py "$KB" 2024-12-01 2026-12-10
# 1) 解析
python -X utf8 parse_kb.py "$KB" "$OUT/parsed"
python -X utf8 extract_local_exhibition.py "$DATA" "$OUT/local_exhibition.parquet"
# 2) 特徴量（過去日のみ + 同日同場の先行レース）
python -X utf8 build_features.py "$OUT/parsed" "$OUT/features.parquet" "$OUT/local_exhibition.parquet"
# 3) リーク検査
python -X utf8 check_leak.py "$OUT/parsed" 2025-09-10
# 4) 月次ウォークフォワード予測（学習開始 2025-03-01、予測 2025-07〜2026-12）
#    ex は K ファイルのレース時点気象を含む（厳密には事後情報）ため、本番評価には気象なし exnw を使う
for V in pre ex exnw pl; do
  python -X utf8 walkforward.py "$OUT/features.parquet" "$OUT/preds" $V 2025-07 2026-12 2025-03-01
done
# 5) アンサンブル（重みは開発期間 2025-10〜2026-04 の LogLoss だけで決定）
python -X utf8 make_ens.py "$OUT/features.parquet" "$OUT/preds" 2025-10-01 2026-04-30 exnw pl ensnw
python -X utf8 model_report.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/preds" "$OUT/reports/model_quality.md" pre exnw pl ensnw
# 6) EV（配当期待・直接回収）月次ウォークフォワード
for V in pre pl ensnw; do
  python -X utf8 ev_walk.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/preds" $V "$OUT/ev" 2025-10 2026-12 2025-07-01
done
# 7) 研究（開発期間のみ）
python -X utf8 explore_meta.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/reports/meta_tendencies.md"
python -X utf8 explore_meta_roi.py "$OUT/reports/meta_tendencies-racewide.parquet" "$OUT/reports/meta_market_roi.md"
python -X utf8 explore_persist.py "$OUT/parsed" "$OUT/features.parquet" "$OUT/reports/persist.md"
python -X utf8 explore_market.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/preds" pl "$OUT/reports/market_pl_dev.md" 2025-10-01 2026-04-30
python -X utf8 explore_non1.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/preds" pl "$OUT/reports/non1_pl_dev.md" 2025-10-01 2026-04-30
for V in pre pl ensnw; do
  python -X utf8 research_select.py "$OUT/ev" $V "$OUT/reports/dev_select_$V.csv" 2025-10-01 2026-04-30
done
for C in "trifecta 1" "trifecta 2" "trifecta 4" "trio 1" "trio 2" "trio 3" "exacta 1" "exacta 2" "exacta 3"; do
  set -- $C; python -X utf8 aptitude.py "$OUT/features.parquet" "$OUT/parsed" "$OUT/preds" ensnw $1 $2 "$OUT/apt" 2025-10 2026-12 pre
done
python -X utf8 research_apt.py "$OUT/apt" ensnw "$OUT/reports/dev_apt_ensnw.csv" 2025-10-01 2026-04-30
# 8) 戦略を凍結 → 未使用期間に1回だけ適用
python -X utf8 freeze.py "$OUT/reports" "$OUT/strategies_frozen.json"
python -X utf8 final_select.py "$OUT/ev" "$OUT/strategies_frozen.json" "$OUT/final/test" 2026-05-01 2026-12-10
# 9) 展示の研究
python -X utf8 explore_exhibition.py "$OUT/features.parquet" "$OUT/preds" "$OUT/reports/exhibition_layout.md"
python -X utf8 explore_noex.py "$OUT/features.parquet" "$OUT/preds" "$OUT/reports/noex_predictable.md" 2025-07-01 2026-12-10
