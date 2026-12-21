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

    def collect(self, host, text, *, code=0, fmt="chrony", expect=0, role="hub"):
        out = self.dir / f"{host}.json"
        run = clock_collect.run(["collect", "--host", host, "--role", role, "--command", self.stub(text, code),
                                 "--format", fmt, "--out", str(out)])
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
        self.assertEqual(clock_collect.run(["collect", "--host", "x", "--role", "hub", "--command", "bu-buyruq-yoq-12345", "--out", str(out)]), 2)
        self.assertFalse(out.exists())

    def test_merge_needs_two_distinct_hosts_and_takes_the_maximum(self):
        a = self.collect("hub-1-start", CHRONY)
        b = self.collect("driver-1-end", CHRONY.replace("+0.000000123", "+0.000400000"), role="driver")
        merged = self.dir / "chrony.json"
        paths = [str(self.dir / "hub-1-start.json"), str(self.dir / "driver-1-end.json")]
        self.assertEqual(clock_collect.run(["merge", *paths, "--out", str(merged)]), 0)
        data = json.loads(merged.read_text())
        self.assertEqual(data["hosts"], ["hub-1-start", "driver-1-end"])
        self.assertAlmostEqual(data["maxOffsetMs"], 0.4, places=6)
        self.assertEqual((a["host"], b["host"]), ("hub-1-start", "driver-1-end"))
        self.assertEqual(clock_collect.run(["merge", paths[0], "--out", str(self.dir / "one.json")]), 2)
        self.assertEqual(clock_collect.run(["merge", paths[0], paths[0], "--out", str(self.dir / "dup.json")]), 2)

    def test_merge_needs_the_hub_and_the_driver(self):
        self.collect("hub-1-start", CHRONY)
        self.collect("hub-1-end", CHRONY)
        self.collect("pc-1", CHRONY, role="pc")
        self.collect("driver-1", CHRONY, role="driver")
        names = {name: str(self.dir / f"{name}.json") for name in ("hub-1-start", "hub-1-end", "pc-1", "driver-1")}
        # Drayver yo'q: hub va PC yetmaydi. Hub yo'q: drayver va PC yetmaydi.
        self.assertEqual(clock_collect.run(["merge", names["hub-1-start"], names["pc-1"], "--out", str(self.dir / "a.json")]), 2)
        self.assertEqual(clock_collect.run(["merge", names["driver-1"], names["pc-1"], "--out", str(self.dir / "b.json")]), 2)
        self.assertEqual(clock_collect.run(["merge", names["hub-1-start"], names["hub-1-end"], names["driver-1"],
                                            "--out", str(self.dir / "c.json")]), 0)
        self.assertFalse((self.dir / "a.json").exists() or (self.dir / "b.json").exists())

    def test_merge_refuses_a_file_without_a_role(self):
        self.collect("hub-1", CHRONY)
        self.collect("driver-1", CHRONY, role="driver")
        legacy = self.dir / "driver-1.json"
        data = json.loads(legacy.read_text())
        del data["role"]
        legacy.write_text(json.dumps(data))
        self.assertEqual(clock_collect.run(["merge", str(self.dir / "hub-1.json"), str(legacy), "--out", str(self.dir / "d.json")]), 2)

    def test_collect_needs_a_role(self):
        with self.assertRaises(SystemExit):
            clock_collect.run(["collect", "--host", "h", "--command", self.stub(CHRONY), "--out", str(self.dir / "h.json")])


if __name__ == "__main__":
    unittest.main()
