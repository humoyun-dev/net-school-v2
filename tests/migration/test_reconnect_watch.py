import contextlib
import csv
import io
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import reconnect_watch  # noqa: E402

T0 = datetime(2026, 12, 20, 9, 0, 0, tzinfo=timezone.utc)
DEVICE, OTHER = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"
ROOM, ROOM2 = "00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"


def stamp(seconds):
    return reconnect_watch.iso(T0 + timedelta(seconds=seconds))


def beat(seconds, room=ROOM):
    return (stamp(seconds), room)


class RecordTest(unittest.TestCase):
    def record(self, polls, *, interval=5, times=None, expect=None):
        """polls: har so'rovda fetch() qaytaradigan {qurilma: (heartbeat, xona)}, None (psql yiqildi) yoki Exception."""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        out = Path(scratch.name) / "log.csv"
        queue = iter(polls)
        clock = iter(times if times is not None else [T0.timestamp() + i * interval for i in range(len(polls))])

        def fetch():
            rows = next(queue)
            if rows is None:
                raise reconnect_watch.FetchError("psql failed")
            if isinstance(rows, Exception):
                raise rows
            return rows

        def go():
            reconnect_watch.record(fetch, out, interval=interval, clock=lambda: next(clock), sleep=lambda _: None,
                                   max_polls=len(polls))
        if expect:
            with self.assertRaises(expect):
                go()
        else:
            go()
        with out.open(encoding="utf-8") as handle:
            return list(csv.reader(handle))

    def test_record_writes_only_changes(self):
        rows = self.record([{DEVICE: beat(-3), OTHER: beat(-2)}, {DEVICE: beat(-3), OTHER: beat(-2)},
                            {DEVICE: beat(7), OTHER: beat(-2)}, {DEVICE: beat(7), OTHER: beat(8)}])
        self.assertEqual(rows[0], ["device_id", "heartbeat_at", "polled_at", "room_id"])
        beats = [r[:2] for r in rows[1:] if not r[0].startswith("#")]
        self.assertEqual(beats, [[DEVICE, stamp(-3)], [OTHER, stamp(-2)], [DEVICE, stamp(7)], [OTHER, stamp(8)]])
        self.assertEqual([r[0] for r in rows[1:] if r[0].startswith("#")], ["#start", "#poll", "#end", "#gaps"])
        self.assertEqual([r[:3] for r in rows if r[0] == "#poll"], [["#poll", "", stamp(5)]])
        self.assertEqual(rows[-1][1], "")  # Uzilish yo'q.
        self.assertEqual(rows[1][:3], ["#start", "", stamp(0)])
        self.assertEqual([r[:3] for r in rows if r[0] == "#end"], [["#end", "", stamp(15)]])

    def test_room_change_is_recorded_even_without_a_new_heartbeat(self):
        rows = self.record([{DEVICE: beat(-3)}, {DEVICE: beat(-3, ROOM2)}])
        self.assertEqual([r[3] for r in rows[1:] if r[0] == DEVICE], [ROOM, ROOM2])

    def test_record_marks_gaps(self):
        # 3-so'rov 5 s emas, 40 s dan keyin keldi; so'rovlar orasida psql yiqilsa ham uzilish sanaladi.
        rows = self.record([{DEVICE: beat(0)}, {DEVICE: beat(5)}, None, {DEVICE: beat(40)}], times=[
            T0.timestamp(), T0.timestamp() + 5, T0.timestamp() + 20, T0.timestamp() + 45])
        gaps = rows[-1]
        self.assertEqual(gaps[0], "#gaps")
        self.assertEqual(gaps[1], f"{stamp(5)}/{stamp(45)}")
        self.assertEqual(rows[-2][0], "#end")

    def test_gap_of_exactly_fifteen_seconds_is_not_a_gap(self):
        rows = self.record([{DEVICE: beat(0)}, {DEVICE: beat(15)}], times=[T0.timestamp(), T0.timestamp() + 15])
        self.assertEqual(rows[-1][:3], ["#gaps", "", ""])

    def test_end_rows_are_written_even_when_the_loop_crashes(self):
        rows = self.record([{DEVICE: beat(0)}, {DEVICE: beat(5)}, RuntimeError("kutilmagan")], expect=RuntimeError)
        self.assertEqual([r[0] for r in rows[-2:]], ["#end", "#gaps"])
        self.assertEqual(rows[-2][2], stamp(5))

    def test_rooms_file_accepts_only_uuids(self):
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / "rooms.txt"
            path.write_text(f"# xonalar\n{DEVICE}\n\n{OTHER}\n", encoding="utf-8")
            self.assertEqual(reconnect_watch.read_rooms(path), [DEVICE, OTHER])
            path.write_text("101'; drop table devices; --\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                reconnect_watch.read_rooms(path)
            path.write_text("# faqat izoh\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                reconnect_watch.read_rooms(path)


class PsqlFetchTest(unittest.TestCase):
    def fetch(self, **run):
        with unittest.mock.patch.object(reconnect_watch.subprocess, "run", **run) as patched:
            result = reconnect_watch.psql_fetch(None)()
        return result, patched

    def completed(self, stdout, code=0):
        return subprocess.CompletedProcess([], code, stdout, "xato")

    def test_timeout_missing_binary_and_failure_become_fetch_errors(self):
        for error in (subprocess.TimeoutExpired("psql", 30), FileNotFoundError("psql"), PermissionError("psql")):
            with self.assertRaises(reconnect_watch.FetchError):
                self.fetch(side_effect=error)
        with self.assertRaises(reconnect_watch.FetchError):
            self.fetch(return_value=self.completed("", 2))

    def test_malformed_lines_are_skipped_not_fatal(self):
        out = f"{DEVICE}|{stamp(1)}|{ROOM}\nxato qator\n{OTHER}|bu-vaqt-emas|{ROOM}\n{OTHER}|{stamp(2)}|\n\n"
        result, _ = self.fetch(return_value=self.completed(out))
        self.assertEqual(result, {DEVICE: (stamp(1), ROOM), OTHER: (stamp(2), "")})

    def test_connection_is_read_only(self):
        with unittest.mock.patch.dict(os.environ, {"PGOPTIONS": "-c statement_timeout=5000"}):
            _, patched = self.fetch(return_value=self.completed(""))
        options = patched.call_args.kwargs["env"]["PGOPTIONS"]
        self.assertIn("-c default_transaction_read_only=on", options)
        self.assertIn("statement_timeout=5000", options)


LESSON = "00000000-0000-4000-8000-0000000000e1"


class FakeWorld:
    """`watch` dunyosi: soxta soat (monotonic), undan `skew` s oldinda yuradigan baza soati, hub va sinov xabari.

    Barcha vaqtlar monotonic soniyada: beats {qurilma: [heartbeat]}, acks {qurilma: ack}, down (boshi, oxiri) healthz yiqiq."""

    def __init__(self, beats, acks=None, *, down=(None, None), enter_at=40, skew=0, members=None, accepts=True):
        self.beats, self.acks, self.down, self.enter_at, self.skew = beats, acks or {}, down, enter_at, skew
        self.rows = members if members is not None else [(ROOM, LESSON, device) for device in beats]
        self.accepts, self.sent_at, self.prepared, self.t = accepts, None, False, 0.0

    def db(self, seconds):
        return T0 + timedelta(seconds=seconds + self.skew)

    def monotonic(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds

    def members(self, rooms):
        return self.rows

    def poll(self, lessons, since):
        beats = {d: self.db(max(x for x in times if x <= self.t))
                 for d, times in self.beats.items() if any(x <= self.t for x in times)}
        sent = self.sent_at is not None and self.accepts
        acks = {d: self.db(at) for d, at in self.acks.items() if sent and at <= self.t}
        return reconnect_watch.Snapshot(self.db(self.t), beats, acks, {LESSON} if sent else set())

    def healthz(self):
        begin, end = self.down
        return begin is None or not begin <= self.t < end

    def wait_enter(self):
        self.t = max(self.t, self.enter_at)

    def probe_prepare(self, lessons, retry_seconds):
        self.prepared = True

    def probe_send(self):
        self.sent_at = self.t

    def probe_close(self):
        return None


def steady(*after, until=30):
    """Uzilishgacha har 10 s da heartbeat, keyin berilgan vaqtlar."""
    return [*range(1, until, 10), *after]


class WatchTest(unittest.TestCase):
    def watch(self, world, *, mark="enter", scope="room", rooms=(ROOM,), outage="switch-port"):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        base = Path(scratch.name).resolve()
        (base / "rooms.txt").write_text("\n".join(rooms) + "\n", encoding="utf-8")
        (base / "clock.json").write_text(json.dumps({"maxOffsetMs": 0, "hosts": ["rehearsal-single-host"]}), encoding="utf-8")
        argv = ["watch", "--rooms", str(base / "rooms.txt"), "--mark", mark, "--ca", str(base / "ca.pem"), "--timeout", "60",
                "--scope", scope, "--probe", "unused", "--clock", str(base / "clock.json"), "--environment", "lab",
                "--protocol", "results/2026-12-22-f05-manual.md", "--hub", "h1", "--student", "s1", "--teacher", "t1",
                "--out", str(base / "out.json")]
        if outage is not None:
            argv += ["--conditions", json.dumps({"outage": outage})]
        self.stdout, self.stderr = io.StringIO(), io.StringIO()
        with unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(base)}), \
                contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(self.stderr):
            code = reconnect_watch.run(argv, world)
        out = base / "out.json"
        return code, json.loads(out.read_text(encoding="utf-8"))["steps"][0] if out.exists() else None

    def test_recovery_waits_for_probe_ack(self):
        code, step = self.watch(FakeWorld({DEVICE: steady(40.5)}, {DEVICE: 41.8}))
        self.assertEqual((code, step["id"], step["unit"], step["value"]), (0, "K05", "s", 1.8), self.stderr.getvalue())
        self.assertEqual((step["expected"], step["observed"], step["details"]["withinLimit"]), (1, 1, True))

    def test_never_returned_counted(self):
        world = FakeWorld({DEVICE: steady(40.5), OTHER: steady()}, {DEVICE: 41})
        code, step = self.watch(world)
        self.assertEqual(code, 1, self.stderr.getvalue())
        self.assertEqual((step["expected"], step["observed"], step["value"], step["status"]), (2, 1, 60, "partial"))
        self.assertEqual(step["details"]["notReturnedDevices"], [OTHER])
        self.assertEqual((step["details"]["returnedBy5s"], step["details"]["withinLimit"]), (1, False))

    def test_one_lost_device_of_forty_is_not_averaged_away(self):
        devices = [f"00000000-0000-4000-8000-{n:012d}" for n in range(40)]
        world = FakeWorld({d: steady(40.5) if d != devices[0] else steady() for d in devices}, {d: 41 for d in devices})
        code, step = self.watch(world)
        self.assertEqual((code, step["value"], step["expected"], step["observed"]), (1, 1.0, 40, 39))

    def test_heartbeat_or_ack_alone_is_not_recovery(self):
        world = FakeWorld({DEVICE: steady(40.5), OTHER: steady()}, {OTHER: 41})
        code, step = self.watch(world)
        self.assertEqual((code, step["observed"]), (1, 0))
        self.assertEqual((step["details"]["noHeartbeat"], step["details"]["noProbeAck"]), (1, 1))

    def test_recovery_after_the_timeout_is_not_counted(self):
        code, step = self.watch(FakeWorld({DEVICE: steady(100.25)}, {DEVICE: 100.25}))  # 60,25 s
        self.assertEqual((code, step["observed"], step["value"]), (1, 0, 60))

    def test_restore_time_from_db_clock(self):
        code, step = self.watch(FakeWorld({DEVICE: steady(40.5)}, {DEVICE: 41}, skew=1000))
        self.assertEqual((code, step["value"]), (0, 1.0), self.stderr.getvalue())
        self.assertEqual(step["details"]["restoredAt"], stamp(1040))

    def test_healthz_mark_starts_at_the_last_failed_request(self):
        # Hub 30..50 s yiqiq. Oxirgi muvaffaqiyatsiz so'rov 49,75 s da boshlangan: tiklanish shu paytdan (kechroq emas).
        world = FakeWorld({DEVICE: steady(50.5)}, {DEVICE: 51.75}, down=(30, 50), skew=1000)
        code, step = self.watch(world, mark="healthz:https://hub.test", scope="campus", outage="hub-restart")
        self.assertEqual((code, step["id"], step["value"]), (0, "K06", 2.0), self.stderr.getvalue())
        self.assertEqual(step["details"]["restoredAt"], stamp(1049.75))
        self.assertEqual(step["status"], "partial")

    def test_healthz_without_an_observed_outage_exits_2(self):
        world = FakeWorld({DEVICE: list(range(1, 700, 10))})
        code, step = self.watch(world, mark="healthz:https://hub.test")
        self.assertEqual((code, step, world.sent_at), (2, None, None))
        self.assertIn("uzilish ko'rinmadi", self.stderr.getvalue())

    def test_healthz_outage_shorter_than_the_silence_exits_2(self):
        # 0,5 s lik uzilish yoki 14 s: 10 s lik heartbeat jim qolganini hech narsa ko'rsatmaydi.
        for down in ((30, 30.5), (30, 44)):
            with self.subTest(down):
                world = FakeWorld({DEVICE: list(range(1, 100, 10))}, {DEVICE: 51}, down=down)
                code, step = self.watch(world, mark="healthz:https://hub.test", scope="campus", outage="hub-restart")
                self.assertEqual((code, step, world.sent_at), (2, None, None))
                self.assertIn("uzilish qisqa", self.stderr.getvalue())

    def test_only_the_defined_outage_gets_a_criteria_step(self):
        healthz = "healthz:https://hub.test"
        cases = [("room", "enter", "switch-port", "K05"), ("campus", healthz, "hub-restart", "K06"),
                 ("room", healthz, "hub-restart", "F05-room"), ("campus", healthz, "gateway", "F05-campus"),
                 ("room", "enter", "hub-restart", "F05-room"), ("campus", "enter", "hub-restart", "F05-campus"),
                 ("room", "enter", None, "F05-room"), ("campus", healthz, None, "F05-campus")]
        for scope, mark, outage, expected in cases:
            with self.subTest((scope, mark, outage)):
                world = FakeWorld({DEVICE: steady(50.5)}, {DEVICE: 51}, down=(30, 50), enter_at=50)
                code, step = self.watch(world, mark=mark, scope=scope, outage=outage)
                self.assertEqual((code, step["id"]), (0, expected), self.stderr.getvalue())
                self.assertIn(f"dalil qadami {expected}.", self.stdout.getvalue())  # operator uzishdan oldin ko'radi

    def test_campus_wide_db_outage_is_not_k06(self):
        rooms = [f"00000000-0000-4000-8000-{n:012d}" for n in range(100)]
        devices = [f"00000000-0000-4000-9000-{n:012d}" for n in range(100)]
        world = FakeWorld({d: steady(50.5) for d in devices}, {d: 51 for d in devices}, down=(30, 50),
                          members=[(room, LESSON, device) for room, device in zip(rooms, devices)])
        code, step = self.watch(world, mark="healthz:https://hub.test", scope="campus", rooms=rooms, outage="db")
        self.assertEqual((code, step["id"], step["observed"]), (0, "F05-campus", 100), self.stderr.getvalue())

    def test_enter_with_a_device_that_never_went_silent_exits_2(self):
        world = FakeWorld({DEVICE: steady(), OTHER: list(range(1, 100, 10))})
        code, step = self.watch(world)
        self.assertEqual((code, step, world.sent_at), (2, None, None))
        self.assertIn(OTHER, self.stderr.getvalue())

    def test_sparse_heartbeat_exits_2(self):
        world = FakeWorld({DEVICE: steady(), OTHER: [1, 40.5]})
        code, step = self.watch(world)
        self.assertEqual((code, step, world.sent_at), (2, None, None))
        self.assertIn("heartbeat yozuvi siyrak", self.stderr.getvalue())
        self.assertNotIn("TAYYOR", self.stdout.getvalue())  # operator uzilishni boshlamasdan to'xtaydi

    def test_no_active_lesson_exits_2(self):
        for members in ([(ROOM, "", "")], [(ROOM, LESSON, "")]):
            world = FakeWorld({}, members=members)
            code, step = self.watch(world)
            self.assertEqual((code, step, world.prepared), (2, None, False))

    def test_probe_never_accepted_while_devices_are_back_exits_2(self):
        code, step = self.watch(FakeWorld({DEVICE: steady(40.5)}, {DEVICE: 41}, accepts=False))
        self.assertEqual((code, step), (2, None))
        self.assertIn("sinov xabari", self.stderr.getvalue())

    def test_ack_before_restore_means_clocks_disagree(self):
        code, step = self.watch(FakeWorld({DEVICE: steady(40.5)}, {DEVICE: 39}))
        self.assertEqual((code, step), (2, None))



class RunbookTest(unittest.TestCase):
    """F05 runbook'idagi `watch` buyruqlari hujjat matnidan olinib, soxta dunyo bilan yurgiziladi."""

    def commands(self):
        text = (ROOT / "docs/poc/migration-f-load.md").read_text(encoding="utf-8")
        for block in re.findall(r"```sh\n(.*?)```", text[text.index("## F05 "):], re.S):
            for line in block.replace("\\\n", " ").splitlines():
                if "reconnect_watch.py watch" in line:
                    yield shlex.split(line.split("reconnect_watch.py ", 1)[1].rsplit(" < ", 1)[0])

    def test_documented_commands_run(self):
        commands = list(self.commands())
        self.assertEqual(sorted(argv[argv.index("--scope") + 1] for argv in commands), ["campus", "room"])
        for argv in commands:
            with self.subTest(argv[argv.index("--scope") + 1]), tempfile.TemporaryDirectory() as scratch:
                base = Path(scratch)
                (base / "rooms.txt").write_text(ROOM + "\n")
                (base / "chrony.json").write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-1", "driver-1"]}))
                swap = {"rooms.txt": str(base / "rooms.txt"), "chrony.json": str(base / "chrony.json")}
                for i, word in enumerate(argv):
                    word = word.replace("<sana>", "2026-12-22").replace("<versiya>", "1.0.0")
                    argv[i] = swap.get(word, word)
                argv[argv.index("--out") + 1] = str(base / "out.json")
                room = argv[argv.index("--scope") + 1] == "room"
                world = (FakeWorld({DEVICE: steady(40.5)}, {DEVICE: 41}) if room
                         else FakeWorld({DEVICE: steady(60.5)}, {DEVICE: 61}, down=(30, 60)))  # runbook: kamida 30 s
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
                    code = reconnect_watch.run(argv, world)
                self.assertIn(code, (0, 1), err.getvalue())
                step = json.loads((base / "out.json").read_text(encoding="utf-8"))["steps"][0]
                self.assertEqual(step["id"], "K05" if room else "K06")


if __name__ == "__main__":
    unittest.main()
