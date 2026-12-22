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


def netprobe_run(pc, room="101", sent=30000, lost=0, p95=0.6, minute=0, **extra):
    """NetProbe bitta PC fayli (netschool-netprobe/1)."""
    return {"schema": "netschool-netprobe/1", "pc": pc, "room": room, "target": "hub-1:7999",
            "startedAt": f"2026-12-21T05:{minute:02d}:00.000Z", "finishedAt": f"2026-12-21T05:{minute + 10:02d}:01.000Z",
            "rate": 50, "seconds": 600, "sent": sent, "received": sent - lost, "late": 0, "duplicates": 0,
            "reordered": 0, "sendErrors": 0, "rttMs": {"p95": p95}, **extra}


def rest_of_campus():
    """101-xonaga qo'shilsa 100 xona: anomaliya himoyasisiz K01/K07 `passed` bo'lardi (kam xona o'zi `partial`)."""
    return [netprobe_run(f"PC-{n}", room=str(n)) for n in range(102, 201)]


class FromNetprobeTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)

    def report(self, runs, *, expect=None, environment="campus", extra=(), window=("2026-12-20T00:00:00Z", "2026-12-23T00:00:00Z")):
        files = []
        for n, run in enumerate(runs):
            path = self.dir / f"netprobe-{n}-{len(list(self.dir.iterdir()))}.json"
            path.write_text(run if isinstance(run, str) else json.dumps(run))
            files.append(str(path))
        out = self.dir / f"out-{len(list(self.dir.iterdir()))}.json"
        done = subprocess.run(
            [sys.executable, str(ROOT / "scripts/migration/evidence.py"), "from-netprobe", *files,
             "--expect-pcs", str(len(runs) if expect is None else expect), "--environment", environment,
             "--protocol", PROTOCOL, "--hub", "1.0.0", "--student", "1.0.0", "--teacher", "1.0.0", "--out", str(out), *extra,
             *(("--from", window[0], "--to", window[1]) if window else ())],
            capture_output=True, text=True, env={**os.environ, "NETSCHOOL_LAB_EVIDENCE": str(self.dir)})
        data = json.loads(out.read_text()) if out.exists() else None
        return done, data, {s["id"]: s for s in data["steps"]} if data else {}

    def refused(self, runs, **options):
        done, data, _ = self.report(runs, **options)
        self.assertEqual(done.returncode, 2, done.stderr + done.stdout)
        self.assertIsNone(data)
        self.assertTrue(done.stderr.startswith("evidence: "), done.stderr)  # argparse xatosi emas

    def test_worst_pc_rtt_and_worst_room_loss(self):
        runs = [netprobe_run("PC-01", lost=3, p95=0.4), netprobe_run("PC-02", lost=9, p95=1.7),
                netprobe_run("PC-31", room="102", p95=0.9, minute=20)]
        done, data, steps = self.report(runs)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(data["conditions"]["devices"], ["PC-01", "PC-02", "PC-31"])
        self.assertEqual(data["date"], "2026-12-21")
        k01, k07 = steps["K01"], steps["K07"]
        self.assertEqual((k01["stat"], k01["unit"], k01["limit"], k01["value"], k01["status"]),
                         ("p95", "ms", 2, 1.7, "partial"))
        self.assertEqual((k07["stat"], k07["unit"], k07["limit"], k07["status"]), ("ratio", "%", 0.1, "partial"))
        self.assertAlmostEqual(k07["value"], 100 * 12 / 60000)  # 101-xona: (3 + 9) / 60 000, foizda
        self.assertEqual(k07["details"]["worstRoom"], "101")
        self.assertNotIn("expected", k07)

    def test_over_the_limit_is_failed_and_exits_1(self):
        done, _, steps = self.report([netprobe_run("PC-01", lost=31, p95=2.001)])
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertEqual((steps["K01"]["status"], steps["K07"]["status"]), ("failed", "failed"))

    def test_one_broken_pc_is_not_averaged_into_a_passing_room(self):
        runs = [netprobe_run(f"PC-{n:02d}") for n in range(1, 30)] + [netprobe_run("PC-30", lost=600)]
        done, _, steps = self.report(runs + rest_of_campus())
        self.assertLessEqual(steps["K07"]["value"], 0.1)  # xona: 600 / 900 000
        self.assertEqual((steps["K01"]["status"], steps["K07"]["status"]), ("partial", "partial"))
        self.assertEqual(steps["K07"]["details"]["pcsOverLossLimit"], ["PC-30"])
        self.assertEqual(done.returncode, 1)
        self.assertIn("PC-30", done.stderr)

    def test_reordering_keeps_the_steps_from_passing(self):
        done, _, steps = self.report([netprobe_run("PC-01", reordered=2), *rest_of_campus()])
        self.assertEqual(done.returncode, 1)
        self.assertEqual({s["status"] for s in steps.values()}, {"partial"})
        self.assertEqual(steps["K01"]["details"]["reordered"], 2)

    def test_incomplete_or_unmeasured_inputs_write_nothing(self):
        ok = netprobe_run("PC-01")
        cases = {
            "PC yetishmaydi": ([ok], dict(expect=2)),
            "bitta PC ikki marta": ([ok, netprobe_run("pc-01")], {}),
            "server javob bermadi": ([netprobe_run("PC-01", lost=30000)], {}),
            "erta tugagan": ([netprobe_run("PC-01", sent=12000)], {}),
            "qisqa yurish": ([{**netprobe_run("PC-01", sent=500), "seconds": 10}], {}),
            "eski fayl": ([ok, netprobe_run("PC-02", minute=30)], {}),
            "xona yo'q": ([netprobe_run("PC-01", room="")], {}),
            "target yo'q": ([netprobe_run("PC-01", target=None)], {}),
            "p95 yo'q": ([netprobe_run("PC-01", rttMs={})], {}),
            "bo'sh fayl": ([""], {}),
            "boshqa fayl": ([{"schema": "netschool-evidence/1"}], {}),
        }
        for name, (runs, options) in cases.items():
            with self.subTest(name):
                self.refused(runs, **options)

    def test_a_run_outside_the_video_window_writes_nothing(self):
        run = netprobe_run("PC-01")  # 05:00:00 .. 05:10:01
        for name, window in (("video oldin tugagan", ("2026-12-21T05:00:00Z", "2026-12-21T05:09:00Z")),
                             ("video keyin boshlangan", ("2026-12-21T05:01:00Z", "2026-12-21T05:20:00Z")),
                             ("mintaqasiz vaqt", ("2026-12-21T05:00:00", "2026-12-21T05:20:00")),
                             ("oyna berilmagan", None)):
            with self.subTest(name):
                self.refused([run], window=window)
        done, _, _ = self.report([run], window=("2026-12-21T05:00:20Z", "2026-12-21T05:09:50Z"))  # soat farqi 30 s gacha
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_lab_rehearsal_may_be_short_and_stays_partial(self):
        run = {**netprobe_run("PC-01", sent=500), "seconds": 10}
        done, data, steps = self.report([run], environment="lab", window=None)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual({s["status"] for s in steps.values()}, {"partial"})

    def test_only_a_full_campus_of_rooms_can_pass(self):
        runs = [netprobe_run(f"PC-{n:03d}", room=str(n)) for n in range(100)]
        done, _, steps = self.report(runs)
        self.assertEqual({s["status"] for s in steps.values()}, {"passed"}, done.stderr)
        done, _, steps = self.report(runs[:99])
        self.assertEqual((done.returncode, {s["status"] for s in steps.values()}), (0, {"partial"}), done.stderr)
        self.assertIn("99 ta xona", done.stderr)

    def test_a_loopback_target_is_not_physical_evidence(self):
        for target in ("localhost:7999", "LOCALHOST.:7999", "echo.localhost:7999", "127.0.0.1:7999", "127.1:7999", "0.0.0.0:7999", ":7999"):
            with self.subTest(target):
                self.refused([netprobe_run("PC-01", target=target)])
        done, _, steps = self.report([netprobe_run("PC-01"), netprobe_run("PC-02", target="10.0.0.5:7999")])
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(steps["K01"]["details"]["targets"], ["10.0.0.5:7999", "hub-1:7999"])
        done, _, _ = self.report([netprobe_run("PC-01", target="127.0.0.1:7999")], environment="lab", window=None)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_a_wave_stage_never_reads_as_the_full_campus_result(self):
        runs = [netprobe_run(f"PC-{n:03d}", room=str(n)) for n in range(100)]
        done, data, steps = self.report(runs, extra=["--stage", "G04"])
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual({s["status"] for s in steps.values()}, {"partial"})
        self.assertEqual(steps["K01"]["details"]["stage"], "G04")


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
