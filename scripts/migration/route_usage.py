#!/usr/bin/env python3
"""H04: hub jurnalidan eski API yo'llari hali ishlatilayotganini aniqlaydi (o'chirishdan oldingi dalil).

Qoida: o'qilmagan yoki tushunilmagan kirish hech qachon «0 chaqiruv» bo'lib chiqmaydi: kod 2 va hech narsa yozilmaydi.

Qator shartnomasi (faqat Go hub; NestJS so'rov jurnali yozmaydi). Hozircha hech bir hub bu qatorni CHIQARMAYDI:
Go tomoni har 5 daqiqada har (yo'l, fallback, mijoz) uchun bitta qator yozishi va to'xtashda qoldig'ini chiqarishi kerak:

    route_usage at=2026-12-22T10:05:00Z method=GET pattern="/api/v1/me" fallback=false client="node" count=3

    log.Printf("route_usage at=%s method=%s pattern=%q fallback=%t client=%q count=%d", now.UTC().Format(time.RFC3339), ...)

`at` yozish payti (UTC), `client` User-Agent ning birinchi tokeni (≤ 32 belgi, sarlavha yo'q bo'lsa bo'sh). Qatorning
oldidagi qo'shimchalar (Go log sanasi, `hub-1 | `) e'tiborsiz.

    route_usage.py <log>... --from <ISO, mintaqa bilan> --to <ISO> --environment lab|campus
        --protocol results/...-manual.md --hub V --student V --teacher V [--conditions JSON] --out FILE

`--from/--to` oynasi yozuvlar bilan uzilishsiz qoplanishi shart (campus da kamida 6 soat). Berilgan fayllardagi HAMMA
qator sanaladi, shuning uchun faqat tekshirilayotgan davr jurnalini bering.
Kod: 0 fallbackHits = 0; 1 eski yo'l ishlatilgan (dalil yoziladi); 2 kirish yaroqsiz (hech narsa yozilmaydi).
"""
import argparse
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evidence  # noqa: E402

MAX_GAP = timedelta(minutes=6)  # 5 daqiqalik yozuv va zaxira
MIN_CAMPUS_WINDOW = timedelta(hours=6)  # wave-day.sh dagi kabi: bir necha daqiqalik jurnal «0» demasin
QUOTED = r'"((?:[^"\\]|\\.)*)"'  # Go %q; qiymat ochilmaydi, faqat kalit sifatida solishtiriladi
LINE = re.compile(r"route_usage at=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) method=(\S+) pattern=" + QUOTED
                  + r" fallback=(true|false) client=" + QUOTED + r" count=([1-9]\d*)$")


def instant(text):
    value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise ValueError(f"{text!r} needs a time zone")
    return value


def parse_log(path):
    """[(at, "METHOD /pattern", fallback, client, count)]."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except UnicodeDecodeError as error:
        raise ValueError(f"{path}: {error}") from None
    if "\0" in text or not text.endswith("\n"):
        raise ValueError(f"{path}: empty, binary, UTF-16 or cut-off log")
    rows = []
    for number, line in enumerate(text.split("\n"), 1):
        if "route_usage" not in line:
            continue
        match = LINE.search(line)
        try:
            if line.count("route_usage") != 1:  # ikki yozuv bitta qatorda: birinchisi yo'qolgan bo'ladi
                raise ValueError
            at, method, pattern, fallback, client, count = match.groups()
            rows.append((instant(at), f"{method} {pattern}", fallback == "true", client, int(count)))
        except (AttributeError, ValueError):
            raise ValueError(f"{path}:{number}: route_usage line does not match the contract") from None
    if not rows:
        raise ValueError(f"{path}: no route_usage lines; this is not zero use, route usage was not logged here")
    return rows


def check_coverage(times, start, end):
    """shortcut: hamma fayl bitta hubniki deb olinadi (aylangan jurnal bo'laklari); har hub uchun alohida yurgizing."""
    points = [start, *sorted(t for t in times if start <= t <= end + MAX_GAP)]
    for left, right in zip(points, points[1:]):
        if right - left > MAX_GAP:
            raise ValueError(f"no route_usage lines between {left.isoformat()} and {right.isoformat()}")
    if points[-1] < end:
        raise ValueError(f"route_usage lines stop at {points[-1].isoformat()}, before --to")


def summarize(rows):
    routes = {}
    for _, route, fallback, client, count in rows:
        entry = routes.setdefault(route, {"calls": 0, "fallbackCalls": 0, "clients": {}})
        entry["calls"] += count
        entry["fallbackCalls"] += count if fallback else 0
        entry["clients"][client] = entry["clients"].get(client, 0) + count
    product = lambda client: client.split("/")[0]
    return {
        "routes": dict(sorted(routes.items())),
        "electronOnly": sorted(route for route, entry in routes.items()
                               if all(product(c) in ("node", "Electron") for c in entry["clients"])),
        # UA yo'q (node:https, .NET HttpClient) yoki brauzer qobig'i: Electron ekanini bilib bo'lmaydi.
        "unidentifiedCalls": sum(n for entry in routes.values() for c, n in entry["clients"].items()
                                 if product(c) in ("", "Mozilla")),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", nargs="+", help="Go hub jurnali")
    parser.add_argument("--from", dest="start", required=True, help="ISO vaqt, mintaqa bilan")
    parser.add_argument("--to", dest="end", required=True)
    parser.add_argument("--environment", required=True, choices=("lab", "campus"))
    parser.add_argument("--protocol", required=True)
    parser.add_argument("--conditions", default="{}", help="JSON")
    parser.add_argument("--out", required=True)
    for key in sorted(evidence.RELEASE_KEYS):
        parser.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    args = parser.parse_args(argv)
    start, end = instant(args.start), instant(args.end)
    if end <= start or (args.environment == "campus" and end - start < MIN_CAMPUS_WINDOW):
        raise ValueError("--to must be after --from (campus: at least 6 hours)")
    rows = [row for log in args.logs for row in parse_log(log)]
    check_coverage([row[0] for row in rows], start, end)
    usage = summarize(rows)
    hits = sum(entry["fallbackCalls"] for entry in usage["routes"].values())
    path = evidence.write(args.out, environment=args.environment,
                          release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
                          conditions={**json.loads(args.conditions), "window": {"from": args.start, "to": args.end}},
                          protocol=args.protocol, extra={"routeUsage": usage},
                          steps=[{"id": "fallbackHits", "stat": "count", "value": hits, "limit": 0, "unit": "ta"}])
    print(path)
    print(f"fallbackHits: {hits}; faqat Electron (node/Electron UA) chaqirgan yo'llar: {len(usage['electronOnly'])}")
    if usage["unidentifiedCalls"]:
        print(f"DIQQAT: {usage['unidentifiedCalls']} chaqiruvning mijozi UA bo'yicha aniqlanmaydi, "
              "Electron ro'yxati to'liq emas")
    return 1 if hits else 0


def run(argv=None):
    try:
        return main(argv)
    except (ValueError, TypeError, OSError) as error:
        print(f"route_usage: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(run())
