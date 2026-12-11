# 集計済み統計テーブル（Stats Tables）設計・運用ガイドライン

## 概要
TurfLab において、過去の全レース結果を都度スキャン・再計算するコスト（D1読み取り負荷・計算時間）を抑え、スプレッドシートのように高速に傾向を参照・分析するための「集計済みテーブル群」の設計・運用ガイドラインです。

- **基本方針**: 勝率などの「率（%）」ではなく、**`starts`（出走数）、`wins`（1着）、`places`（2着）、`shows`（3着）などの整数カウント（分子・分母）**を保持し、新規レース確定時に増分更新（`+1`）できる構造とする。
- **受け皿の網羅**: D1スキーマ（`database/d1/003-stats-tables.sql`）には全テーブルを定義し、データソースの整備状況と予想への貢献度に応じて **3分類の優先度（Tier 1〜3）** で段階的に集計・運用する。

---

## 優先度 3分類

### Tier 1（最優先・即戦力）：既存データで即集計でき、予想インパクトが最大
現在の `races` / `race_entries` / `race_results` / `performances` / NAR CSV コーパスから即座に集計可能で、コース適性・騎手適性・馬場傾向のベースとなるテーブル群。

| テーブル名 | 切り口 | 主な用途 |
| :--- | :--- | :--- |
| `horse_track_stats` | 馬 × 競馬場 | 左回り/右回り、坂の有無、ローカル得意の判定 |
| `horse_course_stats` | 馬 × コース（場×芝/ダ×距離） | 当該コースのピンポイント適性 |
| `horse_distance_band_stats` | 馬 × 距離帯 × 芝/ダ | 短距離/マイル/中距離/長距離の適性 |
| `horse_going_stats` | 馬 × 馬場状態 × 芝/ダ | 良/稍重/重/不良の道悪巧拙 |
| `jockey_track_stats` | 騎手 × 競馬場 | 特定の場での騎手信頼度 |
| `jockey_course_stats` | 騎手 × コース | 当該コースでの騎手信頼度 |
| `course_tendency_stats` | コース（場×芝/ダ×距離×馬場） | 平均タイム、上がり3F、基本傾向 |
| `course_draw_stats` | コース × 枠番帯（内/中/外） | 内枠有利・外枠有利のバイアス |
| `course_style_stats` | コース × 脚質 | 逃げ残り・差し決着の傾向 |
| `course_popularity_stats` | コース × 人気帯 | 荒れやすいコースか堅いか |
| `model_course_stats` | 予測モデル × コース | どのAIモデルがどの場に強いか |

---

### Tier 2（中優先・深掘り分析）：派生計算や組み合わせで威力を発揮
既存データから日付差分の計算や、複数エンティティの掛け合わせを行うことで集計できるテーブル群。

| テーブル名 | 切り口 | 主な用途 |
| :--- | :--- | :--- |
| `horse_rotation_stats` | 馬 × レース間隔 | 連闘/中1-2週/中3-4週/休み明けの適性 |
| `horse_style_stats` | 馬 × 脚質 | 逃げた時・差した時の好走率 |
| `horse_draw_stats` | 馬 × 枠番帯 × 芝/ダ | 揉まれ弱さ・外枠適性 |
| `horse_season_stats` | 馬 × 季節・月別 | 夏馬・冬馬の傾向 |
| `horse_class_stats` | 馬 × クラス | クラス昇級・降級での通用度 |
| `jockey_distance_band_stats` | 騎手 × 距離帯 × 芝/ダ | 騎手の距離適性 |
| `jockey_going_stats` | 騎手 × 馬場状態 × 芝/ダ | 道悪上手な騎手の特定 |
| `jockey_style_stats` | 騎手 × 脚質 | 逃げが得意・差しが得意な騎手 |
| `jockey_draw_stats` | 騎手 × 枠番帯 | 内枠さばき・外枠被せの上手さ |
| `jockey_popularity_stats` | 騎手 × 人気帯 | 1番人気信頼度 vs 穴馬回収率 |
| `jockey_recent_form_stats` | 騎手 × 直近調子 | 直近30日/90日の好不調 |
| `jockey_trainer_combos` | 騎手 × 調教師（× 競馬場） | 勝負気配・黄金コンビ |
| `horse_jockey_combos` | 馬 × 騎手 | 手の合う騎手・乗り替わり効果 |
| `course_pace_stats` | コース × ペース（H/M/S） | ペース別の決着傾向 |
| `track_day_bias_stats` | 開催日/開催週 × 馬場状態 | 開幕週の前残り・最終週の外差し |
| `odds_band_roi_stats` | オッズ帯 × 券種 | 回収率・的中率の期待値帯 |

---

### Tier 3（将来拡張・外部マスタ連携）：調教師・血統・馬主・生産者データの充実後に稼働
調教師・種牡馬（Sire）・母父（BMS）・馬主・生産牧場などのマスタデータが十分に蓄積・紐付けられた段階で本格稼働させるテーブル群。

| テーブル名 | 切り口 | 主な用途 |
| :--- | :--- | :--- |
| `trainer_track_stats` | 調教師 × 競馬場 | 遠征得意・地元強い厩舎 |
| `trainer_course_stats` | 調教師 × コース | 勝負コースの把握 |
| `trainer_rotation_stats` | 調教師 × レース間隔 | 休み明け仕上げ・叩き2戦目得意 |
| `trainer_popularity_stats` | 調教師 × 人気帯 | 人気馬の信頼度・穴気配 |
| `trainer_class_stats` | 調教師 × クラス | 新馬戦・未勝利・重賞得意 |
| `sire_course_stats` | 種牡馬 × コース | 血統によるコース適性 |
| `sire_going_stats` | 種牡馬 × 馬場状態 × 芝/ダ | 道悪の鬼・重馬場適性 |
| `sire_distance_band_stats` | 種牡馬 × 距離帯 × 芝/ダ | 血統の距離適性 |
| `sire_age_stats` | 種牡馬 × 馬齢 | 早熟・晩成傾向 |
| `bms_course_stats` | 母父（BMS）× コース・馬場・距離 | 母系からの適性補完 |
| `jockey_owner_combos` | 騎手 × 馬主 | 主戦・勝負騎乗 |
| `trainer_owner_combos` | 調教師 × 馬主 | 外厩・勝負ライン |
| `owner_track_stats` | 馬主 × 競馬場・クラス | ご当地馬主・特定場の勝負 |
| `breeder_course_stats` | 生産牧場 × 距離帯・芝/ダ・馬齢 | 牧場ごとの仕上げ傾向 |
