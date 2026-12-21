#!/usr/bin/env python3
"""F01/F05: qurilmalar heartbeat jurnali. Bu vazifada faqat `record` rejimi bor.

Har `--interval` soniyada `devices.last_heartbeat_at` o'qiladi va faqat o'zgargan qiymat yoziladi. Heartbeat 10 s da
bir keladi, shuning uchun har heartbeat vaqti saqlanadi. Jurnal `campus_report.py` ga «qurilma buyruq vaqtida
onlayn edimi» degan savolga kun oxirida ham javob beradi (`devices.last_heartbeat_at` faqat oxirgi qiymatni saqlaydi).

CSV: device_id, heartbeat_at, polled_at. `#start`, `#end` (birinchi va oxirgi muvaffaqiyatli so'rov) va `#gaps`
(15 s dan katta uzilishlar, `boshlanish/tugash;...`) qatorlari belgi bilan ajratiladi. Ulanish PG* o'zgaruvchilari
bilan (PGSSLMODE=verify-full); TLS bu yerda o'zgartirilmaydi.
"""
import argparse
import csv
import re
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

GAP_SECONDS = 15
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
COLUMNS = ("device_id", "heartbeat_at", "polled_at")
QUERY = """SELECT id, to_char(last_heartbeat_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM devices WHERE last_heartbeat_at IS NOT NULL
 AND (:'rooms' = '' OR room_id = ANY (string_to_array(:'rooms', ',')::uuid[]))"""


class FetchError(Exception):
    pass


def iso(seconds):
    value = seconds if isinstance(seconds, datetime) else datetime.fromtimestamp(seconds, timezone.utc)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond:06d}Z"


def read_rooms(path):
    rooms = [line.strip() for line in Path(path).read_text(encoding="utf-8").splitlines()
             if line.strip() and not line.lstrip().startswith("#")]
    bad = [room for room in rooms if not UUID.match(room)]
    if bad or not rooms:
        raise ValueError(f"{path}: har qatorda bitta xona UUID kerak ({bad[:1] or 'bo`sh ro`yxat'})")
    return rooms


def psql_fetch(rooms):
    """rooms: UUID ro'yxati (read_rooms tekshirgan) yoki None (hamma xona). Qiymat psql o'zgaruvchisi sifatida beriladi."""
    def fetch():
        run = subprocess.run(["psql", "-X", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-v",
                              f"rooms={','.join(rooms or [])}"], input=QUERY, capture_output=True, encoding="utf-8",
                             timeout=30)
        if run.returncode:
            raise FetchError(run.stderr.strip())
        return dict(line.split("|", 1) for line in run.stdout.splitlines() if line)
    return fetch


def record(fetch, out, *, interval, clock=time.time, sleep=time.sleep, stop=lambda: False, max_polls=None):
    """Jurnalni `out` ga yozadi (mavjud faylga yozilmaydi). Faqat muvaffaqiyatli so'rovlar orasidagi uzilish sanaladi."""
    seen, gaps, previous, polls = {}, [], None, 0
    with open(out, "x", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(COLUMNS)
        while True:
            now = clock()
            try:
                rows = fetch()
            except FetchError as error:
                print(f"reconnect_watch: so'rov yiqildi: {error}", file=sys.stderr)
                rows = None
            polls += 1
            if rows is not None:
                if previous is None:
                    writer.writerow(["#start", "", iso(now)])
                elif now - previous > GAP_SECONDS:
                    gaps.append(f"{iso(previous)}/{iso(now)}")
                for device, beat in rows.items():
                    if seen.get(device) != beat:
                        seen[device] = beat
                        writer.writerow([device, beat, iso(now)])
                previous = now
                handle.flush()
            if stop() or (max_polls is not None and polls >= max_polls):
                break
            sleep(interval)
        if previous is None:
            raise ValueError("birorta ham muvaffaqiyatli so'rov bo'lmadi")
        writer.writerow(["#end", "", iso(previous)])
        writer.writerow(["#gaps", ";".join(gaps), ""])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("record", help="heartbeat jurnalini yozish (SIGINT/SIGTERM bilan tugaydi)")
    which = cmd.add_mutually_exclusive_group(required=True)
    which.add_argument("--rooms", help="xona UUID lari (har qatorda bittadan)")
    which.add_argument("--all", action="store_true")
    cmd.add_argument("--interval", type=float, default=5)
    cmd.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if not 0 < args.interval <= GAP_SECONDS:
        raise ValueError(f"--interval 0 dan katta va {GAP_SECONDS} s dan oshmasligi kerak")
    stopped = []
    for name in (signal.SIGINT, signal.SIGTERM):
        signal.signal(name, lambda *_: stopped.append(True))
    record(psql_fetch(None if args.all else read_rooms(args.rooms)), args.out, interval=args.interval,
           sleep=lambda seconds: stopped or time.sleep(seconds),  # shortcut: SIGTERM keyingi so'rovgacha (<= interval) kutadi
           stop=lambda: bool(stopped))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f"reconnect_watch: {error}", file=sys.stderr)
        sys.exit(2)
