/** 出馬表の調査でAIに返させるJSONの形。自動選定・URL指定・総合窓口の取得で共通。 */
export const RACE_RESEARCH_SCHEMA = `JSONは {races:[],limitations:[]}。各raceは track, jurisdiction:"JRA"または"NAR", race_name, race_no:整数, race_key_human:"YYYY-MM-DD|場名|7R", scheduled_start_at_jst:ISO時差付き, distance_m, surface, horses,
research:{source_url:公式出馬表の完全URL,read_from:公式出馬表のページを実際に開いて読んだときだけ"official_page"、検索結果の要約から読んだときは"search_summary",headcount:掲載全頭数,weather:nullまたは観測値,going:nullまたは観測値,selection_reason,limitations:[]}。
horseは horse_number,horse_name,jockey,draw_number,weight_kg,status:"active"|"scratched"|"cancelled",jockey_observation:nullまたは出馬表で確認した組合せ実績の短い要約,
recent_runs:[{date_jst:"YYYY-MM-DD",track,distance_m,surface:nullまたは"ダート"か"芝",going,finish:nullまたは着順,corners:[通過順位の整数],field_size:nullまたは頭数, carried_weight_kg:nullまたは斤量,finish_time_s:nullまたは走破時計の秒数,last_3f_s:nullまたは上がり3Fの秒数}]。
近走は公式出馬表の掲載から各馬最大5走（直近を優先）。過去走の欄には着順・日付・馬場に続けて「12頭」の形で頭数があるので、全頭・全走の着順、頭数、走破時計、通過順を読む。走破時計は秒にする（1:58.3は118.3）。読めない値はnull、通過順不明は[]。公式個体ID・未知値を創作しない。予想や展開はこの段階で行わない。採点材料が一部欠けても全頭出馬表を保存できる。出馬表を確保できない場合はraces空とlimitationsに理由。`;
