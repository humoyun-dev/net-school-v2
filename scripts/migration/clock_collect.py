#!/usr/bin/env python3
"""Soat dalili: har hostda `chronyc tracking` (yoki `ntpq`) ni o'qib, `campus_report.py --clock` uchun JSON yig'adi.

Ikki bosqich. Har hostda (hub, yuk mashinasi, shlyuz, baza, o'qituvchi PC):
  clock_collect.py collect --host hub-1 --out hub-1.json
So'ng barcha fayllar bir joyga yig'ilib:
  clock_collect.py merge hub-1.json yuk-1.json ... --out chrony.json
Raqam hech qachon qo'lda yozilmaydi: buyruq yo'q, xato bergan, sinxronlanmagan yoki tushunarsiz chiqish 2 kodi bilan
tugaydi (fail-closed). `maxOffsetMs` = hostlar orasidagi eng katta |offset|.
"""
import argparse
import json
import re
import shlex
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULTS = {"chrony": "chronyc tracking", "ntpq": "ntpq -c rv"}


def chrony_offset_ms(text):
    if re.search(r"^Leap status\s*:\s*Not synchroni[sz]ed", text, re.MULTILINE | re.IGNORECASE):
        raise ValueError("chrony sinxronlanmagan (Leap status: Not synchronised)")
    last = re.search(r"^Last offset\s*:\s*([-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?) seconds", text, re.MULTILINE)
    system = re.search(r"^System time\s*:\s*(\d+(?:\.\d+)?(?:e[-+]?\d+)?) seconds", text, re.MULTILINE)
    if not (last and system):
        raise ValueError("chronyc tracking chiqishida `Last offset` va `System time` topilmadi")
    return max(abs(float(last.group(1))), float(system.group(1))) * 1000


def ntpq_offset_ms(text):
    match = re.search(r"\boffset=([-+]?\d+(?:\.\d+)?)", text)
    if not match:
        raise ValueError("ntpq chiqishida `offset=` topilmadi")
    return abs(float(match.group(1)))


PARSERS = {"chrony": chrony_offset_ms, "ntpq": ntpq_offset_ms}


def collect(args):
    command = shlex.split(args.command or DEFAULTS[args.format])
    try:
        run = subprocess.run(command, capture_output=True, encoding="utf-8", timeout=15)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f"{command[0]} ishga tushmadi: {error}") from None
    if run.returncode:
        raise ValueError(f"{command[0]} {run.returncode} kodi bilan tugadi: {run.stderr.strip()[:200]}")
    offset = PARSERS[args.format](run.stdout)
    with open(args.out, "x", encoding="utf-8") as out:
        json.dump({"host": args.host, "maxOffsetMs": offset, "source": args.format,
                   "collectedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}, out, indent=2)
        out.write("\n")


def merge(args):
    parts = [json.loads(Path(path).read_text(encoding="utf-8")) for path in args.files]
    hosts = [part.get("host") for part in parts]
    if len(parts) < 2 or len(set(hosts)) != len(hosts) or not all(isinstance(h, str) and h for h in hosts):
        raise ValueError("kamida ikki xil hostning faylini bering (hub va drayver/PC)")
    if not all(isinstance(p.get("maxOffsetMs"), (int, float)) and p["maxOffsetMs"] >= 0 for p in parts):
        raise ValueError("maxOffsetMs yaroqsiz")
    with open(args.out, "x", encoding="utf-8") as out:
        json.dump({"maxOffsetMs": max(p["maxOffsetMs"] for p in parts), "hosts": hosts,
                   "collectedAt": {p["host"]: p.get("collectedAt") for p in parts}}, out, indent=2)
        out.write("\n")


def run(argv=None):
    cmd = argparse.ArgumentParser(description=__doc__)
    sub = cmd.add_subparsers(dest="mode", required=True)
    one = sub.add_parser("collect")
    one.add_argument("--host", required=True)
    one.add_argument("--format", choices=sorted(PARSERS), default="chrony")
    one.add_argument("--command", help="standart: chronyc tracking yoki ntpq -c rv")
    one.add_argument("--out", required=True)
    two = sub.add_parser("merge")
    two.add_argument("files", nargs="+")
    two.add_argument("--out", required=True)
    args = cmd.parse_args(argv)
    try:
        (collect if args.mode == "collect" else merge)(args)
    except (ValueError, OSError, json.JSONDecodeError) as error:
        print(f"clock_collect: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(run())
