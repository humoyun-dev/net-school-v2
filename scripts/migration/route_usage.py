#!/usr/bin/env python3
"""H04: hub jurnalidan eski API yo'llari hali ishlatilayotganini aniqlaydi (o'chirishdan oldingi dalil).

Qoida: o'qilmagan, tushunilmagan yoki qoplanmagan davr hech qachon «0 chaqiruv» bo'lib chiqmaydi: kod 2 va hech
narsa yozilmaydi.

Qator shartnomasi (faqat Go hub; NestJS so'rov jurnali yozmaydi). Hozircha hech bir hub bu qatorlarni CHIQARMAYDI.
Go tomoni har 5 daqiqada, so'rov bo'lmasa ham, (yo'l, fallback, mijoz) yozuvlarini va ulardan keyin yozuvlar soni
bilan xulosa qatorini chiqarishi kerak:

    route_usage hub=hub-1 since=2026-12-22T03:00:00Z at=2026-12-22T10:05:00Z method=GET pattern="/api/v1/me" fallback=false client="node" count=3
    route_usage hub=hub-1 since=2026-12-22T03:00:00Z at=2026-12-22T10:05:00Z records=1

    log.Printf("route_usage hub=%s since=%s at=%s method=%s pattern=%q fallback=%t client=%q count=%d", ...)
    log.Printf("route_usage hub=%s since=%s at=%s records=%d", ...)  // to'xtashda oxiriga " final=true"

- `hub`: bo'shliqsiz, qayta ishga tushganda o'zgarmaydigan nom (konteyner ID si emas).
- `since`: jarayon sanashni boshlagan payt; `at`: flush payti (ikkalasi UTC, soniya aniqligida). Bir flush'ning hamma
  yozuv qatorlari va xulosasi bitta `at` ni oladi: vaqt flush boshida bir marta olinadi, har qatorga qayta emas.
- Ishga tushganda, so'rov qabul qilishdan oldin, bo'sh xulosa yoziladi (`records=0`, `at` = `since`).
- To'xtashda server so'rovlarni tugatgach qoldiq yozuvlar va `final=true` li xulosa chiqariladi.
- `count`: oldingi flush'dan beri chaqiruvlar (har flush'dan keyin nolga tushadi). Shu oraliqda chaqirilmagan kalit
  yozilmaydi (`count=0` qatori kod 2 beradi).
- `client`: User-Agent ning birinchi tokeni (≤ 32 belgi, sarlavha yo'q bo'lsa bo'sh).
- `pattern`: faqat yo'l, usulsiz (`/` bilan boshlanadi; usul `method=` da). ServeMux'ning `r.Pattern` qiymati usulni
  ham o'z ichiga oladi ("GET /..."), shuning uchun `httpx.Route.Pattern` yoziladi. Mos yo'l topilmagan (fallback)
  so'rovlar chegaralangan naqsh guruhlariga yig'iladi; ID yoki hash li xom yo'l va so'rov satri hech qachon yozilmaydi.
- So'rov kelgan zahoti, NestJS'ga uzatishdan oldin sanaladi: handler qaytgach sanalsa, oyna davomida ochiq turgan
  uzatilgan long-poll yoki WebSocket 0 bo'lib ko'rinadi.
- Sanash tashqi handlerda: Go mux'ga kelgan HAMMA so'rov sanaladi, faqat /api emas. NestJS upstream sozlanmagan
  bo'lsa ham mos kelmagan so'rov `fallback=true`.
Qatorning oldidagi qo'shimchalar (Go log sanasi, `hub-1 | `) e'tiborsiz. `nestproxy:` qatori so'rov NestJS'ga
uzatilganini isbotlaydi va fallbackHits ga qo'shiladi.

DIQQAT: 8444 dagi sessiya shlyuzi NestJS'ning alohida tinglovchisi, Go hubdan o'tmaydi. Shuning uchun
fallbackHits = 0 NestJS `api` xizmatini o'chirish xavfsiz degani EMAS.

    route_usage.py <log>... --from <ISO, mintaqa bilan> --to <ISO> --environment lab|campus
        --protocol results/...-manual.md --hub V --student V --teacher V [--conditions JSON] --out FILE

Har hub alohida tekshiriladi: --from dan oldin (yoki shu paytda) va --to dan keyin (yoki shu paytda) xulosa, orada
6 daqiqadan katta uzilish yo'q; har flush to'liq; qayta ishga tushish faqat `final=true` va yangi jarayonning
boshlang'ich xulosasi bilan; oynada healthz dan boshqa chaqiruv bor (campus da oyna kamida 6 soat). Jurnali umuman
berilmagan hubni skript bilmaydi: routeUsage.hubs ni o'rnatilgan hublar bilan solishtiring. Berilgan fayllardagi
HAMMA qator sanaladi, shuning uchun faqat tekshirilayotgan davr jurnalini bering.
Kod: 0 fallbackHits = 0; 1 eski yo'l ishlatilgan (dalil yoziladi); 2 boshqa hamma holat (hech narsa yozilmaydi).
"""
import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evidence  # noqa: E402

MAX_GAP = timedelta(minutes=6)  # 5 daqiqalik flush va zaxira
MIN_CAMPUS_WINDOW = timedelta(hours=6)  # wave-day.sh dagi kabi: bir necha daqiqalik jurnal «0» demasin
HEALTHZ = "/api/v1/healthz"
STAMP = r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)"
QUOTED = r'"((?:[^"\\]|\\.)*)"'  # Go %q; qiymat ochilmaydi, faqat kalit sifatida solishtiriladi
PATH = r'"(/(?:[^"\\]|\\.)*)"'  # "GET /..." rad etiladi: aks holda HEALTHZ bilan mos kelmay, chetlab o'tardi
LINE = re.compile(r"route_usage hub=(\S+) since=" + STAMP + r" at=" + STAMP
                  + r"(?: method=(\S+) pattern=" + PATH + r" fallback=(true|false) client=" + QUOTED
                  + r" count=([1-9]\d*)| records=(\d+)( final=true)?)$")


def instant(text):
    value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise ValueError(f"{text!r} needs a time zone")
    return value


def parse_log(path):
    """(yozuvlar, xulosalar, nestproxy qatorlari soni).

    Yozuv: (hub, since, at, method, pattern, fallback, client, count). Xulosa: (hub, since, at, records, final)."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except UnicodeDecodeError as error:
        raise ValueError(f"{path}: {error}") from None
    if "\0" in text or not text.endswith("\n"):
        raise ValueError(f"{path}: empty, binary, UTF-16 or cut-off log")
    records, summaries, forwarded = [], [], 0
    for number, line in enumerate(text.split("\n"), 1):
        if "route_usage" not in line:
            forwarded += "nestproxy:" in line
            continue
        match = LINE.search(line)
        try:
            if line.count("route_usage") != 1:  # ikki yozuv bitta qatorda: birinchisi yo'qolgan bo'ladi
                raise ValueError
            hub, since, at, method, pattern, fallback, client, count, total, final = match.groups()
            key = (hub, instant(since), instant(at))
            if total is None:
                records.append((*key, method, pattern, fallback == "true", client, int(count)))
            else:
                summaries.append((*key, int(total), final is not None))
        except (AttributeError, ValueError):
            raise ValueError(f"{path}:{number}: route_usage line does not match the contract") from None
    if not records and not summaries:
        raise ValueError(f"{path}: no route_usage lines; this is not zero use, route usage was not logged here")
    return records, summaries, forwarded


def check_flushes(records, summaries):
    """Har flush to'liq: (hub, since, at) bo'yicha yozuvlar soni xulosadagiga teng (fayl bo'laklari birga)."""
    found = Counter(record[:3] for record in records)
    promised = Counter()
    for *key, total, _ in summaries:
        promised[tuple(key)] += total
    for key in found.keys() | promised.keys():
        if found[key] != promised[key]:
            raise ValueError(f"hub {key[0]}: incomplete flush at {key[2].isoformat()}: {found[key]} records, "
                             f"the summary lines promise {promised[key]}")


def window_flushes(hub, flushes, start, end):
    """Bitta hubning [start, end] ni uzilishsiz qoplagan flush'lari kalitlari; qoplamasa ValueError."""
    flushes = sorted(set(flushes))  # (at, since, final)
    before = [i for i, flush in enumerate(flushes) if flush[0] <= start]
    after = [i for i, flush in enumerate(flushes) if flush[0] >= end]
    if not before or not after:
        raise ValueError(f"hub {hub}: route_usage summaries do not reach from --from to --to")
    chain = flushes[before[-1]:after[0] + 1]
    for (at, since, final), (next_at, next_since, _) in zip(chain, chain[1:]):
        if next_at - at > MAX_GAP:
            raise ValueError(f"hub {hub}: no route_usage summary between {at.isoformat()} and {next_at.isoformat()}")
        # Yangi jarayon: eskisi qoldig'ini yozgan va yangisining birinchi qatori boshlang'ich xulosa bo'lishi shart.
        if next_since != since and not (final and next_at == next_since):
            raise ValueError(f"hub {hub}: restart at {next_since.isoformat()} lost counts "
                             "(needs a final=true flush and then a start summary)")
    return {(hub, since, at) for at, since, _ in chain[1:]}


def summarize(records):
    routes = {}
    for *_, method, pattern, fallback, client, count in records:
        entry = routes.setdefault(f"{method} {pattern}", {"calls": 0, "fallbackCalls": 0, "clients": {}})
        entry["calls"] += count
        entry["fallbackCalls"] += count if fallback else 0
        entry["clients"][client] = entry["clients"].get(client, 0) + count
    product = lambda client: client.split("/")[0]
    # UA yo'q (node:https, .NET HttpClient) yoki brauzer qobig'i: Electron ekanini bilib bo'lmaydi.
    unidentified = sum(n for entry in routes.values() for c, n in entry["clients"].items()
                       if product(c) in ("", "Mozilla"))
    electron = sorted(route for route, entry in routes.items()
                      if all(product(c) in ("node", "Electron") for c in entry["clients"]))
    usage = {"routes": dict(sorted(routes.items())), "unidentifiedCalls": unidentified,
             "electronOnly": None if unidentified else electron}
    if unidentified:
        usage["electronOnlyReason"] = f"unknown: {unidentified} calls carry no identifying User-Agent"
    return usage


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
    records, summaries, forwarded = [], [], 0
    for log in args.logs:
        more_records, more_summaries, more_forwarded = parse_log(log)
        records += more_records
        summaries += more_summaries
        forwarded += more_forwarded
    check_flushes(records, summaries)
    hubs = sorted({summary[0] for summary in summaries})
    for hub in hubs:
        window = window_flushes(hub, [(at, since, final) for name, since, at, _, final in summaries if name == hub],
                                start, end)
        if not any(record[:3] in window and record[4] != HEALTHZ for record in records):
            raise ValueError(f"hub {hub}: no calls except healthz in the window; zero use would mean nothing")
    usage = {"hubs": hubs, "nestproxyLines": forwarded, **summarize(records)}
    hits = forwarded + sum(entry["fallbackCalls"] for entry in usage["routes"].values())
    path = evidence.write(args.out, environment=args.environment,
                          release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
                          conditions={**json.loads(args.conditions), "window": {"from": args.start, "to": args.end}},
                          protocol=args.protocol, extra={"routeUsage": usage},
                          steps=[{"id": "fallbackHits", "stat": "count", "value": hits, "limit": 0, "unit": "ta"}])
    print(path)
    print(f"fallbackHits: {hits} (nestproxy qatorlari: {forwarded}); hublar: {', '.join(hubs)}")
    if usage["electronOnly"] is None:
        print(f"Faqat Electron chaqirgan yo'llar noma'lum: {usage['unidentifiedCalls']} chaqiruvning mijozi UA "
              "bo'yicha aniqlanmaydi")
    else:
        print(f"Faqat Electron (node/Electron UA) chaqirgan yo'llar: {len(usage['electronOnly'])}")
    return 1 if hits else 0


def run(argv=None):
    try:
        return main(argv)
    except Exception as error:  # 1 «eski yo'l ishlatilgan» degani: hech qanday xato 1 bo'lib chiqmasin
        print(f"route_usage: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(run())
