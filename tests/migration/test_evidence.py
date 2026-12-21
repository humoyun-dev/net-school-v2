import json
import os
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import evidence  # noqa: E402

RELEASE = {"hub": "1.0.0", "student": "1.0.0", "teacher": "1.0.0"}
PROTOCOL = "results/2026-12-21-x-manual.md"


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab")})
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, name, step, environment="campus", **extra):
        path = self.dir / name
        evidence.write(path, environment=environment, release=RELEASE, conditions={},
                       protocol=PROTOCOL, steps=[step], **extra)
        return json.loads(path.read_text())

    def test_percentile_is_ceil_rank(self):
        self.assertEqual(evidence.percentile(range(1, 101), 0.95), 95)
        self.assertEqual(evidence.percentile(range(1, 21), 0.95), 19)
        self.assertEqual(evidence.percentile([3, 1, 2], 1.0), 3)
        with self.assertRaises(ValueError):
            evidence.percentile([], 0.95)

    def test_unknown_environment_is_rejected(self):
        with self.assertRaises(ValueError):
            self.write("a.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"), environment="mac")

    def test_existing_file_is_never_overwritten(self):
        step = dict(id="K02", stat="p95", value=1, limit=50, unit="ms")
        self.write("a.json", step)
        with self.assertRaises(FileExistsError):
            self.write("a.json", step)

    def test_status_follows_the_limit_and_the_expected_count(self):
        data = self.write("a.json", dict(id="K02", stat="p95", value=50, limit=50, unit="ms"))
        self.assertEqual(data["schema"], "netschool-evidence/1")
        self.assertIn("date", data)
        self.assertEqual(data["steps"][0]["status"], "passed")
        over = self.write("b.json", dict(id="K02", stat="p95", value=51, limit=50, unit="ms"))
        self.assertEqual(over["steps"][0]["status"], "failed")
        gap = self.write("c.json", dict(id="K10", stat="count", value=0, limit=0, unit="ta",
                                        expected=30, observed=29))
        self.assertEqual(gap["steps"][0]["status"], "failed")
        full = self.write("d.json", dict(id="K10", stat="count", value=0, limit=0, unit="ta",
                                         expected=30, observed=30))
        self.assertEqual(full["steps"][0]["status"], "passed")
        missing = self.write("e.json", dict(id="K02", stat="p95", value=None, limit=50, unit="ms"))
        self.assertEqual(missing["steps"][0]["status"], "failed")

    def test_input_status_cannot_force_passed(self):
        data = self.write("a.json", dict(id="K02", status="passed", stat="p95", value=99, limit=50, unit="ms"))
        self.assertEqual(data["steps"][0]["status"], "failed")

    def test_lab_is_always_partial_and_stays_out_of_results(self):
        lab = Path(os.environ["NETSCHOOL_LAB_EVIDENCE"]) / "k02.json"
        evidence.write(lab, environment="lab", release=RELEASE, conditions={}, protocol=PROTOCOL,
                       steps=[dict(id="K02", stat="p95", value=10, limit=50, unit="ms")])
        step = json.loads(lab.read_text())["steps"][0]
        self.assertEqual(step["status"], "partial")
        self.assertIs(step["details"]["withinLimit"], True)
        for bad in (ROOT / "docs/poc/results/x.json", self.dir / "elsewhere.json"):
            with self.assertRaises(ValueError):
                evidence.write(bad, environment="lab", release=RELEASE, conditions={}, protocol=PROTOCOL,
                               steps=[dict(id="K02", stat="p95", value=10, limit=50, unit="ms")])
            self.assertFalse(bad.exists())

    def test_release_and_protocol_are_required_shapes(self):
        step = dict(id="K02", stat="p95", value=1, limit=50, unit="ms")
        with self.assertRaises(ValueError):
            evidence.write(self.dir / "a.json", environment="campus", release={"hub": "1"}, conditions={},
                           protocol=PROTOCOL, steps=[step])
        with self.assertRaises(ValueError):
            evidence.write(self.dir / "b.json", environment="campus", release=RELEASE, conditions={},
                           protocol="/etc/passwd", steps=[step])

    def test_clock_sync_is_recorded(self):
        data = self.write("a.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"),
                          clock_sync={"maxOffsetMs": 0.4, "hosts": ["a", "b"]})
        self.assertEqual(data["clockSync"]["maxOffsetMs"], 0.4)


class FromVitestTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        (self.dir / "scenarios.txt").write_text("# izoh\napps/a.e2e.ts\ntests/b.e2e.ts\n")

    def run_cli(self, files):
        vitest = self.dir / "vitest.json"
        vitest.write_text(json.dumps({"testResults": files}))
        out = self.dir / "out.json"
        run = subprocess.run(
            [sys.executable, ROOT / "scripts/migration/evidence.py", "from-vitest", vitest,
             "--scenarios", self.dir / "scenarios.txt", "--out", out, "--environment", "release",
             "--hub", "1", "--student", "1", "--teacher", "1", "--protocol", PROTOCOL],
            capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(run.returncode, 0, run.stderr)
        return json.loads(out.read_text())["steps"][0]

    @staticmethod
    def suite(name, *statuses):
        return {"name": f"/repo/{name}", "assertionResults": [{"status": s} for s in statuses]}

    def test_all_listed_passed(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts", "passed"), self.suite("tests/b.e2e.ts", "passed", "passed"),
                             self.suite("other.test.ts", "failed")])
        self.assertEqual((step["id"], step["value"], step["limit"], step["status"]), ("M17", 0, 0, "passed"))

    def test_listed_file_without_result_counts_as_one(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts", "passed")])
        self.assertEqual((step["value"], step["status"]), (1, "failed"))

    def test_failed_and_skipped_assertions_count(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts", "failed", "skipped"), self.suite("tests/b.e2e.ts", "passed")])
        self.assertEqual(step["value"], 2)

    def test_suite_without_assertions_is_a_failure(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts"), self.suite("tests/b.e2e.ts", "passed")])
        self.assertEqual(step["value"], 1)


if __name__ == "__main__":
    unittest.main()
