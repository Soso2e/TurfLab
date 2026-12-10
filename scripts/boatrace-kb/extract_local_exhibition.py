"""ローカル保存の直前情報(展示進入・展示ST・チルト・体重)を1表にする。
  - boatrace-research/backfill/*.json (事後一括収集。締切前公開値の再取得)
  - boatrace/YYYY-MM-DD/archive-*.json の officialObservations(kind=beforeinfo, phase=pre-cutoff)
usage: python extract_local_exhibition.py TURFLAB_DATA_DIR OUT.parquet
"""
import sys, json, glob, os, pathlib
import pandas as pd


def stval(st):
    if not isinstance(st, str) or not st.strip():
        return None
    s = st.strip()
    fl = s.startswith("F")
    try:
        v = float(s.replace("F", "").replace("L", ""))
    except ValueError:
        return None
    return -v if fl else v


def rows_from(bi, date, venue, rno, source):
    ents = {e["boat"]: e for e in (bi.get("entries") or [])}
    out = []
    for b in range(1, 7):
        e = ents.get(b, {})
        out.append(dict(date=date, venue=venue, rno=int(rno), boat=b, exl_course=e.get("course"), exl_st=stval(e.get("st")),
                        exl_fly=bool(e.get("flying")), exl_tilt=(bi.get("tilts") or {}).get(str(b)),
                        exl_weight=(bi.get("weights") or {}).get(str(b)), exl_source=source))
    return out


def main():
    root = pathlib.Path(sys.argv[1])
    rows = []
    seen = set()
    for fp in sorted((root / "boatrace-research" / "backfill").glob("*.json")):
        d = json.load(open(fp, encoding="utf-8"))
        for r in d["races"]:
            bi = r.get("beforeinfo")
            if not bi or not bi.get("entries"):
                continue
            k = (r["date"], r["venue"], int(r["number"]))
            seen.add(k)
            rows += rows_from(bi, *k, "backfill")
    for day in sorted((root / "boatrace").iterdir()):
        files = sorted(glob.glob(str(day / "archive-*.json")), key=os.path.getmtime)
        best = {}
        for fp in files:
            try:
                d = json.load(open(fp, encoding="utf-8"))
            except Exception:
                continue
            for o in d.get("officialObservations", []):
                if o.get("kind") != "beforeinfo" or o.get("phase") != "pre-cutoff" or not o.get("entries"):
                    continue
                rid = o["raceId"]  # YYYY-MM-DD-VV-R
                fa = (o.get("evidence") or {}).get("fetchedAt", "")
                if rid not in best or fa > best[rid][0]:
                    best[rid] = (fa, o)
        for rid, (fa, o) in best.items():
            p = rid.split("-")
            k = ("-".join(p[:3]), p[3], int(p[4]))
            if k in seen:
                continue
            seen.add(k)
            rows += rows_from(o, *k, "archive-precutoff")
    df = pd.DataFrame(rows)
    df["date"] = pd.to_datetime(df["date"])
    df.to_parquet(sys.argv[2])
    print(df.groupby("exl_source").size(), df.date.min(), df.date.max(), df.groupby(["date", "venue", "rno"]).ngroups)


if __name__ == "__main__":
    main()
