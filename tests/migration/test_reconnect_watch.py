import csv
import os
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
        self.assertEqual([r[0] for r in rows[1:] if r[0].startswith("#")], ["#start", "#end", "#gaps"])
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


if __name__ == "__main__":
    unittest.main()
