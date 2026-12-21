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
from datetime import date as _date
from pathlib import Path

SCHEMA = "netschool-evidence/1"
ENVIRONMENTS = {"lab", "windows-pc", "staging", "campus", "clean-build", "release", "decision"}
RELEASE_KEYS = {"hub", "student", "teacher"}
PROTOCOL = re.compile(r"^results/[\w./-]*-manual\.md$")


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
    """value <= limit va (expected yo'q yoki observed == expected)."""
    if not (_number(step.get("value")) and _number(step.get("limit"))):
        return False
    if step["value"] > step["limit"]:
        return False
    return "expected" not in step or step.get("observed") == step["expected"]


def _step(raw, lab):
    step = {k: v for k, v in raw.items() if k != "status"}  # Holatni chaqiruvchi emas, qoida beradi.
    for key in ("id", "stat", "unit"):
        if not step.get(key):
            raise ValueError(f"step needs {key}")
    within = _within(step)
    if lab:
        step["details"] = {**step.get("details", {}), "withinLimit": within}
    return {"id": step.pop("id"), "status": "partial" if lab else ("passed" if within else "failed"), **step}


def write(path, *, environment, release, conditions, protocol, steps, clock_sync=None, date=None):
    if environment not in ENVIRONMENTS:
        raise ValueError(f"unknown environment {environment!r}")
    if not isinstance(release, dict) or set(release) != RELEASE_KEYS or not all(release.values()):
        raise ValueError("release needs hub, student and teacher")
    if not PROTOCOL.match(protocol or ""):
        raise ValueError("protocol must be a relative results/*-manual.md path")
    if not steps:
        raise ValueError("no steps")
    path = Path(path).resolve()
    lab = environment == "lab"
    if lab and (path.parent != lab_dir().resolve() or "results" in path.parts):
        raise ValueError(f"lab evidence is written only to {lab_dir()}")
    body = {"schema": SCHEMA, "date": date or _date.today().isoformat(), "environment": environment,
            "release": release, "conditions": conditions, "protocol": protocol,
            **({"clockSync": clock_sync} if clock_sync else {}),
            "steps": [_step(s, lab) for s in steps]}
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "x", encoding="utf-8") as out:  # "x": yozilgan dalil ustidan yozilmaydi.
        json.dump(body, out, indent=2, ensure_ascii=False)
        out.write("\n")
    return path


def mandatory_failures(vitest, scenarios):
    """Yiqilgan (yoki o'tmagan) tekshiruvlar + ro'yxatda bo'lib natijasi yo'q fayllar."""
    results = vitest.get("testResults", [])
    failures = 0
    for line in Path(scenarios).read_text(encoding="utf-8").splitlines():
        wanted = line.strip()
        if not wanted or wanted.startswith("#"):
            continue
        found = [r for r in results if r.get("name", "") == wanted or r.get("name", "").endswith("/" + wanted)]
        if not found:
            failures += 1
            continue
        for suite in found:
            asserts = suite.get("assertionResults", [])
            # Skip/todo ham majburiy ssenariy o'tmaganini bildiradi; tekshiruvsiz fayl ham yiqilish.
            failures += sum(a.get("status") != "passed" for a in asserts) or (0 if asserts else 1)
    return failures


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
    value = mandatory_failures(vitest, args.scenarios)
    path = write(args.out, environment=args.environment, release={k: getattr(args, k) for k in RELEASE_KEYS},
                 conditions=json.loads(args.conditions), protocol=args.protocol,
                 steps=[{"id": "M17", "stat": "count", "value": value, "limit": 0, "unit": "ta"}])
    print(path)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, FileExistsError, OSError) as error:
        print(f"evidence: {error}", file=sys.stderr)
        sys.exit(2)
