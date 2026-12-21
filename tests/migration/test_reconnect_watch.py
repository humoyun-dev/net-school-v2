import csv
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import reconnect_watch  # noqa: E402

T0 = datetime(2026, 12, 20, 9, 0, 0, tzinfo=timezone.utc)
DEVICE, OTHER = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"


def stamp(seconds):
    return reconnect_watch.iso(T0 + timedelta(seconds=seconds))


class RecordTest(unittest.TestCase):
    def record(self, polls, *, interval=5, times=None):
        """polls: har so'rovda fetch() qaytaradigan {qurilma: heartbeat} yoki None (psql yiqildi)."""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        out = Path(scratch.name) / "log.csv"
        queue = iter(polls)
        clock = iter(times if times is not None else [T0.timestamp() + i * interval for i in range(len(polls))])

        def fetch():
            rows = next(queue)
            if rows is None:
                raise reconnect_watch.FetchError("psql failed")
            return rows

        reconnect_watch.record(fetch, out, interval=interval, clock=lambda: next(clock), sleep=lambda _: None,
                               max_polls=len(polls))
        with out.open(encoding="utf-8") as handle:
            return list(csv.reader(handle))

    def test_record_writes_only_changes(self):
        rows = self.record([{DEVICE: stamp(-3), OTHER: stamp(-2)}, {DEVICE: stamp(-3), OTHER: stamp(-2)},
                            {DEVICE: stamp(7), OTHER: stamp(-2)}, {DEVICE: stamp(7), OTHER: stamp(8)}])
        self.assertEqual(rows[0], ["device_id", "heartbeat_at", "polled_at"])
        beats = [r[:2] for r in rows[1:] if not r[0].startswith("#")]
        self.assertEqual(beats, [[DEVICE, stamp(-3)], [OTHER, stamp(-2)], [DEVICE, stamp(7)], [OTHER, stamp(8)]])
        self.assertEqual([r[0] for r in rows if r[0].startswith("#")], ["#start", "#end", "#gaps"])
        self.assertEqual(rows[-1][1], "")  # Uzilish yo'q.
        self.assertEqual(rows[1], ["#start", "", stamp(0)])
        self.assertEqual([r for r in rows if r[0] == "#end"], [["#end", "", stamp(15)]])

    def test_record_marks_gaps(self):
        # 3-so'rov 5 s emas, 40 s dan keyin keldi; so'rovlar orasida psql yiqilsa ham uzilish sanaladi.
        rows = self.record([{DEVICE: stamp(0)}, {DEVICE: stamp(5)}, None, {DEVICE: stamp(40)}], times=[
            T0.timestamp(), T0.timestamp() + 5, T0.timestamp() + 20, T0.timestamp() + 45])
        gaps = rows[-1]
        self.assertEqual(gaps[0], "#gaps")
        self.assertEqual(gaps[1], f"{stamp(5)}/{stamp(45)}")
        self.assertEqual(rows[-2][0], "#end")

    def test_gap_of_exactly_fifteen_seconds_is_not_a_gap(self):
        rows = self.record([{DEVICE: stamp(0)}, {DEVICE: stamp(15)}], times=[T0.timestamp(), T0.timestamp() + 15])
        self.assertEqual(rows[-1], ["#gaps", "", ""])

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


if __name__ == "__main__":
    unittest.main()
