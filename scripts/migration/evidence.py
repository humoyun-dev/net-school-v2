#!/usr/bin/env python3
"""Migratsiya dalili: yagona JSON formati (`netschool-evidence/1`), percentile, vitest va NetProbe hisobotlari.

Dalil faqat raqam, qurilma ID si va hostname saqlaydi. Kadr, o'quvchi ismi yoki kalit yozilmaydi.
`environment: lab` mashq hisoblanadi: holati har doim `partial`, fayl `docs/poc/results/` dan tashqarida.
"""
import argparse
import json
import math
import os
import re
import socket
import sys
from datetime import date as _date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = "netschool-evidence/1"
ENVIRONMENTS = {"lab", "windows-pc", "staging", "campus", "clean-build", "release", "decision"}
RELEASE_KEYS = {"hub", "student", "teacher"}
PROTOCOL = re.compile(r"^results/[\w./-]*-manual\.md$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
RELEASE_VALUE = re.compile(r"^\w[\w.+-]{0,63}$")
PHYSICAL = {"windows-pc", "campus", "staging"}  # Qurilma ID si yoki hostname majburiy.
REQUIRES_EXPECTED = {"K10", "K11", "K12", "M17"}  # Xabar sanog'i: expected > 0 va observed == expected.
NEEDS_CLOCK = {"K02", "K03", "K05", "K06"}
# Mac, Wine yoki lab mashqini bildiruvchi belgilar: haqiqiy muhit deb ko'rsatilgan dalilda bo'lmaydi.
LAB_MARKER = re.compile(r"(^|[^a-z0-9])(macos|macbook|mac|darwin|wine|nswine|nsdotnet|nsmig|rehearsal|mashq)([^a-z0-9]|$)"
                        r"|^lab$|migration-lab", re.IGNORECASE)


def percentile(values, q):
    """Tartiblangan N qiymatning ceil(q*N)-o'rindagi qiymati (native/media/README.md dagi p95)."""
    ordered = sorted(values)
    if not ordered:
        raise ValueError("percentile of an empty list")
    return ordered[max(math.ceil(q * len(ordered)), 1) - 1]


def lab_dir():
    return Path(os.environ.get("NETSCHOOL_LAB_EVIDENCE") or Path.home() / ".netschool/migration-lab/evidence")


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _within(step):
    """0 <= value <= limit va sanoq bo'lsa observed == expected (ikkalasi son; xabar sanog'ida expected > 0)."""
    if not (_number(step.get("value")) and _number(step.get("limit"))):
        return False
    if not 0 <= step["value"] <= step["limit"]:
        return False
    if step["id"] in REQUIRES_EXPECTED or "expected" in step or "observed" in step:
        expected, observed = step.get("expected"), step.get("observed")
        if not (_number(expected) and _number(observed) and observed == expected):
            return False
        if step["id"] in REQUIRES_EXPECTED and expected <= 0:
            return False
    return True


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item)


def _names(value):
    return isinstance(value, list) and bool(value) and all(isinstance(v, str) and v.strip() for v in value)


def _check_date(value):
    if not (isinstance(value, str) and DATE.match(value)):
        raise ValueError(f"date must be YYYY-MM-DD, got {value!r}")
    try:
        parsed = _date.fromisoformat(value)
    except ValueError:
        raise ValueError(f"date {value!r} is not a calendar date") from None
    # UTC+14 gacha mahalliy sana UTC dan bir kun oldinda bo'lishi mumkin.
    if parsed > datetime.now(timezone.utc).date() + timedelta(days=1):
        raise ValueError(f"date {value!r} is in the future")


def _check_clock(clock):
    if not (isinstance(clock, dict) and _number(clock.get("maxOffsetMs")) and clock["maxOffsetMs"] >= 0
            and _names(clock.get("hosts"))):
        raise ValueError("clock_sync needs maxOffsetMs >= 0 and a non-empty hosts list")


def _inside(path, directory):
    """path directory ichida yoki o'zi (samefile: katta-kichik harf farqiga chidamli)."""
    if not directory.exists():
        return False
    return any(p.exists() and os.path.samefile(p, directory) for p in (path, *path.parents))


def _same(left, right):
    return os.path.samefile(left, right) if left.exists() and right.exists() else left == right


def _step(raw, lab, scale_only=False):
    step = {k: v for k, v in raw.items() if k != "status"}  # Holatni chaqiruvchi emas, qoida beradi.
    for key in ("id", "stat", "unit"):
        if not step.get(key):
            raise ValueError(f"step needs {key}")
    details = step.get("details") or {}
    if not isinstance(details, dict) or "withinLimit" in details:
        raise ValueError("step details must be an object without withinLimit (lab marker)")
    within = _within(step)
    if lab:
        step["details"] = {**details, "withinLimit": within}
    elif "details" in step and step["details"] is None:
        del step["details"]
    # scale_only: to'lqin miqyosidagi qadam indeks qatorini yopmaydi (checker `passed` ni qabul qiladi, shuning uchun `partial`).
    status = "partial" if lab else "failed" if not within else "partial" if scale_only else "passed"
    return {"id": step.pop("id"), "status": status, **step}


def write(path, *, environment, release, conditions, protocol, steps, clock_sync=None, date=None, scale_only=False,
          extra=None, dry_run=False):
    """`dry_run`: hamma tekshiruv, fayl yozilmaydi (uzilish kabi qaytarib bo'lmaydigan o'lchovdan oldin)."""
    if environment not in ENVIRONMENTS:
        raise ValueError(f"unknown environment {environment!r}")
    if not (isinstance(release, dict) and set(release) == RELEASE_KEYS
            and all(isinstance(v, str) and RELEASE_VALUE.match(v) and re.search(r"\d", v) for v in release.values())):
        raise ValueError("release needs hub, student and teacher versions (no placeholders)")
    if not isinstance(protocol, str) or not PROTOCOL.match(protocol) or ".." in protocol.split("/"):
        raise ValueError("protocol must be a relative results/*-manual.md path")
    if not isinstance(conditions, dict):
        raise ValueError("conditions must be an object")
    if not steps:
        raise ValueError("no steps")
    date = _date.today().isoformat() if date is None else date
    _check_date(date)
    lab = environment == "lab"
    extra = extra or {}
    if not isinstance(extra, dict) or {"schema", "date", "environment", "release", "conditions", "protocol", "clockSync",
                                       "steps"} & set(extra):
        raise ValueError("extra must be an object without evidence keys")
    if clock_sync is not None or any(s.get("id") in NEEDS_CLOCK for s in steps):
        _check_clock(clock_sync)
    if not lab:
        if environment in PHYSICAL and not (_names(conditions.get("devices")) or _names(conditions.get("hosts"))):
            raise ValueError(f"{environment} evidence needs conditions.devices or conditions.hosts")
        for text in [*_strings(conditions), *_strings((clock_sync or {}).get("hosts")),
                     *_strings([s.get("details") for s in steps])]:
            if LAB_MARKER.search(text):
                raise ValueError(f"{text!r} looks like a lab/mac/wine rehearsal, not {environment}")
    path = Path(path).resolve()
    if lab:
        results = ROOT / "docs/poc/results"
        if _inside(path, results) or not _same(path.parent, lab_dir().resolve()):
            raise ValueError(f"lab evidence is written only to {lab_dir()}")
    body = {"schema": SCHEMA, "date": date, "environment": environment,
            "release": release, "conditions": conditions, "protocol": protocol,
            **({"clockSync": clock_sync} if clock_sync else {}),
            **extra, "steps": [_step(s, lab, scale_only) for s in steps]}
    if dry_run:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "x", encoding="utf-8") as out:  # "x": yozilgan dalil ustidan yozilmaydi.
        json.dump(body, out, indent=2, ensure_ascii=False)
        out.write("\n")
    return path


def mandatory_failures(vitest, scenarios):
    """(yiqilganlar + natijasiz fayllar, ro'yxatdagi fayllar soni, natijasi topilganlar soni)."""
    if not isinstance(vitest, dict) or not isinstance(vitest.get("testResults"), list):
        raise ValueError("vitest JSON must be an object with a testResults list")
    results = [r for r in vitest["testResults"] if isinstance(r, dict)]
    failures = listed = found = 0
    for line in Path(scenarios).read_text(encoding="utf-8").splitlines():
        wanted = line.strip()
        if not wanted or wanted.startswith("#"):
            continue
        listed += 1
        suites = [r for r in results if r.get("name", "") == wanted or r.get("name", "").endswith("/" + wanted)]
        if not suites:
            failures += 1
            continue
        found += 1
        for suite in suites:
            asserts = suite.get("assertionResults", [])
            # Skip/todo ham majburiy ssenariy o'tmaganini bildiradi; tekshiruvsiz fayl ham yiqilish.
            failures += sum(a.get("status") != "passed" for a in asserts) or (0 if asserts else 1)
    if not listed:
        raise ValueError(f"no scenarios listed in {scenarios}")
    return failures, listed, found


def _netprobe_run(path):
    """Bitta PC fayli (`tests/migration/NetProbe`). To'liq o'lchanmagan yurish rad etiladi."""
    doc = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    counts = ("sent", "received", "rate", "seconds", "late", "duplicates", "reordered", "sendErrors")
    try:
        if doc["schema"] != "netschool-netprobe/1":
            raise ValueError(f"{path}: netschool-netprobe/1 fayli emas")
        run = {key: doc[key] for key in counts}
        run["p95"] = doc["rttMs"]["p95"]
        run["pc"], run["room"], run["target"] = doc["pc"].strip(), doc["room"].strip(), doc["target"].strip()
        run["start"], run["end"] = (datetime.fromisoformat(doc[key].replace("Z", "+00:00")).astimezone(timezone.utc)
                                    for key in ("startedAt", "finishedAt"))
    except (KeyError, TypeError, AttributeError) as error:
        raise ValueError(f"{path}: NetProbe fayli to'liq emas: {error!r}") from None
    if not (run["pc"] and run["room"]):
        raise ValueError(f"{path}: pc yoki room bo'sh")
    if not (all(_number(run[key]) and run[key] >= 0 for key in (*counts, "p95")) and 0 < run["received"] <= run["sent"]):
        raise ValueError(f"{path}: server javob bermagan yoki sonlar yaroqsiz")
    if run["sent"] != run["rate"] * run["seconds"]:
        raise ValueError(f"{path}: yurish erta tugagan ({run['sent']} paket, kutilgan {run['rate'] * run['seconds']})")
    return run


FULL_CAMPUS_ROOMS = 100  # G05: faqat shu miqyosdagi dalil indeks qatorini yopishi mumkin.


def _loopback(target):
    # shortcut: faqat yozilgan manzil tekshiriladi (127.x ga yechiladigan DNS nomi o'tadi); NetProbe IP ni yozsa, o'sha solishtirilsin.
    host = target.rpartition(":")[0].rstrip(".").lower()
    if not host or host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return socket.inet_aton(host)[0] in (0, 127)
    except OSError:
        return False  # DNS nomi


# PC soati bilan FROM/TO yozilgan terminal soati orasidagi ruxsat etilgan farq.
CLOCK_SKEW = timedelta(seconds=30)


def _instant(text):
    moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError(f"{text}: vaqt mintaqa bilan berilsin (masalan 2027-01-15T10:00:00Z)")
    return moment


def netprobe_steps(paths, *, expect_pcs, lab, window):
    """K01 (eng yomon PC p95 i, xona p95 idan hech qachon yaxshi emas) va K07 (eng yomon xona yo'qotishi, %).

    (qadamlar, anomaliyalar, PC nomlari, o'lchov sanasi). Yetishmagan, takror, eski yoki chala fayl ValueError."""
    runs = [_netprobe_run(path) for path in paths]
    if len(runs) != expect_pcs:
        raise ValueError(f"{expect_pcs} ta PC kutilgan, {len(runs)} ta fayl: yo'q PC o'lchanmagan")
    pcs = sorted(run["pc"] for run in runs)
    if len({pc.lower() for pc in pcs}) != len(pcs):
        raise ValueError("bitta PC ikki marta berilgan")
    local = sorted(run["pc"] for run in runs if _loopback(run["target"]))
    if local and not lab:
        raise ValueError(f"o'ziga (loopback) o'lchagan PC: {', '.join(local)}; --to echo server manzili bo'lsin")
    if window:
        begin, end = (_instant(text) for text in window)
        outside = sorted(run["pc"] for run in runs if run["start"] < begin - CLOCK_SKEW or run["end"] > end + CLOCK_SKEW)
        if outside:  # video yo'q paytdagi o'lchov chegaraga «sig'ib» qolmasin
            raise ValueError(f"video oynasidan tashqarida o'lchangan PC: {', '.join(outside)}")
    elif not lab:
        raise ValueError("--from va --to majburiy: yurishlar video faol oynada o'tganini ko'rsatadi")
    if not lab and any(run["seconds"] < 600 or run["rate"] < 50 for run in runs):
        raise ValueError("har yurish kamida 600 s va 50 paket/s bo'lishi shart (video davomida 10 daqiqa)")
    rooms = {}
    for run in runs:
        rooms.setdefault(run["room"], []).append(run)
    for room, members in rooms.items():
        if max(run["start"] for run in members) >= min(run["end"] for run in members):
            raise ValueError(f"{room}-xona yurishlari bir vaqtda o'tmagan (eski fayl aralashganmi?)")
    started = min(run["start"] for run in runs)
    if max(run["end"] for run in runs) - started > timedelta(hours=24):
        raise ValueError("fayllar orasida 24 soatdan ko'p: eski fayl aralashgan")

    def loss(group):
        return 100 * sum(run["sent"] - run["received"] for run in group) / sum(run["sent"] for run in group)

    room_loss = {room: loss(members) for room, members in rooms.items()}
    worst_room = max(room_loss, key=room_loss.get)
    worst_pc = max(runs, key=lambda run: run["p95"])
    over = sorted(run["pc"] for run in runs if loss([run]) > 0.1)
    totals = {key: sum(run[key] for run in runs) for key in ("late", "duplicates", "reordered", "sendErrors")}
    details = {"pcs": len(runs), "rooms": len(rooms), "targets": sorted({run["target"] for run in runs}), **totals}
    steps = [{"id": "K01", "stat": "p95", "value": worst_pc["p95"], "limit": 2, "unit": "ms",
              "details": {**details, "worstPc": worst_pc["pc"]}},
             {"id": "K07", "stat": "ratio", "value": room_loss[worst_room], "limit": 0.1, "unit": "%",
              "details": {**details, "worstRoom": worst_room, "roomLossPct": room_loss, "pcsOverLossLimit": over}}]
    anomalies = []
    if over:  # xona o'rtachasi buzuq PC ni yashirmasin
        anomalies.append(f"yo'qotishi 0.1 % dan yuqori PC: {', '.join(over)}")
    if totals["reordered"] or totals["duplicates"]:
        anomalies.append(f"tartibi buzilgan {totals['reordered']} va takror {totals['duplicates']} paket")
    return steps, anomalies, pcs, started.date().isoformat()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--out", required=True)
    common.add_argument("--environment", required=True)
    common.add_argument("--protocol", required=True)
    common.add_argument("--conditions", default="{}", help="JSON")
    for key in sorted(RELEASE_KEYS):
        common.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    cmd = sub.add_parser("from-vitest", parents=[common], help="M17: majburiy ssenariylardan o'tmaganlar soni")
    cmd.add_argument("vitest_json")
    cmd.add_argument("--scenarios", required=True)
    cmd = sub.add_parser("from-netprobe", parents=[common], help="K01/K07: NetProbe fayllari (har PC bittadan); loopback nishon rad etiladi, 100 xonadan kam bo'lsa `partial`")
    cmd.add_argument("files", nargs="+")
    cmd.add_argument("--expect-pcs", type=int, required=True, help="o'lchanishi shart bo'lgan PC soni")
    cmd.add_argument("--from", dest="window_from", help="video faol oynasi boshi (ISO, mintaqa bilan)")
    cmd.add_argument("--to", dest="window_to", help="video faol oynasi oxiri")
    cmd.add_argument("--stage", help="to'lqin yorlig'i (masalan G04): qadamlar `partial` qoladi, mezon qatorini yopmaydi")
    args = parser.parse_args(argv)
    conditions = json.loads(args.conditions)
    anomalies, day, scale_only = [], None, False
    if args.command == "from-vitest":
        vitest = json.loads(Path(args.vitest_json).read_text(encoding="utf-8"))
        value, listed, found = mandatory_failures(vitest, args.scenarios)
        steps = [{"id": "M17", "stat": "count", "value": value, "limit": 0, "unit": "ta",
                  "expected": listed, "observed": found}]
    else:
        if bool(args.window_from) != bool(args.window_to):
            raise ValueError("--from va --to birga beriladi")
        steps, anomalies, pcs, day = netprobe_steps(
            args.files, expect_pcs=args.expect_pcs, lab=args.environment == "lab",
            window=(args.window_from, args.window_to) if args.window_from else None)
        if not isinstance(conditions, dict):
            raise ValueError("conditions must be an object")
        conditions = {**conditions, "devices": pcs}  # qo'lda yozilmaydi: fayllardan
        if args.stage:
            for step in steps:
                step["details"]["stage"] = args.stage
        rooms = steps[0]["details"]["rooms"]
        scale_only = bool(anomalies or args.stage or rooms < FULL_CAMPUS_ROOMS)
        if rooms < FULL_CAMPUS_ROOMS and not args.stage and args.environment != "lab":
            print(f"evidence: DIQQAT: {rooms} ta xona, butun kampus {FULL_CAMPUS_ROOMS} ta: qadamlar `partial`", file=sys.stderr)
    path = write(args.out, environment=args.environment, release={k: getattr(args, k) for k in RELEASE_KEYS},
                 conditions=conditions, protocol=args.protocol, steps=steps, date=day, scale_only=scale_only)
    print(path)
    if args.command == "from-vitest":
        return 0
    for step in steps:
        print(f"{step['id']}: {step['value']:.4g} {step['unit']} (chegara {step['limit']})")
    for anomaly in anomalies:
        print(f"evidence: DIQQAT: {anomaly}; qadamlar passed bo'lmaydi", file=sys.stderr)
    return 1 if anomalies or any(step["value"] > step["limit"] for step in steps) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, FileExistsError, OSError, json.JSONDecodeError) as error:
        print(f"evidence: {error}", file=sys.stderr)
        sys.exit(2)
