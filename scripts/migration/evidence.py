#!/usr/bin/env python3
"""Migratsiya dalili: yagona JSON formati (`netschool-evidence/1`), percentile va vitest hisoboti.

Dalil faqat raqam, qurilma ID si va hostname saqlaydi. Kadr, o'quvchi ismi yoki kalit yozilmaydi.
`environment: lab` mashq hisoblanadi: holati har doim `partial`, fayl `docs/poc/results/` dan tashqarida.
"""
import argparse
import json
import math
import os
import re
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
          extra=None):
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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("from-vitest", help="M17: majburiy ssenariylardan o'tmaganlar soni")
    cmd.add_argument("vitest_json")
    cmd.add_argument("--scenarios", required=True)
    cmd.add_argument("--out", required=True)
    cmd.add_argument("--environment", required=True)
    cmd.add_argument("--protocol", required=True)
    cmd.add_argument("--conditions", default="{}", help="JSON")
    for key in sorted(RELEASE_KEYS):
        cmd.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    args = parser.parse_args(argv)
    vitest = json.loads(Path(args.vitest_json).read_text(encoding="utf-8"))
    value, listed, found = mandatory_failures(vitest, args.scenarios)
    path = write(args.out, environment=args.environment, release={k: getattr(args, k) for k in RELEASE_KEYS},
                 conditions=json.loads(args.conditions), protocol=args.protocol,
                 steps=[{"id": "M17", "stat": "count", "value": value, "limit": 0, "unit": "ta",
                        "expected": listed, "observed": found}])
    print(path)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, FileExistsError, OSError, json.JSONDecodeError) as error:
        print(f"evidence: {error}", file=sys.stderr)
        sys.exit(2)
