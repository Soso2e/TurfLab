"""公式 競走成績(K)・番組表(B) LZH を解凍・解析し、研究用の Parquet を作る。

出力 (OUT_DIR):
  races.parquet   1行=1レース  (date, venue, rno, 距離, 気象, 決まり手, 締切, 払戻 …)
  entries.parquet 1行=1艇      (番組表の事前情報 + 成績の事後情報)
  payouts.parquet 1行=1払戻    (券種, 組番, 金額, 人気)  ※同着・特払いで複数行あり

事前情報(予測入力に使ってよい): 番組表(B)の全項目、成績(K)の展示タイム・気象(*)。
事後情報(教師/精算のみ): 着順, 進入コース, ST, レースタイム, 決まり手, 払戻, 人気。
(*) 気象・風・波は成績ファイル記載値=レース時点。直前情報の気象と近いが厳密には事後値。

usage: python parse_kb.py KB_DIR OUT_DIR
"""
import sys, re, pathlib, subprocess, tempfile, datetime
import pandas as pd

SEVENZ = r"C:\Program Files\7-Zip\7z.exe"
ZEN = str.maketrans("０１２３４５６７８９ＲＨｍ：．", "0123456789RHm:.")


def extract(lzh: pathlib.Path, tmp: pathlib.Path) -> bytes:
    subprocess.run([SEVENZ, "x", "-y", f"-o{tmp}", str(lzh)], check=True, capture_output=True)
    files = list(tmp.iterdir())
    data = b"".join(f.read_bytes() for f in files)
    for f in files:
        f.unlink()
    return data


def num(s, typ=float):
    s = s.strip()
    try:
        return typ(s)
    except ValueError:
        return None


# ---------------------------------------------------------------- B (番組表)
def parse_b(raw: bytes, date: str):
    rows, races = [], []
    venue = None
    rno = None
    meet_day = meet_title = None
    for line in raw.split(b"\n"):
        line = line.rstrip(b"\r")
        m = re.match(rb"^(\d\d)BBGN", line)
        if m:
            venue = m.group(1).decode(); meet_day = None; meet_title = None
            continue
        t = line.decode("cp932", "replace")
        tz = t.translate(ZEN)
        if venue and rno is None or (venue and meet_day is None):
            mm = re.match(r"^ボートレース.*?日\s+(.*?)\s+第\s*(\d+)日", tz.replace("\u3000", " "))
            if mm:
                meet_title = mm.group(1).strip(); meet_day = int(mm.group(2))
                continue
        m = re.match(r"^\s*(\d{1,2})R\s+(.*?)\s+H(\d+)m\s+電話投票締切予定(\d\d:\d\d)", tz)
        if m and venue:
            rno = int(m.group(1))
            races.append(dict(date=date, venue=venue, rno=rno, race_title=m.group(2).replace("\u3000", "").strip(),
                              distance=int(m.group(3)), cutoff=m.group(4),
                              meet_day=meet_day, meet_title=meet_title))
            continue
        if rno and len(line) >= 64 and line[:1] in b"123456" and line[1:2] == b" " and line[2:6].isdigit():
            b = line
            g = lambda a, z: b[a:z].decode("cp932", "replace")
            rows.append(dict(
                date=date, venue=venue, rno=rno, boat=int(g(0, 1)), racer=int(g(2, 6)),
                name=g(6, 14).replace("\u3000", "").strip(), age=num(g(14, 16), int), branch=g(16, 20).strip(),
                weight=num(g(20, 22), int), grade=g(22, 24).strip(),
                nat_win=num(g(24, 29)), nat_2=num(g(29, 35)), loc_win=num(g(35, 40)), loc_2=num(g(40, 46)),
                motor_no=num(g(46, 49), int), motor_2=num(g(49, 55)), boat_no=num(g(55, 58), int),
                boat_2=num(g(58, 64)), kokusetsu=g(64, 77).rstrip(), hayami=g(77, 80).strip(),
            ))
    return races, rows


# ---------------------------------------------------------------- K (競走成績)
BET = {"単勝": "win", "複勝": "place", "２連単": "exacta", "２連複": "quinella", "拡連複": "wide",
       "３連単": "trifecta", "３連複": "trio"}
ROW = re.compile(r"^\s*(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(\S*)\s*$")


def parse_k(raw: bytes, date: str):
    races, ents, pays = [], [], []
    venue = None
    cur = None
    bet = None
    for line in raw.split(b"\n"):
        line = line.rstrip(b"\r")
        m = re.match(rb"^(\d\d)KBGN", line)
        if m:
            venue = m.group(1).decode(); cur = None
            continue
        t = line.decode("cp932", "replace")
        m = re.match(r"^\s{2,3}(\d{1,2})R\s+(.*?)\s+H(\d+)m\s+(\S+)\s+風\s+(\S+)\s+(\d+)m\s+波\s+(\d+)cm", t)
        if m and venue:
            cur = dict(date=date, venue=venue, rno=int(m.group(1)), k_title=m.group(2).replace("\u3000", "").strip(),
                       weather=m.group(4).replace("\u3000", ""), wind_dir=m.group(5).replace("\u3000", ""),
                       wind=int(m.group(6)), wave=int(m.group(7)), kimarite=None)
            races.append(cur); bet = None
            continue
        if cur is None:
            continue
        if "ﾚｰｽﾀｲﾑ" in t:
            k = t.split("ﾚｰｽﾀｲﾑ", 1)[1].replace("\u3000", "").strip()
            cur["kimarite"] = k or None
            continue
        b = line
        if len(b) >= 30 and b[:2] == b"  " and b[6:7] in b"123456" and b[8:12].isdigit() and b[5:6] == b" ":
            fin = b[2:4].decode("cp932", "replace").strip()
            rest = b[29:].decode("cp932", "replace")
            tok = rest.split()
            # motor boat extime course st racetime
            d = dict(date=date, venue=venue, rno=cur["rno"], boat=int(b[6:7]), racer=int(b[8:12]), finish_raw=fin,
                     motor_no_k=num(tok[0], int) if len(tok) > 0 else None,
                     ex_time=num(tok[2]) if len(tok) > 2 else None,
                     course=num(tok[3], int) if len(tok) > 3 else None,
                     st_raw=tok[4] if len(tok) > 4 else None,
                     race_time=tok[5] if len(tok) > 5 else None)
            d["finish"] = int(fin) if fin.isdigit() else None
            st = d["st_raw"] or ""
            d["st_flying"] = st.startswith("F")
            d["st_late"] = st.startswith("L")
            d["st"] = num(st.lstrip("FL"))
            if d["st_flying"] and d["st"] is not None:
                d["st"] = -d["st"]
            ents.append(d)
            continue
        s = t.strip()
        if not s:
            continue
        head = s.split()[0]
        if head in BET:
            bet = BET[head]; s = s[len(head):].strip()
        elif not re.match(r"^\d", s) and head not in ("特払い", "返還", "不成立"):
            if bet and ("特払" in s or "不成立" in s or "返還" in s):
                pays.append(dict(date=date, venue=venue, rno=cur["rno"], bet=bet, combo="SPECIAL", amount=None, pop=None, note=s))
            continue
        if bet is None:
            continue
        if bet in ("win", "place"):
            for c, a in re.findall(r"(\d)\s+(\d+)", s):
                pays.append(dict(date=date, venue=venue, rno=cur["rno"], bet=bet, combo=c, amount=int(a), pop=None, note=None))
        else:
            m = re.match(r"^([\d-]+)\s+(\d+)(?:\s+人気\s+(\d+))?", s)
            if m:
                pays.append(dict(date=date, venue=venue, rno=cur["rno"], bet=bet, combo=m.group(1), amount=int(m.group(2)),
                                 pop=num(m.group(3), int) if m.group(3) else None, note=None))
            elif "特払" in s or "不成立" in s or "返還" in s:
                pays.append(dict(date=date, venue=venue, rno=cur["rno"], bet=bet, combo="SPECIAL", amount=None, pop=None, note=s))
    return races, ents, pays


def main():
    kb, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    allb_r, allb_e, allk_r, allk_e, allk_p = [], [], [], [], []
    with tempfile.TemporaryDirectory() as td:
        tmp = pathlib.Path(td)
        for f in sorted((kb / "B").glob("b*.lzh")):
            ds = f.stem[1:]
            date = f"20{ds[:2]}-{ds[2:4]}-{ds[4:6]}"
            r, e = parse_b(extract(f, tmp), date); allb_r += r; allb_e += e
        for f in sorted((kb / "K").glob("k*.lzh")):
            ds = f.stem[1:]
            date = f"20{ds[:2]}-{ds[2:4]}-{ds[4:6]}"
            r, e, p = parse_k(extract(f, tmp), date); allk_r += r; allk_e += e; allk_p += p
    br, be = pd.DataFrame(allb_r), pd.DataFrame(allb_e)
    kr, ke, kp = pd.DataFrame(allk_r), pd.DataFrame(allk_e), pd.DataFrame(allk_p)
    key = ["date", "venue", "rno"]
    races = br.merge(kr, on=key, how="outer")
    ents = be.merge(ke, on=key + ["boat"], how="outer", suffixes=("", "_k"))
    races.to_parquet(out / "races.parquet"); ents.to_parquet(out / "entries.parquet"); kp.to_parquet(out / "payouts.parquet")
    print("races", len(races), "B-only", races["kimarite"].isna().sum(), "entries", len(ents), "payouts", len(kp))


if __name__ == "__main__":
    main()
