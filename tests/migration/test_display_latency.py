import runpy
import unittest
from fractions import Fraction
from pathlib import Path

summarize = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/migration/display-latency.py"))["summarize"]


def sample(pc, marker, source, dest):
    return dict(pc=str(pc), marker=str(marker), source_frame=str(source),
                display_frame="" if dest is None else str(dest))


class DisplayLatencyTest(unittest.TestCase):
    def test_percentile_by_receiver_and_missing(self):
        rows = [sample(1, i, i * 240, i * 240 + (36 if i < 20 else 50)) for i in range(1, 21)]
        rows += [sample(2, i, i * 240, None) for i in range(1, 21)]
        result = summarize(rows, Fraction(240), 20, 2)["receivers"]
        self.assertEqual(result[0], dict(pc=1, seen=20, missing=0, p95_ms=150, p95_lower_ms=145.83,
                                         p95_upper_ms=154.17, max_ms=208.33, within_150ms=None))
        self.assertEqual(result[1], dict(pc=2, seen=0, missing=20, p95_ms=None, p95_lower_ms=None,
                                         p95_upper_ms=None, max_ms=None, within_150ms=None))

    def test_fractional_camera_and_partial_observations(self):
        rows = [sample(1, 1, 0, 5), sample(1, 2, 60, None)]
        result = summarize(rows, Fraction(30000, 1001), 2, 1)["receivers"][0]
        self.assertEqual(result["p95_ms"], 166.83)
        self.assertIsNone(result["within_150ms"])
        self.assertEqual((result["p95_lower_ms"], result["p95_upper_ms"]), (133.46, 200.2))
        self.assertIsNone(summarize(rows[:1], Fraction(30000, 1001), 1, 1)["receivers"][0]["within_150ms"])

    def test_camera_resolution_at_limit(self):
        for frames, verdict in [(0, True), (35, True), (36, None), (37, None), (38, False)]:
            with self.subTest(frames=frames):
                row = sample(1, 1, 100, 100 + frames)
                pc = summarize([row], Fraction(240), 1, 1)["receivers"][0]
                self.assertIs(pc["within_150ms"], verdict)
                self.assertGreaterEqual(pc["p95_lower_ms"], 0)
        # Yuqori chegara 150 ms dan juda oz oshganida yaxlitlash mezonni o‘zgartirmaydi.
        pc = summarize([sample(1, 1, 100, 135)], Fraction(239999, 1000), 1, 1)["receivers"][0]
        self.assertEqual(pc["p95_upper_ms"], 150.01)
        self.assertIsNone(pc["within_150ms"])

    def test_measured_receiver_in_loaded_classroom(self):
        row = sample(1, 1, 10, 18)
        result = summarize([row], Fraction(240), 1, 1, active_receivers=30, profile="1080p/30")
        self.assertEqual((result["active_receivers"], result["profile"], len(result["receivers"])),
                         (30, "1080p/30", 1))
        self.assertIsNone(summarize([row], Fraction(240), 1, 1)["active_receivers"])
        for measured, active in [(2, 1), (1, 31)]:
            with self.subTest(measured=measured, active=active), self.assertRaises(ValueError):
                summarize([], Fraction(240), 1, measured, active_receivers=active)

    def test_incomplete_duplicate_and_invalid_indices(self):
        row = sample(1, 1, 10, 20)
        for rows in [[row], [row, row], [row, sample(2, 2, 30, 31)], [row, sample(1, 2, 22, 21)],
                     [row, sample(1, 2, 12, 18)], [row, sample(1, 2, 10, 21)], [dict(row, display_frame=None)]]:
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                summarize(rows, Fraction(240), 2, 1)


if __name__ == "__main__":
    unittest.main()
