"""公式 競走成績(K)・番組表(B) 日別LZHを低頻度で取得する（既存ファイルはスキップ）。
usage: python download_kb.py OUT_DIR FROM(YYYY-MM-DD) TO(YYYY-MM-DD)   (FROM>TO なら逆順)"""
import sys, time, datetime, urllib.request, pathlib
out, frm, to = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
d = datetime.date.fromisoformat(frm); end = datetime.date.fromisoformat(to)
step = datetime.timedelta(days=1)
if d > end:  # 逆順（FROM > TO）
    step = -step
UA = "Mozilla/5.0 (research client)"
while (d <= end) if step.days > 0 else (d >= end):
    for kind in ("K", "B"):
        name = f"{kind.lower()}{d:%y%m%d}.lzh"
        dst = out / kind / name
        if dst.exists():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        url = f"https://www1.mbrace.or.jp/od2/{kind}/{d:%Y%m}/{name}"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            if data[2:5] == b"-lh":
                dst.write_bytes(data)
            else:
                print("not-lzh", url, flush=True)
        except Exception as e:
            print("err", url, e, flush=True)
        time.sleep(1.2)
    d += step
print("done", flush=True)
