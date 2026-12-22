#!/usr/bin/env python3
"""H01 va M13 dalili: `legacy-report.sql` CSV si va `legacy-scan.ps1` natijalaridan. Faqat o'qiydi, dalil yozadi.

Qamrov: hubdagi har xonada kamida bitta talaba PC skani, ro'yxatdagi har o'qituvchi PC skani va har talaba qurilmasining
yangi `legacy:*` belgisi. Bittasi yetmasa observed < expected bo'ladi va qadam `passed` bo'lmaydi.
Kod: 0 - toza, 1 - ochiq shart bor (dalil yoziladi), 2 - kirish yaroqsiz (hech narsa yozilmaydi).
"""
import argparse
import csv
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import evidence

SCAN_SCHEMA = "netschool-legacy-scan/1"
COLUMNS = {"room_id", "legacy_found", "legacy_none", "unreported", "hostnames"}
# Spec: 100 xona, 100 o'qituvchi PC'si. Lab'dan boshqa muhitda kamrog'i (to'lqin miqyosi) H01/M13 ni yopmaydi.
CAMPUS_ROOMS = CAMPUS_TEACHERS = 100


def read_report(path):
    """(xona -> nomlar to'plami, bir nechta xonadagi nomlar, found, unreported, jami qurilma)."""
    with open(path, encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not COLUMNS <= set(reader.fieldnames or []):
            raise ValueError(f"{path}: legacy-report.sql columns expected: {', '.join(sorted(COLUMNS))}")
        rows = list(reader)
    if not rows:
        raise ValueError(f"{path}: no data rows")
    rooms, seen, found, unreported, total = {}, {}, 0, 0, 0
    for row in rows:
        counts = [int(row[k]) for k in ("legacy_found", "legacy_none", "unreported")]
        found, unreported, total = found + counts[0], unreported + counts[2], total + sum(counts)
        names = {name.casefold() for name in json.loads(row["hostnames"])}
        for name in names:
            seen.setdefault(name, set()).add(row["room_id"])
        if row["room_id"]:
            rooms[row["room_id"]] = names
    # Nom hubda noyob emas: ikki xonadagi bir xil nom qaysi PC skan qilinganini aytmaydi, shuning uchun hisoblanmaydi.
    ambiguous = {name for name, where in seen.items() if len(where) > 1}
    return {room: names - ambiguous for room, names in rooms.items()}, sorted(ambiguous), found, unreported, total


def read_scan(path, lab):
    scan = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    ok = (isinstance(scan, dict) and scan.get("schema") == SCAN_SCHEMA and scan.get("role") in ("Student", "Teacher")
          and isinstance(scan.get("hostname"), str) and scan["hostname"].strip()
          and isinstance(scan.get("complete"), bool) and isinstance(scan.get("legacy"), bool)
          and isinstance(scan.get("scannedAt"), str) and isinstance(scan.get("found"), dict)
          and type(scan["found"].get("electronProcesses")) is int and isinstance(scan.get("legacyRecordings"), dict)
          and type(scan["legacyRecordings"].get("bytes")) is int and type(scan["legacyRecordings"].get("dirs")) is int)
    if not ok:
        raise ValueError(f"{path}: not a {SCAN_SCHEMA} result")
    if scan.get("source") != "system" and not (lab and scan.get("source") == "fixture"):
        raise ValueError(f"{path}: source {scan.get('source')!r} is not a real PC scan")
    return scan


def collect(report, scans_dir, teachers_file, environment):
    lab = environment == "lab"
    rooms, ambiguous, hub_found, hub_unreported, hub_total = read_report(report)
    teachers = {line.strip().casefold(): line.strip()
                for line in Path(teachers_file).read_text(encoding="utf-8-sig").splitlines()
                if line.strip() and not line.startswith("#")}
    if not teachers:
        raise ValueError(f"{teachers_file}: no teacher hostnames")
    if not lab and (len(rooms) < CAMPUS_ROOMS or len(teachers) < CAMPUS_TEACHERS):
        raise ValueError(f"{environment} needs {CAMPUS_ROOMS} rooms and {CAMPUS_TEACHERS} teacher PCs, "
                         f"got {len(rooms)} and {len(teachers)}")
    files = sorted(Path(scans_dir).glob("*.json"))
    if not files:
        raise ValueError(f"{scans_dir}: no *.json scan results")
    scans = {}
    for file in files:
        scan = read_scan(file, lab)
        key = (scan["role"], scan["hostname"].casefold())
        if key in scans:
            raise ValueError(f"{file}: second {key[0]} result for {scan['hostname']}; keep only the latest one")
        scans[key] = scan

    complete = {key for key, scan in scans.items() if scan["complete"]}
    students = {host for role, host in complete if role == "Student"}
    rooms_missing = sorted(room for room, hosts in rooms.items() if not hosts & students)
    teachers_missing = sorted(name for key, name in teachers.items() if ("Teacher", key) not in complete)
    legacy_pcs = sorted({s["hostname"] for s in scans.values() if s["legacy"]})
    incomplete = sorted({s["hostname"] for s in scans.values() if not s["complete"]})
    processes = sum(s["found"]["electronProcesses"] for s in scans.values())

    expected = hub_total + len(rooms) + len(teachers)
    observed = expected - hub_unreported - len(rooms_missing) - len(teachers_missing)
    open_conditions = (len(legacy_pcs) + len(incomplete) + hub_found + hub_unreported + len(rooms_missing)
                       + len(teachers_missing))
    recordings = [s["legacyRecordings"] for s in scans.values() if s["legacyRecordings"]["dirs"]]
    breakdown = {
        "hubDevices": hub_total, "hubFound": hub_found, "hubUnreported": hub_unreported, "rooms": len(rooms),
        "roomsWithoutScan": rooms_missing, "ambiguousHostnames": ambiguous, "teachers": len(teachers), "teachersWithoutScan": teachers_missing,
        "legacyPcs": legacy_pcs, "incompleteScans": incomplete, "electronProcesses": processes,
        "legacyRecordings": {"pcs": len(recordings), "bytes": sum(r["bytes"] for r in recordings)},
    }
    conditions = {
        "hosts": sorted({s["hostname"] for s in scans.values()}), "scans": len(scans),
        "scannedFrom": min(s["scannedAt"] for s in scans.values()),
        "scannedTo": max(s["scannedAt"] for s in scans.values()),
        "reportSha256": hashlib.sha256(Path(report).read_bytes()).hexdigest(),
        # Eski CSV bayonnomada ko'rinsin: undagi 90 soniyalik yangilik faqat so'rov yurgan paytga nisbatan.
        "reportModified": datetime.fromtimestamp(Path(report).stat().st_mtime, timezone.utc).isoformat(timespec="seconds"),
    }
    common = {"stat": "count", "limit": 0, "unit": "ta", "expected": expected, "observed": observed}
    steps = [
        {"id": "M13", "value": processes + hub_found, **common,
         "details": {"electronProcesses": processes, "hubFound": hub_found}},
        {"id": "H01", "value": open_conditions, **common, "details": breakdown},
    ]
    return steps, conditions, open_conditions


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, help="legacy-report.sql CSV si")
    parser.add_argument("--scans", required=True, help="legacy-scan.ps1 natijalari katalogi (*.json)")
    parser.add_argument("--teacher-hosts", required=True, help="o'qituvchi PC nomlari, har qatorda bittadan")
    parser.add_argument("--environment", required=True, choices=("lab", "campus"))
    parser.add_argument("--protocol", required=True)
    parser.add_argument("--out", required=True)
    for key in sorted(evidence.RELEASE_KEYS):
        parser.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    args = parser.parse_args(argv)
    steps, conditions, open_conditions = collect(args.report, args.scans, args.teacher_hosts, args.environment)
    path = evidence.write(args.out, environment=args.environment,
                          release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
                          conditions=conditions, protocol=args.protocol, steps=steps)
    print(path)
    print(f"H01: {open_conditions} ta ochiq shart")
    return 1 if open_conditions else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, AttributeError, OSError, csv.Error) as error:
        print(f"legacy_collect: {error}", file=sys.stderr)
        sys.exit(2)
