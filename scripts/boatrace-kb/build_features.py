"""parse_kb.py の出力から、1行=1艇の特徴量テーブルを作る（リーク防止: 過去日のみ + 同日同場の先行レースのみ）。

usage: python build_features.py PARSED_DIR OUT_PATH [LOCAL_EXHIBITION_PARQUET]

出力列の接頭辞:
  pre_*  : 番組表時点(前日〜当日朝)で取得可能 → 展示なしモデルの入力
  ex_*   : 展示・直前情報(締切前) → 展示ありモデルの入力
  y_*    : 事後(教師)  ※学習ラベル/分析のみ
"""
import sys, pathlib
import warnings
import numpy as np
warnings.filterwarnings("ignore")
import pandas as pd

GRADE = {"A1": 4, "A2": 3, "B1": 2, "B2": 1}
WIND_DIRS = {"北": 0, "北北東": 22.5, "北東": 45, "東北東": 67.5, "東": 90, "東南東": 112.5, "南東": 135, "南南東": 157.5,
             "南": 180, "南南西": 202.5, "南西": 225, "西南西": 247.5, "西": 270, "西北西": 292.5, "北西": 315, "北北西": 337.5}


def rolling_sum(events: pd.DataFrame, queries: pd.DataFrame, keys, cols, window: str, prefix: str):
    """events: keys+date+cols(値)。queries: keys+date。各queryについて (date-window, date) の合計(当日を含まない)。"""
    ev = events.groupby(keys + ["date"], as_index=False)[cols].sum()
    q = queries[keys + ["date"]].drop_duplicates()
    allr = pd.concat([ev, q.assign(**{c: 0.0 for c in cols})], ignore_index=True)
    allr = allr.groupby(keys + ["date"], as_index=False)[cols].sum().sort_values(keys + ["date"])
    allr = allr.set_index("date")
    r = allr.groupby(keys, sort=False)[cols].rolling(window, closed="left").sum().reset_index()
    r = r.fillna(0.0).rename(columns={c: prefix + c for c in cols})
    return q.merge(r, on=keys + ["date"], how="left")


def parse_kokusetsu(s):
    if not isinstance(s, str):
        return 0, np.nan, 0, 0
    ch = [c for c in s[1:] if c != " "]
    fin = [int(c) for c in ch if c.isdigit()]
    bad = sum(1 for c in ch if not c.isdigit())
    if not fin:
        return len(ch), np.nan, 0, bad
    return len(ch), float(np.mean(fin)), sum(1 for f in fin if f == 1), bad


def main():
    src, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    races = pd.read_parquet(src / "races.parquet")
    ents = pd.read_parquet(src / "entries.parquet")
    pays = pd.read_parquet(src / "payouts.parquet")
    for d in (races, ents, pays):
        d["date"] = pd.to_datetime(d["date"])
    key = ["date", "venue", "rno"]

    # ---- 有効レース: 番組表6艇 + 成績あり
    ents = ents.dropna(subset=["racer"]).copy()
    ents["racer"] = ents["racer"].astype(int)
    cnt = ents.groupby(key).size().rename("n").reset_index()
    races = races.merge(cnt, on=key, how="inner")
    races = races[races.n == 6].drop(columns="n")
    ents = ents.merge(races[key], on=key)

    # ---- ラベル
    ents["y_finish"] = ents["finish"].where(ents["finish"].between(1, 6)).fillna(7).astype(int)  # 7=失格/欠場/F等
    ents["y_course"] = ents["course"]
    ents["y_st"] = ents["st"]
    ents["y_dq"] = ents["finish"].isna()
    has_result = ents.groupby(key)["y_finish"].apply(lambda s: (s <= 3).sum() >= 3).rename("has_result").reset_index()
    races = races.merge(has_result, on=key)

    # ---- 決まり手を艇行に
    ents = ents.merge(races[key + ["kimarite"]], on=key, how="left")
    win_course = ents[ents.y_finish == 1][key + ["course"]].rename(columns={"course": "win_course"})
    ents = ents.merge(win_course.drop_duplicates(key), on=key, how="left")

    # 展示タイムのレース平均差（過去レース分は機力・選手の「伸び」の代理として集計に使う）
    ents["ex_time"] = ents["ex_time"].where(ents["ex_time"].between(6.0, 8.0))
    ents["exrel"] = ents["ex_time"] - ents.groupby(key)["ex_time"].transform("mean")

    # ================= 過去実績イベント（事後情報 → 未来の特徴量にのみ使う）
    ev = ents[ents["finish_raw"].notna()].copy()
    ev = ev[ev["course"].notna()]
    ev["c"] = ev["course"].astype(int)
    f = ev["y_finish"]
    ev["n"] = 1.0
    ev["win"] = (f == 1).astype(float)
    ev["top2"] = (f <= 2).astype(float)
    ev["top3"] = (f <= 3).astype(float)
    ev["fpts"] = np.select([f == 1, f == 2, f == 3, f == 4, f == 5, f == 6], [10, 8, 6, 4, 2, 1], 0).astype(float)
    ev["st_flying"] = ev["st_flying"].fillna(False).astype(bool)
    stv = ev["st"].where(~ev["st_flying"] & ev["st"].notna() & (ev["st"] < 1))
    ev["st_n"] = stv.notna().astype(float)
    ev["st_s"] = stv.fillna(0.0)
    ev["st_q"] = (stv ** 2).fillna(0.0)
    ev["st_late"] = (stv > 0.22).astype(float)
    ev["fly"] = ev["st_flying"].astype(float)
    ev["maefuke"] = (ev["c"] < ev["boat"]).astype(float)
    ev["pushed"] = (ev["c"] > ev["boat"]).astype(float)
    k = ev["kimarite"].fillna("")
    w = ev["win"] == 1
    ev["w_nige"] = (w & (k == "逃げ")).astype(float)
    ev["w_sashi"] = (w & (k == "差し")).astype(float)
    ev["w_makuri"] = (w & (k == "まくり")).astype(float)
    ev["w_msashi"] = (w & (k == "まくり差し")).astype(float)
    lost1 = (ev["c"] == 1) & ~w
    ev["l_sashi"] = (lost1 & (k == "差し")).astype(float)
    ev["l_makuri"] = (lost1 & k.isin(["まくり", "まくり差し"])).astype(float)
    ev["c1won"] = (ev["win_course"] == 1).astype(float)  # 2コース時: 逃がし
    ev["ex_s"] = ev["ex_time"].fillna(0.0)
    ev["ex_n"] = ev["ex_time"].notna().astype(float)
    ev["exrel_s"] = ev["exrel"].fillna(0.0)
    ev["exrel_n"] = ev["exrel"].notna().astype(float)

    base_cols = ["n", "win", "top2", "top3", "fpts", "st_n", "st_s", "st_q", "st_late", "fly", "maefuke", "pushed"]
    crs_cols = ["n", "win", "top2", "top3", "st_n", "st_s", "st_q", "w_nige", "w_sashi", "w_makuri", "w_msashi",
                "l_sashi", "l_makuri", "c1won"]

    E = ents[key + ["boat", "racer", "motor_no"]].copy()
    E["c"] = E["boat"]  # 展示なし: 枠なり仮定のコース

    # racer 全コース 365D / 120D
    r365 = rolling_sum(ev, E, ["racer"], base_cols, "365D", "r_")
    r120 = rolling_sum(ev, E, ["racer"], ["n", "top3", "fpts", "st_n", "st_s"], "120D", "r120_")
    # racer × コース(=枠) 365D
    rc = rolling_sum(ev, E, ["racer", "c"], crs_cols, "540D", "rc_")
    # racer × 場
    rv = rolling_sum(ev, E.assign(), ["racer", "venue"], ["n", "top3", "fpts", "ex_s", "ex_n"], "540D", "rv_")
    # motor (場×モーター) 120D: 選手の基礎点からの残差
    E2 = E.merge(r365[["racer", "date", "r_n", "r_fpts"]], on=["racer", "date"], how="left")
    ev2 = ev.merge(r365[["racer", "date", "r_n", "r_fpts"]], on=["racer", "date"], how="left")
    ev2["exp_f"] = np.where(ev2["r_n"] >= 10, ev2["r_fpts"] / ev2["r_n"].clip(lower=1), 4.5)
    ev2["m_res"] = ev2["fpts"] - ev2["exp_f"]
    ev2["m_n"] = 1.0
    mot = rolling_sum(ev2[["venue", "motor_no", "date", "m_res", "m_n"]].rename(columns={"m_res": "res", "m_n": "n"}), E, ["venue", "motor_no"], ["n", "res"], "120D", "m_")
    # motor の展示タイム(レース平均差) 120D = 直線・行き足の代理 / 選手の通常の展示タイム差 365D
    mx = rolling_sum(ev, E, ["venue", "motor_no"], ["exrel_s", "exrel_n"], "120D", "mx_")
    rx = rolling_sum(ev, E, ["racer"], ["exrel_s", "exrel_n"], "365D", "rx_")
    # 場×コース 365D (場の傾向)
    venue_q = E[["venue", "date"]].drop_duplicates()
    vparts = []
    for c in range(1, 7):
        evc = ev[ev.c == c].assign(**{f"vw{c}": ev["win"], f"vt{c}": ev["top3"], f"vn{c}": 1.0})
        vparts.append(rolling_sum(evc, venue_q, ["venue"], [f"vw{c}", f"vt{c}", f"vn{c}"], "365D", "v_"))
    vk = ev[ev.win == 1].assign(vk_nige=ev["w_nige"], vk_sashi=ev["w_sashi"], vk_makuri=ev["w_makuri"],
                                vk_msashi=ev["w_msashi"], vk_n=1.0)
    vparts.append(rolling_sum(vk, venue_q, ["venue"], ["vk_nige", "vk_sashi", "vk_makuri", "vk_msashi", "vk_n"], "365D", "v_"))

    F = ents[key + ["boat", "racer", "grade", "nat_win", "nat_2", "loc_win", "loc_2", "age", "weight", "motor_no",
                    "motor_2", "boat_2", "kokusetsu", "hayami", "ex_time", "y_finish", "y_course", "y_st", "y_dq",
                    "kimarite", "win_course"]].copy()
    F["c"] = F["boat"]
    F = F.merge(r365, on=["racer", "date"], how="left").merge(r120, on=["racer", "date"], how="left")
    F = F.merge(rc, on=["racer", "c", "date"], how="left").merge(rv, on=["racer", "venue", "date"], how="left")
    F = F.merge(mot, on=["venue", "motor_no", "date"], how="left")
    F = F.merge(mx, on=["venue", "motor_no", "date"], how="left").merge(rx, on=["racer", "date"], how="left")
    for vp in vparts:
        F = F.merge(vp, on=["venue", "date"], how="left")

    # ---- 派生: pre_* 特徴量
    P = pd.DataFrame(index=F.index)
    sd = lambda a, b, m=1: np.where(F[b] >= m, F[a] / F[b].clip(lower=1e-9), np.nan)
    P["pre_grade"] = F["grade"].map(GRADE)
    for c in ["nat_win", "nat_2", "loc_win", "loc_2", "age", "weight", "motor_2", "boat_2"]:
        P["pre_" + c] = F[c]
    ks = F["kokusetsu"].apply(parse_kokusetsu)
    P["pre_k_n"] = [x[0] for x in ks]; P["pre_k_avg"] = [x[1] for x in ks]
    P["pre_k_win"] = [x[2] for x in ks]; P["pre_k_bad"] = [x[3] for x in ks]
    P["pre_hayami"] = F["hayami"].fillna("").str.len().gt(0).astype(float)
    P["pre_r_n"] = F["r_n"]
    for c in ["win", "top2", "top3", "fpts", "st_late", "fly", "maefuke", "pushed"]:
        P[f"pre_r_{c}"] = sd(f"r_{c}", "r_n", 3)
    P["pre_r_st"] = sd("r_st_s", "r_st_n", 3)
    P["pre_r_ststd"] = np.sqrt(np.clip(sd("r_st_q", "r_st_n", 5) - P["pre_r_st"] ** 2, 0, None))
    P["pre_r_fly_cnt"] = F["r_fly"]
    P["pre_r120_n"] = F["r120_n"]
    P["pre_r120_top3"] = sd("r120_top3", "r120_n", 3)
    P["pre_r120_fpts"] = sd("r120_fpts", "r120_n", 3)
    P["pre_r120_st"] = sd("r120_st_s", "r120_st_n", 3)
    P["pre_rc_n"] = F["rc_n"]
    for c in ["win", "top2", "top3", "w_nige", "w_sashi", "w_makuri", "w_msashi", "l_sashi", "l_makuri", "c1won"]:
        P[f"pre_rc_{c}"] = sd(f"rc_{c}", "rc_n", 2)
    P["pre_rc_st"] = sd("rc_st_s", "rc_st_n", 2)
    P["pre_rc_ststd"] = np.sqrt(np.clip(sd("rc_st_q", "rc_st_n", 3) - P["pre_rc_st"] ** 2, 0, None))
    P["pre_rv_n"] = F["rv_n"]; P["pre_rv_top3"] = sd("rv_top3", "rv_n", 3); P["pre_rv_fpts"] = sd("rv_fpts", "rv_n", 3)
    P["pre_m_n"] = F["m_n"]; P["pre_m_res"] = sd("m_res", "m_n", 3)
    P["pre_m_exrel"] = sd("mx_exrel_s", "mx_exrel_n", 3)
    P["pre_r_exrel"] = sd("rx_exrel_s", "rx_exrel_n", 5)
    vw = np.stack([np.where(F[f"v_vn{c}"] > 0, F[f"v_vw{c}"] / F[f"v_vn{c}"].clip(lower=1), np.nan) for c in range(1, 7)], 1)
    vt = np.stack([np.where(F[f"v_vn{c}"] > 0, F[f"v_vt{c}"] / F[f"v_vn{c}"].clip(lower=1), np.nan) for c in range(1, 7)], 1)
    bi = F["boat"].values - 1
    P["pre_v_cwin"] = vw[np.arange(len(F)), bi]
    P["pre_v_ctop3"] = vt[np.arange(len(F)), bi]
    P["pre_v_inwin"] = vw[:, 0]
    for kk in ["nige", "sashi", "makuri", "msashi"]:
        P[f"pre_v_k_{kk}"] = np.where(F["v_vk_n"] > 0, F[f"v_vk_{kk}"] / F["v_vk_n"].clip(lower=1), np.nan)

    out_df = pd.concat([F[key + ["boat", "racer", "y_finish", "y_course", "y_st", "y_dq", "kimarite", "win_course",
                                 "ex_time"]], P], axis=1)

    # ---- 同日同場の先行レース（当日前走）
    prev = ents[key + ["racer", "y_finish", "st", "st_flying", "ex_time"]].rename(
        columns={"rno": "prno", "y_finish": "pf", "st": "pst", "ex_time": "pex"})
    m = out_df[key + ["racer"]].reset_index().merge(prev, on=["date", "venue", "racer"])
    m = m[m.prno < m.rno].sort_values("prno").groupby("index").last()
    out_df["pre_today_prev_fin"] = m["pf"].reindex(out_df.index)
    out_df["pre_today_prev_st"] = m["pst"].where(~m["st_flying"].astype(bool)).reindex(out_df.index)
    out_df["ex_today_prev_ex"] = m["pex"].reindex(out_df.index)

    # ---- レース内の相対・隣接（展示なし）
    out_df = out_df.sort_values(key + ["boat"]).reset_index(drop=True)
    g = out_df.groupby(key)
    for c in ["pre_nat_win", "pre_r_fpts", "pre_rc_st", "pre_r_st", "pre_rc_win", "pre_rc_top3", "pre_m_res", "pre_motor_2",
              "pre_m_exrel"]:
        mean = g[c].transform("mean")
        out_df[c + "_rel"] = out_df[c] - mean
        out_df[c + "_rank"] = g[c].rank(ascending=c in ("pre_rc_st", "pre_r_st"), method="average")
        out_df[c + "_din"] = (out_df[c] - g[c].shift(1)).where(out_df.boat > 1, 0.0)   # 内側隣との差(1号艇は0)
        out_df[c + "_dout"] = (out_df[c] - g[c].shift(-1)).where(out_df.boat < 6, 0.0)  # 外側隣との差(6号艇は0)
    b1 = out_df[out_df.boat == 1].set_index(key)
    for c in ["pre_rc_win", "pre_rc_l_sashi", "pre_rc_l_makuri", "pre_rc_st", "pre_nat_win", "pre_grade"]:
        out_df["pre_b1_" + c[4:]] = out_df.set_index(key).index.map(b1[c]).values
    out_df["pre_race_a1"] = g["pre_grade"].transform(lambda s: (s == 4).sum())
    out_df["pre_race_natwin_std"] = g["pre_nat_win"].transform("std")
    out_df["pre_race_maefuke"] = g["pre_r_maefuke"].transform("max")
    out_df["pre_max_other_natwin"] = (g["pre_nat_win"].transform("max"))

    # ---- 展示(ex_*): 展示タイム(成績ファイル記載の展示タイム=締切前公開)
    out_df["ex_time"] = out_df["ex_time"].where(out_df["ex_time"].between(6.0, 8.0))
    g = out_df.groupby(key)
    out_df["ex_rank"] = g["ex_time"].rank(method="average")
    out_df["ex_rel"] = out_df["ex_time"] - g["ex_time"].transform("mean")
    out_df["ex_din"] = (out_df["ex_time"] - g["ex_time"].shift(1)).where(out_df.boat > 1, 0.0)
    out_df["ex_dout"] = (out_df["ex_time"] - g["ex_time"].shift(-1)).where(out_df.boat < 6, 0.0)
    out_df["ex_spread"] = g["ex_time"].transform("max") - g["ex_time"].transform("min")
    out_df["ex_std"] = g["ex_time"].transform("std")
    rv_ex = F.set_index(key + ["boat"])
    rv_avg = np.where(F["rv_ex_n"] >= 3, F["rv_ex_s"] / F["rv_ex_n"].clip(lower=1), np.nan)
    rvx = pd.Series(rv_avg, index=pd.MultiIndex.from_frame(F[key + ["boat"]]))
    out_df["ex_self_diff"] = out_df["ex_time"].values - rvx.reindex(pd.MultiIndex.from_frame(out_df[key + ["boat"]])).values
    out_df["ex_form"] = out_df["ex_rel"] - out_df["pre_r_exrel"]          # 今日の展示 − 選手の通常
    out_df["ex_motor_form"] = out_df["ex_rel"] - out_df["pre_m_exrel"]    # 今日の展示 − モーターの通常
    out_df["ex_self_diff_rel"] = out_df["ex_self_diff"] - out_df.groupby(key)["ex_self_diff"].transform("mean")

    # ---- 気象(ex_*): 成績記載値(レース時点) ※直前情報に近い代理
    rw = races[key + ["wind", "wave", "wind_dir", "weather", "distance", "meet_day", "race_title", "cutoff"]]
    out_df = out_df.merge(rw, on=key, how="left")
    ang = out_df["wind_dir"].map(WIND_DIRS)
    out_df["ex_wind"] = out_df["wind"]; out_df["ex_wave"] = out_df["wave"]
    out_df["ex_wind_sin"] = np.sin(np.deg2rad(ang)) * out_df["wind"]
    out_df["ex_wind_cos"] = np.cos(np.deg2rad(ang)) * out_df["wind"]
    out_df["pre_meet_day"] = out_df["meet_day"]
    t = out_df["race_title"].fillna("")
    out_df["pre_rt_final"] = t.str.contains("優勝").astype(float)
    out_df["pre_rt_semi"] = t.str.contains("準優").astype(float)
    out_df["pre_rt_special"] = t.str.contains("特選|選抜|ドリーム|特賞|Ｄｒｅａｍ").astype(float)
    out_df["pre_rt_yosen"] = t.str.contains("予選").astype(float)
    out_df["pre_rno"] = out_df["rno"]
    out_df["pre_venue"] = out_df["venue"].astype(int)
    out_df["pre_boat"] = out_df["boat"]

    # ---- ローカル直前情報(展示ST/展示進入/チルト/体重) 2026-10-20〜 (extract_local_exhibition.py の出力)
    if len(sys.argv) > 3:
        L = pd.read_parquet(sys.argv[3])
        out_df = out_df.merge(L.drop(columns=["exl_source"]), on=key + ["boat"], how="left")
        g = out_df.groupby(key)
        out_df["exl_st_rel"] = out_df["exl_st"] - g["exl_st"].transform("mean")
        out_df["exl_st_din"] = (out_df["exl_st"] - g["exl_st"].shift(1)).where(out_df.boat > 1, 0.0)
        out_df["exl_st_dout"] = (out_df["exl_st"] - g["exl_st"].shift(-1)).where(out_df.boat < 6, 0.0)
        out_df["exl_st_rank"] = g["exl_st"].rank()
        out_df["exl_course_diff"] = out_df["exl_course"] - out_df["boat"]
        out_df["exl_wakunari"] = g["exl_course_diff"].transform(lambda s: float((s == 0).all()))
    out_df.to_parquet(out)
    print("rows", len(out_df), "races", out_df.groupby(key).ngroups, "cols", len(out_df.columns))


if __name__ == "__main__":
    main()
