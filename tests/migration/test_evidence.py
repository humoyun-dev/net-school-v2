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
CONDITIONS = {"devices": ["PC-01"]}
CLOCK = {"maxOffsetMs": 0.4, "hosts": ["hub-1", "pc-1"]}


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
        kwargs = dict(environment=environment, release=RELEASE, conditions=dict(CONDITIONS),
                      protocol=PROTOCOL, steps=[step], clock_sync=dict(CLOCK))
        kwargs.update(extra)
        evidence.write(path, **kwargs)
        return json.loads(path.read_text())

    def rejected(self, **extra):
        step = extra.pop("step", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"))
        with self.assertRaises(ValueError):
            self.write("bad.json", step, **extra)
        self.assertFalse((self.dir / "bad.json").exists())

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
                       steps=[dict(id="K02", stat="p95", value=10, limit=50, unit="ms")], clock_sync=CLOCK)
        step = json.loads(lab.read_text())["steps"][0]
        self.assertEqual(step["status"], "partial")
        self.assertIs(step["details"]["withinLimit"], True)
        for bad in (ROOT / "docs/poc/results/x.json", ROOT / "docs/poc/RESULTS/x.json",
                    ROOT / "docs/poc/results/sub/../x.json", self.dir / "elsewhere.json"):
            with self.assertRaises(ValueError):
                evidence.write(bad, environment="lab", release=RELEASE, conditions={}, protocol=PROTOCOL,
                               steps=[dict(id="K02", stat="p95", value=10, limit=50, unit="ms")], clock_sync=CLOCK)
            self.assertFalse(bad.exists())

    def test_release_and_protocol_are_required_shapes(self):
        step = dict(id="K02", stat="p95", value=1, limit=50, unit="ms")
        with self.assertRaises(ValueError):
            evidence.write(self.dir / "a.json", environment="campus", release={"hub": "1"}, conditions=CONDITIONS,
                           protocol=PROTOCOL, steps=[step], clock_sync=CLOCK)
        with self.assertRaises(ValueError):
            evidence.write(self.dir / "b.json", environment="campus", release=RELEASE, conditions=CONDITIONS,
                           protocol="/etc/passwd", steps=[step], clock_sync=CLOCK)

    def test_clock_sync_is_recorded(self):
        data = self.write("a.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"),
                          clock_sync={"maxOffsetMs": 0.4, "hosts": ["a", "b"]})
        self.assertEqual(data["clockSync"]["maxOffsetMs"], 0.4)

    def test_expected_count_is_mandatory_for_message_counters(self):
        for case in ({}, dict(expected=None, observed=None), dict(expected=0, observed=0),
                     dict(expected=30, observed=None), dict(expected=30, observed=31)):
            for k in ("K10", "K11", "K12"):
                data = self.write(f"{k}-{len(str(case))}.json", dict(id=k, stat="count", value=0, limit=0, unit="ta", **case))
                self.assertEqual(data["steps"][0]["status"], "failed", (k, case))
        # Boshqa qadamda ham null/null o'tmaydi.
        data = self.write("n.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms", expected=None, observed=None))
        self.assertEqual(data["steps"][0]["status"], "failed")

    def test_negative_value_fails(self):
        data = self.write("a.json", dict(id="K02", stat="p95", value=-1, limit=50, unit="ms"))
        self.assertEqual(data["steps"][0]["status"], "failed")

    def test_date_must_be_a_real_past_calendar_date(self):
        for bad in ("YYYY-MM-DD", "2026-02-30", "2026-1-5", "2999-01-01", "", "21.12.2026"):
            self.rejected(date=bad)
        self.assertEqual(self.write("ok.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"),
                                    date="2026-12-21")["date"], "2026-12-21")

    def test_release_must_be_real_versions(self):
        for bad in ({"hub": "", "student": "1", "teacher": "1"}, {"hub": "TODO", "student": "1", "teacher": "1"},
                    {"hub": "1", "student": "tbd", "teacher": "1"}, {"hub": "1", "student": "1", "teacher": "x"},
                    {"hub": "1", "student": "1", "teacher": "1", "extra": "1"}):
            self.rejected(release=bad)

    def test_physical_environments_need_a_hardware_id(self):
        for conditions in ({}, {"devices": []}, {"devices": [""]}, {"hosts": "PC-01"}, [], {"devices": None}):
            self.rejected(conditions=conditions)
        self.write("h.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms"), conditions={"hosts": ["srv-1"]})
        self.write("b.json", dict(id="M15", stat="count", value=0, limit=0, unit="ta"),
                   environment="clean-build", conditions={})

    def test_conditions_must_be_a_plain_object(self):
        self.rejected(environment="release", conditions=["devices"])

    def test_clock_sync_shape_is_validated(self):
        for clock in ({"maxOffsetMs": -0.1, "hosts": ["a"]}, {"maxOffsetMs": 0.1, "hosts": []},
                      {"maxOffsetMs": 0.1}, {"maxOffsetMs": None, "hosts": ["a"]}, {"maxOffsetMs": 0.1, "hosts": [""]},
                      {"maxOffsetMs": True, "hosts": ["a"]}, None):
            self.rejected(clock_sync=clock)

    def test_lab_markers_are_rejected_for_real_environments(self):
        for conditions in ({"devices": ["MacBook-Pro"]}, {"devices": ["PC-01"], "note": "Wine 9"},
                           {"hosts": ["nswine"]}, {"devices": ["PC-01"], "os": "Darwin"}):
            self.rejected(conditions=conditions)
        self.rejected(clock_sync={"maxOffsetMs": 0.1, "hosts": ["macbook.local"]})

    def test_withinlimit_marker_is_never_accepted_from_input(self):
        self.rejected(step=dict(id="K02", stat="p95", value=1, limit=50, unit="ms", details={"withinLimit": True}))
        data = self.write("ok.json", dict(id="K02", stat="p95", value=1, limit=50, unit="ms", details=None))
        self.assertEqual(data["steps"][0]["status"], "passed")

    def test_protocol_path_cannot_climb(self):
        self.rejected(protocol="results/../secrets-manual.md")

    def test_lab_details_none_is_handled(self):
        lab = Path(os.environ["NETSCHOOL_LAB_EVIDENCE"]) / "d.json"
        evidence.write(lab, environment="lab", release=RELEASE, conditions={}, protocol=PROTOCOL, clock_sync=CLOCK,
                       steps=[dict(id="K02", stat="p95", value=1, limit=50, unit="ms", details=None)])
        self.assertIs(json.loads(lab.read_text())["steps"][0]["details"]["withinLimit"], True)

    def test_clock_sync_is_required_for_latency_steps(self):
        self.rejected(clock_sync=None, step=dict(id="K03", stat="p95", value=1, limit=250, unit="ms"))
        self.write("k8.json", dict(id="K08", stat="p95", value=1, limit=70, unit="%"), clock_sync=None)


class FromVitestTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        (self.dir / "scenarios.txt").write_text("# izoh\napps/a.e2e.ts\ntests/b.e2e.ts\n")

    def run_cli(self, files, expect=0, raw=False):
        vitest = self.dir / "vitest.json"
        vitest.write_text(json.dumps(files if raw else {"testResults": files}))
        out = self.dir / "out.json"
        out.unlink(missing_ok=True)
        run = subprocess.run(
            [sys.executable, ROOT / "scripts/migration/evidence.py", "from-vitest", vitest,
             "--scenarios", self.dir / "scenarios.txt", "--out", out, "--environment", "release",
             "--hub", "1", "--student", "1", "--teacher", "1", "--protocol", PROTOCOL],
            capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(run.returncode, expect, run.stderr)
        return json.loads(out.read_text())["steps"][0] if expect == 0 else run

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

    def test_expected_and_observed_are_recorded(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts", "passed")])
        self.assertEqual((step["expected"], step["observed"]), (2, 1))
        step = self.run_cli([self.suite("apps/a.e2e.ts", "passed"), self.suite("tests/b.e2e.ts", "passed")])
        self.assertEqual((step["expected"], step["observed"], step["status"]), (2, 2, "passed"))

    def test_empty_scenarios_list_exits_2(self):
        (self.dir / "scenarios.txt").write_text("# faqat izoh\n\n")
        run = self.run_cli([self.suite("apps/a.e2e.ts", "passed")], expect=2)
        self.assertFalse((self.dir / "out.json").exists())
        self.assertIn("evidence:", run.stderr)

    def test_non_object_vitest_json_exits_2(self):
        run = self.run_cli([1, 2], expect=2, raw=True)
        self.assertNotIn("Traceback", run.stderr)

    def test_suite_without_assertions_is_a_failure(self):
        step = self.run_cli([self.suite("apps/a.e2e.ts"), self.suite("tests/b.e2e.ts", "passed")])
        self.assertEqual(step["value"], 1)


class MandatoryScenariosDriftTest(unittest.TestCase):
    """mandatory-scenarios.txt repodagi e2e fayllar bilan mos: yangi fayl ro'yxatsiz yoki o'chirilgan fayl ro'yxatda qolmasin."""

    GLOBS = ("apps/api/test/migration/**/*.e2e.ts", "tests/e2e/**/*.e2e.ts", "apps/web/e2e/**/*.e2e.ts")

    def test_list_matches_the_repository(self):
        listed = {line.strip() for line in (ROOT / "tests/migration/mandatory-scenarios.txt").read_text().splitlines()
                  if line.strip() and not line.startswith("#")}
        # e01-*.e2e.ts audit kamchiliklari tekshiruvi: ataylab ochiq bandlar uchun yiqiladi, M17 ga kirmaydi (txt sarlavhasiga qarang).
        found = {str(p.relative_to(ROOT)) for g in self.GLOBS for p in ROOT.glob(g)
                 if "node_modules" not in p.parts and not p.name.startswith("e01-")}
        self.assertEqual(sorted(found - listed), [], "ro'yxatda yo'q e2e fayllar")
        self.assertEqual(sorted(listed - found), [], "ro'yxatda bor, lekin repoda yo'q fayllar")

    def test_header_documents_the_excluded_electron_suites(self):
        head = (ROOT / "tests/migration/mandatory-scenarios.txt").read_text().split("\n\n")[0]
        self.assertIn("apps/companion/e2e", head)
        self.assertIn("apps/desktop/e2e", head)


if __name__ == "__main__":
    unittest.main()
