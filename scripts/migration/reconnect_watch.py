#!/usr/bin/env python3
"""F01/F05: `record` — qurilmalar heartbeat jurnali; `watch` — uzilishdan keyin qayta ulanish o'lchovi (K05, K06, F05-<scope>).

`watch` tartibi: (1) kamida 25 s sog'lom holat: har dars a'zosida shu oynada 2 ta heartbeat bo'lmasa 2 kodi; (2) `TAYYOR`
chiqadi, operator shundan keyingina uzadi; (3) belgi (`t_restore`, baza soati): `enter` — operator tiklashdan OLDIN Enter
bosadi (har qurilma kamida 15 s jim turgan bo'lishi shart), `healthz:<origin>` — ketma-ket 2 ta muvaffaqiyatsiz so'rovdan
keyingi birinchi 200 (`t_restore` oxirgi muvaffaqiyatsiz so'rov boshlangan payt: kech emas); (4) har darsga sinov xabari,
hub qabul qilguncha qayta yuboriladi. Qurilma tiklandi = `t_restore` dan keyin heartbeat HAM, sinov xabari tasdig'i HAM
ko'rildi, ikkalasi `--timeout` ichida. Tiklanmagan qurilma p95 ga `--timeout` qiymati bilan kiradi va `observed` dan
tushadi. Sinov xabari drayveri kirish ma'lumotlari (`fanout` kirishi: origin, rooms[{roomId, username, password}]) stdin dan.
Kodlar: 0 chegarada, 1 chegaradan oshgan yoki qaytmagan qurilma bor, 2 o'lchov yaroqsiz (dalil yozilmaydi).

`record`: har `--interval` soniyada `devices.last_heartbeat_at` o'qiladi va faqat o'zgargan qiymat yoziladi. Heartbeat 10 s da
bir keladi, shuning uchun har heartbeat vaqti saqlanadi. Jurnal `campus_report.py` ga «qurilma buyruq vaqtida
onlayn edimi» degan savolga kun oxirida ham javob beradi (`devices.last_heartbeat_at` faqat oxirgi qiymatni saqlaydi).

CSV: device_id, heartbeat_at, polled_at, room_id (qurilmaning o'sha paytdagi xonasi: K12 shu xonadan foydalanadi). `#start`, `#end` (birinchi va oxirgi muvaffaqiyatli so'rov), `#gaps`
(15 s dan katta uzilishlar, `boshlanish/tugash;...`) va `#poll` (o'zgarish topmagan so'rov: yozilayotgan jurnalda tinch payt uzilishdan
shu bilan farqlanadi) qatorlari belgi bilan ajratiladi. Ulanish PG* o'zgaruvchilari
bilan (PGSSLMODE=verify-full); TLS bu yerda o'zgartirilmaydi. Ulanish faqat o'qish uchun
(`default_transaction_read_only=on`); hisobot uchun alohida faqat-SELECT DB roli ishlating (runbook).
"""
import argparse
import collections
import csv
import http.client
import json
import os
import re
import signal
import ssl
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))  # `python3 -I` skript katalogini sys.path ga qo'shmaydi
import evidence  # noqa: E402

GAP_SECONDS = 15
POLL_SECONDS = 0.25
BASELINE_SECONDS = 25  # har qurilmada shu oynada kamida 2 heartbeat (10 s oraliqda 2-3 ta)
SILENT_SECONDS = 15  # 10 s lik heartbeat shundan uzoq jim tursa uzilish ko'rindi (`enter`: qurilmada, `healthz`: hubda)
OUTAGE_WAIT_SECONDS = 600  # TAYYOR dan keyin uzilish shu vaqtda ko'rinmasa
RESTORE_WAIT_SECONDS = 1800
LIMITS = {"room": 2, "campus": 5}
# Mezon qadami faqat o'z ta'rifidagi yurishdan: (--scope, --mark, conditions.outage). Qolgani F05-<scope>, indeksga kirmaydi.
CRITERIA = {("room", "enter", "switch-port"): "K05", ("campus", "healthz", "hub-restart"): "K06"}
MAX_TIMEOUT = 60  # sinov xabarining yashash muddati (hub standarti)
PROBE_TEXT = "Tarmoq sinovi"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
STAMP = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$")
COLUMNS = ("device_id", "heartbeat_at", "polled_at", "room_id")
QUERY = """SELECT id, to_char(last_heartbeat_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), coalesce(room_id::text, '')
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


def psql(query, variables, *, timeout, connect_timeout=None):
    """Faqat o'qiydigan sessiya; chiqish qatorlari. Qiymatlar psql o'zgaruvchisi sifatida beriladi (`:'nom'`)."""
    env = {**os.environ, "PGOPTIONS": (os.environ.get("PGOPTIONS", "") + " -c default_transaction_read_only=on").strip()}
    if connect_timeout:
        env["PGCONNECT_TIMEOUT"] = str(connect_timeout)
    args = ["psql", "-X", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1"]
    for name, value in variables.items():
        args += ["-v", f"{name}={value}"]
    try:
        run = subprocess.run(args, input=query, capture_output=True, encoding="utf-8", timeout=timeout, env=env)
    except (subprocess.SubprocessError, OSError) as error:
        raise FetchError(f"psql ishga tushmadi: {error}") from None
    if run.returncode:
        raise FetchError(run.stderr.strip())
    return run.stdout.splitlines()


def psql_fetch(rooms):
    """rooms: UUID ro'yxati (read_rooms tekshirgan) yoki None (hamma xona).
    Vaqt tugashi, psql yo'qligi yoki buzuq qator jurnalni to'xtatmaydi: so'rov yiqildi (uzilish) yoki qator o'tkazib yuboriladi."""
    def fetch():
        rows = {}
        for line in psql(QUERY, {"rooms": ",".join(rooms or [])}, timeout=30):
            parts = line.split("|")
            if len(parts) == 3 and UUID.match(parts[0]) and STAMP.match(parts[1]) and (not parts[2] or UUID.match(parts[2])):
                rows[parts[0]] = (parts[1], parts[2])
            elif line:
                print(f"reconnect_watch: buzuq qator o'tkazib yuborildi: {line[:80]!r}", file=sys.stderr)
        return rows
    return fetch


def record(fetch, out, *, interval, clock=time.time, sleep=time.sleep, stop=lambda: False, max_polls=None):
    """Jurnalni `out` ga yozadi (mavjud faylga yozilmaydi). Faqat muvaffaqiyatli so'rovlar orasidagi uzilish sanaladi.
    Kutilmagan xato yoki to'xtatishda ham `#end` va `#gaps` yoziladi: soatlab yozilgan jurnal yarim qolmasin."""
    seen, gaps, previous, polls = {}, [], None, 0
    with open(out, "x", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(COLUMNS)
        try:
            while True:
                now = clock()
                try:
                    rows = fetch()
                except FetchError as error:
                    print(f"reconnect_watch: so'rov yiqildi: {error}", file=sys.stderr)
                    rows = None
                polls += 1
                if rows is not None:
                    changed = {device: state for device, state in rows.items() if seen.get(device) != state}
                    if previous is None:
                        writer.writerow(["#start", "", iso(now), ""])
                    elif now - previous > GAP_SECONDS:
                        gaps.append(f"{iso(previous)}/{iso(now)}")
                    if previous is not None and not changed:
                        writer.writerow(["#poll", "", iso(now), ""])
                    for device, state in changed.items():
                        writer.writerow([device, state[0], iso(now), state[1]])
                    seen.update(changed)
                    previous = now
                    handle.flush()
                if stop() or (max_polls is not None and polls >= max_polls):
                    break
                sleep(interval)
        finally:
            if previous is not None:
                writer.writerow(["#end", "", iso(previous), ""])
                writer.writerow(["#gaps", ";".join(gaps), "", ""])
        if previous is None:
            raise ValueError("birorta ham muvaffaqiyatli so'rov bo'lmadi")


# --- watch ---

MEMBERS = """SELECT r.id, coalesce(l.id::text, ''), coalesce(ld.device_id::text, '')
  FROM unnest(string_to_array(:'rooms', ',')::uuid[]) AS r(id)
  LEFT JOIN lessons l ON l.room_id = r.id AND l.status = 'active'
  LEFT JOIN lesson_devices ld ON ld.lesson_id = l.id AND ld.released_at IS NULL"""
UTC_FORMAT = """'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'"""
# now: baza soati; beat: a'zoning oxirgi heartbeat'i; probe/ack: shu kuzatuv boshidan (`since`) keyingi sinov xabari nishonlari.
POLL = f"""SELECT 'now', '', to_char(now() AT TIME ZONE 'UTC', {UTC_FORMAT}), ''
UNION ALL
SELECT 'beat', d.id::text, to_char(d.last_heartbeat_at AT TIME ZONE 'UTC', {UTC_FORMAT}), ''
  FROM lesson_devices ld JOIN devices d ON d.id = ld.device_id
 WHERE ld.lesson_id = ANY (string_to_array(:'lessons', ',')::uuid[]) AND ld.released_at IS NULL AND d.last_heartbeat_at IS NOT NULL
UNION ALL
SELECT 'probe', ct.device_id::text, coalesce(to_char(ct.acknowledged_at AT TIME ZONE 'UTC', {UTC_FORMAT}), ''), c.lesson_id::text
  FROM commands c JOIN command_targets ct ON ct.command_id = c.id
 WHERE c.lesson_id = ANY (string_to_array(:'lessons', ',')::uuid[]) AND c.type = 'message.show'
   AND c.issued_at >= :'since'::timestamptz AND c.payload->>'text' = :'text'"""

Snapshot = collections.namedtuple("Snapshot", "now beats acks probed")


class WatchError(ValueError):
    pass


def instant(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def say(text):
    print(text, flush=True)


class Live:
    """`watch` dunyosi: psql, hub healthz (TLS `--ca` bilan tekshiriladi), operator Enter'i va sinov xabari drayveri."""

    def __init__(self, args):
        if sys.stdin.isatty():
            raise WatchError("o'qituvchi kirish ma'lumotlarini stdin ga yo'naltiring: < accounts.json")
        self.accounts = json.loads(sys.stdin.read())
        self.binary, self.proc = args.probe, None
        self.ca = Path(args.ca).read_text(encoding="utf-8")
        self.origin = args.mark.partition(":")[2].rstrip("/")
        self.tty = open("/dev/tty", encoding="utf-8") if args.mark == "enter" else None  # noqa: SIM115 - jarayon oxirigacha
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(
            context=ssl.create_default_context(cadata=self.ca)))

    monotonic = staticmethod(time.monotonic)
    sleep = staticmethod(time.sleep)

    def members(self, rooms):
        return [line.split("|") for line in psql(MEMBERS, {"rooms": ",".join(rooms)}, timeout=30, connect_timeout=5)]

    def poll(self, lessons, since):
        now, beats, acks, probed = None, {}, {}, set()
        for line in psql(POLL, {"lessons": ",".join(lessons), "since": since, "text": f"{PROBE_TEXT} 1"},
                         timeout=5, connect_timeout=2):
            kind, device, stamp, lesson = line.split("|")
            if kind == "now":
                now = instant(stamp)
            elif kind == "beat":
                beats[device] = instant(stamp)
            else:
                probed.add(lesson)
                if stamp:
                    acks[device] = min(instant(stamp), acks.get(device, instant(stamp)))
        if now is None:
            raise FetchError("baza javobida vaqt yo'q")
        return Snapshot(now, beats, acks, probed)

    def healthz(self):
        try:
            with self.opener.open(f"{self.origin}/api/v1/healthz", timeout=1) as response:
                return response.status == 200
        except (OSError, http.client.HTTPException):  # ulanmadi, vaqt tugadi yoki 503
            return False

    def wait_enter(self):
        say("Tiklashdan OLDIN Enter bosing, so'ng darhol tiklang.")
        if not self.tty.readline():
            raise WatchError("terminaldan Enter o'qilmadi")

    def probe_prepare(self, lessons, retry_seconds):
        """Drayverni ishga tushiradi: o'qituvchilar hozir (uzilishdan oldin) kiradi, xabar `go` kelganda yuboriladi."""
        rooms = [dict(room, lessonId=lessons[room["roomId"]]) for room in self.accounts["rooms"] if room["roomId"] in lessons]
        missing = sorted(set(lessons) - {room["roomId"] for room in rooms})
        if missing or len(rooms) != len(lessons):
            raise WatchError(f"stdin dagi kirish ma'lumotlarida har xonadan aynan bittadan kerak (yetishmaydi: {missing[:3]})")
        body = {"origin": self.accounts.get("origin") or self.origin, "ca": self.ca, "text": PROBE_TEXT, "messages": 1,
                "intervalMs": 0, "endLessons": False, "gate": True, "retrySeconds": retry_seconds, "rooms": rooms}
        self.wait_seconds = retry_seconds + 40
        self.proc = subprocess.Popen([self.binary, "fanout"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.proc.stdin.write(json.dumps(body) + "\n")
        self.proc.stdin.flush()
        if self.proc.stdout.readline().strip() != "ready":
            raise WatchError("sinov xabari drayveri tayyor bo'lmadi (yuqoridagi xatoga qarang)")

    def probe_send(self):
        self.proc.stdin.write("go\n")
        self.proc.stdin.flush()

    def probe_close(self):
        """Drayver tugashini kutadi (`go` olmagan bo'lsa stdin yopilib chiqadi). Xato bo'lsa matn."""
        if self.proc is None:
            return None
        try:
            self.proc.communicate(timeout=self.wait_seconds)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.communicate()
        return f"drayver {self.proc.returncode} kodi bilan tugadi" if self.proc.returncode else None


def baseline(world, devices, lessons):
    """Uzilishdan oldingi sog'lom oyna. Qaytaradi: kuzatuv boshi (baza soati, ISO)."""
    beats, since, first = {device: set() for device in devices}, "infinity", None
    started = world.monotonic()
    while True:
        try:
            snapshot = world.poll(lessons, since)
        except FetchError as error:
            if world.monotonic() - started > 3 * BASELINE_SECONDS:
                raise WatchError(f"baza o'qilmadi: {error}") from None
        else:
            if first is None:
                first, since = snapshot.now, iso(snapshot.now)
            for device in devices & snapshot.beats.keys():
                beats[device].add(snapshot.beats[device])
            if snapshot.now - first >= timedelta(seconds=BASELINE_SECONDS):
                break
        world.sleep(POLL_SECONDS)
    edge = snapshot.now - timedelta(seconds=BASELINE_SECONDS)
    sparse = sorted(device for device, seen in beats.items() if sum(beat >= edge for beat in seen) < 2)
    if sparse:
        raise WatchError(f"heartbeat yozuvi siyrak: {len(sparse)} qurilmada oxirgi {BASELINE_SECONDS} s da 2 tadan kam "
                         f"(o'chiq yoki uzilgan PC?): {', '.join(sparse[:10])}")
    return since


def healthz_mark(world, lessons, since):
    """(t_restore, details): uzilish ko'rilgandan keyingi birinchi 200."""
    failures, outage_began, last_failed = 0, None, None
    started = world.monotonic()
    while True:
        began = world.monotonic()
        if world.healthz():
            if failures >= 2:  # bitta muvaffaqiyatsiz so'rov o'lchov mashinasi tarmog'idagi tasodif bo'lishi mumkin
                break
            failures = 0
        else:
            failures += 1
            if failures == 1:
                outage_began = began
            last_failed = began
        if failures < 2 and world.monotonic() - started > OUTAGE_WAIT_SECONDS:
            raise WatchError(f"uzilish ko'rinmadi: {OUTAGE_WAIT_SECONDS} s da healthz yiqilmadi")
        if outage_began is not None and world.monotonic() - outage_began > RESTORE_WAIT_SECONDS:
            raise WatchError(f"hub {RESTORE_WAIT_SECONDS} s da tiklanmadi")
        world.sleep(POLL_SECONDS)
    seen = last_failed - outage_began
    if seen < SILENT_SECONDS:
        raise WatchError(f"uzilish qisqa: healthz {seen:.1f} s yiqiq ko'rindi, kamida {SILENT_SECONDS} s kerak "
                         "(xizmatni kamida 30 s to'xtatib turing)")
    for attempt in range(20):
        try:
            snapshot = world.poll(lessons, since)
            break
        except FetchError as error:
            if attempt == 19:
                raise WatchError(f"healthz 200, lekin baza o'qilmadi: {error}") from None
            world.sleep(POLL_SECONDS)
    # Baza soati, oxirgi muvaffaqiyatsiz so'rov boshlangan paytga qaytarilgan: hub shundan keyin tiklangan.
    restored = snapshot.now - timedelta(seconds=world.monotonic() - last_failed)
    return restored, {"outageSeconds": round(seen, 3),
                      "markUncertaintySeconds": round(began - last_failed, 3)}


def enter_mark(world, devices, lessons, since):
    world.wait_enter()
    try:
        snapshot = world.poll(lessons, since)
    except FetchError as error:
        raise WatchError(f"baza o'qilmadi ({error}). Baza uzilishi uchun --mark healthz:<origin> ishlating") from None
    awake = sorted(device for device in devices if device in snapshot.beats
                   and snapshot.now - snapshot.beats[device] < timedelta(seconds=SILENT_SECONDS))
    if awake:
        raise WatchError(f"uzilish ko'rinmadi: {len(awake)} qurilma belgidan oldingi {SILENT_SECONDS} s da heartbeat yuborgan "
                         f"(kamida 30 s uzib turing): {', '.join(awake[:10])}")
    return snapshot.now, {}


def collect(world, devices, lessons, since, restored, timeout):
    """(heartbeat, ack, sinov xabari qabul qilingan darslar): `restored` dan keyin birinchi ko'rilganlari."""
    beats, acks, probed = {}, {}, set()
    started, polled = world.monotonic(), False
    while True:
        try:
            snapshot = world.poll(lessons, since)
        except FetchError as error:
            print(f"reconnect_watch: so'rov yiqildi: {error}", file=sys.stderr)
            if world.monotonic() - started > timeout + 10:
                break
        else:
            polled = True
            probed |= snapshot.probed
            for device in devices & snapshot.beats.keys():
                if snapshot.beats[device] > restored:
                    beats.setdefault(device, snapshot.beats[device])
            for device in devices & snapshot.acks.keys():
                if snapshot.acks[device] < restored:
                    raise WatchError("sinov xabari tiklanishdan oldin tasdiqlangan: hub va baza soatlari mos emas")
                acks.setdefault(device, snapshot.acks[device])
            if len(beats) == len(acks) == len(devices) or snapshot.now - restored > timedelta(seconds=timeout):
                break
        world.sleep(POLL_SECONDS)
    if not polled:
        raise WatchError("tiklanishdan keyin baza bir marta ham o'qilmadi")
    return beats, acks, probed


def reconnect_step(step_id, rooms_of, restored, beats, acks, scope, timeout):
    """`room`: eng yomon xona p95; `campus`: hamma qurilma p95. Qaytmagan qurilma `timeout` bilan kiradi, `observed` dan tushadi."""
    recovery = {}
    for device in rooms_of:
        if device in beats and device in acks:
            seconds = (max(beats[device], acks[device]) - restored).total_seconds()
            if seconds <= timeout:
                recovery[device] = round(seconds, 3)
    by_room = {}
    for device, room in rooms_of.items():
        by_room.setdefault(room, []).append(recovery.get(device, timeout))
    values = [value for group in by_room.values() for value in group]
    table = {room: {"devices": len(group), "returned": sum(d in recovery for d, r in rooms_of.items() if r == room),
                    "p95S": evidence.percentile(group, 0.95), "maxS": max(group)} for room, group in sorted(by_room.items())}
    value = max(row["p95S"] for row in table.values()) if scope == "room" else evidence.percentile(values, 0.95)
    lost = sorted(device for device in rooms_of if device not in recovery)
    details = {"restoredAt": iso(restored), "timeoutSeconds": timeout, "maxS": max(values), "notReturned": len(lost),
               "notReturnedDevices": lost[:20], "returnedBy5s": sum(seconds <= 5 for seconds in recovery.values()),
               "noHeartbeat": sum(device not in beats for device in rooms_of),
               "noProbeAck": sum(device not in acks for device in rooms_of), "rooms": table}
    return dict(id=step_id, stat="p95", value=value, limit=LIMITS[scope], unit="s", expected=len(rooms_of), observed=len(recovery),
                details=details)


def watch(args, world):
    out = Path(args.out)
    if out.exists():
        raise WatchError(f"{out} mavjud: ustidan yozilmaydi")
    limit = LIMITS[args.scope]
    if not limit < args.timeout <= MAX_TIMEOUT:
        raise WatchError(f"--timeout {limit} dan katta va {MAX_TIMEOUT} s dan oshmasligi kerak (sinov xabari muddati)")
    if args.mark != "enter" and not args.mark.startswith("healthz:https://"):
        raise WatchError("--mark enter yoki healthz:https://<origin>")
    rooms = sorted(set(read_rooms(args.rooms)))
    lessons, rooms_of = {}, {}
    for room, lesson, device in world.members(rooms):
        if lesson:
            lessons[room] = lesson
        if device:
            rooms_of[device] = room
    idle = [room for room in rooms if room not in lessons or room not in rooms_of.values()]
    if idle:
        raise WatchError(f"faol dars yoki darsda qurilma yo'q: {', '.join(idle[:10])}")
    devices = set(rooms_of)

    conditions = json.loads(args.conditions)
    if not isinstance(conditions, dict):
        raise WatchError("--conditions JSON obyekt bo'lsin")
    step_id = CRITERIA.get((args.scope, args.mark.partition(":")[0], conditions.get("outage")), f"F05-{args.scope}")

    def write(step, *, dry_run=False):
        return evidence.write(
            out, environment=args.environment, release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
            conditions={**conditions, "devices": sorted(devices)}, protocol=args.protocol, steps=[step],
            clock_sync=json.loads(Path(args.clock).read_text(encoding="utf-8")), date=args.date, dry_run=dry_run,
            # Kampus mezoni butun kampusda o'lchanadi: kam xonali yurish indeks qatorini yopmaydi.
            scale_only=args.scope == "campus" and len(rooms) < evidence.FULL_CAMPUS_ROOMS)

    # Dalil yozilmaydigan argumentlar uzilishdan OLDIN rad etiladi.
    write(dict(id=step_id, stat="p95", value=0, limit=limit, unit="s", details={}), dry_run=True)
    if args.mark != "enter" and not world.healthz():
        raise WatchError("healthz hozir 200 emas: kuzatuv sog'lom hubda boshlanadi (manzil va --ca ni tekshiring)")
    try:
        world.probe_prepare(lessons, args.timeout)
        since = baseline(world, devices, list(lessons.values()))
        say(f"TAYYOR: {len(devices)} qurilma, {len(rooms)} xona, dalil qadami {step_id}. Endi uzilishni boshlang.")
        if args.mark == "enter":
            restored, mark = enter_mark(world, devices, list(lessons.values()), since)
        else:
            restored, mark = healthz_mark(world, list(lessons.values()), since)
        world.probe_send()
        say(f"belgi: {iso(restored)}; qaytish kutilmoqda ({args.timeout} s gacha)")
        beats, acks, probed = collect(world, devices, list(lessons.values()), since, restored, args.timeout)
    finally:
        probe_error = world.probe_close()
    if probe_error:
        print(f"reconnect_watch: sinov xabari: {probe_error}", file=sys.stderr)
    unprobed = sorted(room for room, lesson in lessons.items()
                      if lesson not in probed and any(rooms_of[device] == room for device in beats))
    if unprobed:  # qurilmalar qaytgan, lekin xabar hubga kirmagan: bu o'lchov emas, «qaytmadi» deb yozilmaydi
        raise WatchError(f"sinov xabari hubga qabul qilinmadi (qurilmalari qaytgan xonalar: {', '.join(unprobed[:10])})")
    step = reconnect_step(step_id, rooms_of, restored, beats, acks, args.scope, args.timeout)
    step["details"].update(mark, mark=args.mark.partition(":")[0])
    path = write(step)
    say(str(path))
    say(f"{step_id}: p95 {step['value']:.3f} s (chegara {limit}), {args.timeout} s ichida qaytdi "
        f"{step['observed']}/{step['expected']}, 5 s ichida {step['details']['returnedBy5s']}")
    return 0 if step["observed"] == step["expected"] and step["value"] <= limit else 1


def main(argv=None, world=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("record", help="heartbeat jurnalini yozish (SIGINT/SIGTERM bilan tugaydi)")
    which = cmd.add_mutually_exclusive_group(required=True)
    which.add_argument("--rooms", help="xona UUID lari (har qatorda bittadan)")
    which.add_argument("--all", action="store_true")
    cmd.add_argument("--interval", type=float, default=5)
    cmd.add_argument("--out", required=True)
    cmd = sub.add_parser("watch", help="uzilishdan keyin qayta ulanish: K05, K06 yoki F05-<scope> (runbook F05)")
    cmd.add_argument("--rooms", required=True, help="xona UUID lari (har qatorda bittadan); har birida faol dars")
    cmd.add_argument("--mark", required=True, help="enter yoki healthz:https://<origin>")
    cmd.add_argument("--ca", required=True, help="hub CA (PEM)")
    cmd.add_argument("--timeout", type=int, default=MAX_TIMEOUT)
    cmd.add_argument("--scope", choices=tuple(LIMITS), required=True)
    cmd.add_argument("--probe", required=True, help="classroom_probe binari (tests/migration/classroom_probe.go)")
    cmd.add_argument("--clock", required=True, help='{"maxOffsetMs": ..., "hosts": [...]} (chrony)')
    cmd.add_argument("--environment", required=True)
    cmd.add_argument("--protocol", required=True)
    cmd.add_argument("--conditions", default="{}", help="JSON")
    cmd.add_argument("--date")
    for key in sorted(evidence.RELEASE_KEYS):
        cmd.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    cmd.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if args.command == "watch":
        return watch(args, world if world is not None else Live(args))
    if not 0 < args.interval <= GAP_SECONDS:
        raise ValueError(f"--interval 0 dan katta va {GAP_SECONDS} s dan oshmasligi kerak")
    stopped = []
    for name in (signal.SIGINT, signal.SIGTERM):
        signal.signal(name, lambda *_: stopped.append(True))
    record(psql_fetch(None if args.all else read_rooms(args.rooms)), args.out, interval=args.interval,
           sleep=lambda seconds: stopped or time.sleep(seconds),  # shortcut: SIGTERM keyingi so'rovgacha (<= interval) kutadi
           stop=lambda: bool(stopped))
    return 0


def run(argv=None, world=None):
    try:
        return main(argv, world)
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError, FetchError) as error:
        print(f"reconnect_watch: {error}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("reconnect_watch: to'xtatildi, dalil yozilmadi", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(run())
