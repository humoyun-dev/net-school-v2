import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import clock_collect  # noqa: E402

CHRONY = """Reference ID    : C0A80001 (hub-1)
Stratum         : 3
System time     : 0.000012345 seconds slow of NTP time
Last offset     : +0.000000123 seconds
RMS offset      : 0.000000456 seconds
Leap status     : Normal
"""


class ClockCollectTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)

    def stub(self, text, code=0):
        script = self.dir / "stub.py"
        script.write_text(f"import sys\nsys.stdout.write({text!r})\nsys.exit({code})\n", encoding="utf-8")
        return f"{sys.executable} {script}"

    def collect(self, host, text, *, code=0, fmt="chrony", expect=0):
        out = self.dir / f"{host}.json"
        run = clock_collect.run(["collect", "--host", host, "--command", self.stub(text, code), "--format", fmt, "--out", str(out)])
        self.assertEqual(run, expect)
        return json.loads(out.read_text()) if expect == 0 else out

    def test_chrony_takes_the_larger_of_system_time_and_last_offset(self):
        data = self.collect("hub-1", CHRONY)
        self.assertEqual(data["host"], "hub-1")
        self.assertAlmostEqual(data["maxOffsetMs"], 0.012345, places=6)

    def test_ntpq_offset_is_milliseconds(self):
        data = self.collect("pc-1", "associd=0 status=0615\noffset=-0.431, frequency=1.2\n", fmt="ntpq")
        self.assertAlmostEqual(data["maxOffsetMs"], 0.431, places=6)

    def test_fails_closed(self):
        for text, code in ((CHRONY.replace("Normal", "Not synchronised"), 0), ("hech narsa tushunarli emas\n", 0), (CHRONY, 1), ("", 0)):
            self.assertFalse(self.collect("bad", text, code=code, expect=2).exists())
        out = self.dir / "yoq.json"
        self.assertEqual(clock_collect.run(["collect", "--host", "x", "--command", "bu-buyruq-yoq-12345", "--out", str(out)]), 2)
        self.assertFalse(out.exists())

    def test_merge_needs_two_distinct_hosts_and_takes_the_maximum(self):
        a, b = self.collect("hub-1", CHRONY), self.collect("pc-1", CHRONY.replace("+0.000000123", "+0.000400000"))
        merged = self.dir / "chrony.json"
        paths = [str(self.dir / "hub-1.json"), str(self.dir / "pc-1.json")]
        self.assertEqual(clock_collect.run(["merge", *paths, "--out", str(merged)]), 0)
        data = json.loads(merged.read_text())
        self.assertEqual(data["hosts"], ["hub-1", "pc-1"])
        self.assertAlmostEqual(data["maxOffsetMs"], 0.4, places=6)
        self.assertEqual((a["host"], b["host"]), ("hub-1", "pc-1"))
        self.assertEqual(clock_collect.run(["merge", paths[0], "--out", str(self.dir / "one.json")]), 2)
        self.assertEqual(clock_collect.run(["merge", paths[0], paths[0], "--out", str(self.dir / "dup.json")]), 2)


if __name__ == "__main__":
    unittest.main()
