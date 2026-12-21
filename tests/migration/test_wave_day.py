import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts/migration/wave-day.sh"
TEMPLATE = REPO / "docs/poc/templates/g-wave-day.md"
BANNER = "TARQATISH TO'XTATILSIN"
ROOM_A, ROOM_B = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"
CAMPUS_FLAGS = ["--wave", "--rooms-file", "--heartbeats", "--sends", "--scope", "--clock", "--environment",
                "--protocol", "--conditions", "--out", "--date", "--hub", "--student", "--teacher"]
HOST_FLAGS = ["--server", "--central", "--environment", "--protocol", "--conditions", "--clock", "--out", "--date",
              "--hub", "--student", "--teacher"]

# campus_report.py / sample_host.py bu yerda soxta: wave-day.sh faqat ularning `--help` shartnomasi va chiqish kodiga tayanadi.
CAMPUS_STUB = '''import json, sys
from pathlib import Path
tree = Path(__file__).resolve().parents[2]
cfg = json.loads((tree / "stub.json").read_text())["campus"]
argv = sys.argv[1:]
if "--help" in argv:
    print(" ".join(cfg["help"]))
    sys.exit(0)
with (tree / "calls.log").open("a") as log:
    log.write("campus_report " + json.dumps(argv) + "\\n")
steps = [{"id": k, "status": "passed", "stat": "count", "value": v[0], "limit": 0, "unit": "ta",
          "expected": v[1], "observed": v[2]} for k, v in cfg["steps"].items()]
doc = {"schema": "netschool-evidence/1", "environment": argv[argv.index("--environment") + 1], "steps": steps}
if "stop" in cfg:
    doc["stop"] = cfg["stop"]
out = Path(argv[argv.index("--out") + 1])
if cfg.get("write", True):
    out.write_text(json.dumps(doc))
    out.with_name(out.stem + "-rooms.csv").write_text("room_id\\n")
print(out)
sys.exit(cfg["rc"])
'''
HOST_STUB = '''import json, sys
from pathlib import Path
tree = Path(__file__).resolve().parents[2]
cfg = json.loads((tree / "stub.json").read_text())["host"]
argv = sys.argv[1:]
if "--help" in argv:
    print(" ".join(cfg["help"]))
    sys.exit(0)
with (tree / "calls.log").open("a") as log:
    log.write("sample_host " + json.dumps(argv) + "\\n")
out = Path(argv[argv.index("--out") + 1])
out.write_text(json.dumps({"schema": "netschool-evidence/1", "environment": argv[argv.index("--environment") + 1],
                           "steps": [{"id": "K08", "status": "passed", "stat": "p95", "value": 40, "limit": 70, "unit": "%"}]}))
print(out)
sys.exit(cfg["rc"])
'''
PSQL_STUB = '''#!/usr/bin/env bash
echo "psql $* PGOPTIONS=${PGOPTIONS:-} PGSSLMODE=${PGSSLMODE:-}" >> "$STUB_TREE/calls.log"
echo "DETAIL: Key (device_id)=(leaked-device-detail) is secret" >&2
[ "${STUB_PSQL_RC:-0}" = 0 ] || exit "$STUB_PSQL_RC"
echo "kind,room_id"
'''
CLEAN = {"K10": [0, 60, 60], "K11": [0, 60, 60], "K12": [0, 60, 60]}


class WaveDayTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.tree = Path(scratch.name).resolve() / "repo"
        self.work = Path(scratch.name).resolve() / "work"  # repodan tashqari: jurnallar va lab katalogi
        mig = self.tree / "scripts/migration"
        mig.mkdir(parents=True)
        (self.tree / "docs/poc/templates").mkdir(parents=True)
        (self.tree / "docs/poc/results").mkdir(parents=True)
        (self.tree / "bin").mkdir()
        self.lab, self.journal = self.work / "lab", self.work / "journal"
        self.lab.mkdir(parents=True)
        self.journal.mkdir()
        self.script = mig / "wave-day.sh"
        self.script.write_text(SCRIPT.read_text(encoding="utf-8"), encoding="utf-8")
        (mig / "campus_report.py").write_text(CAMPUS_STUB)
        (mig / "sample_host.py").write_text(HOST_STUB)
        (mig / "campus-report.sql").write_text("-- soxta\n")
        (mig / "legacy-report.sql").write_text("-- soxta\n")
        (self.tree / "docs/poc/templates/g-wave-day.md").write_text(TEMPLATE.read_text(encoding="utf-8"), encoding="utf-8")
        psql = self.tree / "bin/psql"
        psql.write_text(PSQL_STUB)
        psql.chmod(psql.stat().st_mode | stat.S_IEXEC)
        self.stub(campus={"rc": 0, "steps": CLEAN, "help": CAMPUS_FLAGS}, host={"rc": 0, "help": HOST_FLAGS})
        self.rooms = self.work / "rooms.txt"
        self.rooms.write_text(f"# G01 xonasi\n{ROOM_A}\n{ROOM_B}\n")
        (self.journal / "G01-heartbeat-2026-12-21.csv").write_text("device_id,heartbeat_at,polled_at,room_id\n")
        (self.journal / "G01-fanout-2026-12-21.csv").write_text("command_id,room_id,sent_at_ms,http202_ms\n")
        self.clock = self.work / "clock.json"
        self.clock.write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-host", "fanout-host"]}))

    def stub(self, **cfg):
        path = self.tree / "stub.json"
        current = json.loads(path.read_text()) if path.exists() else {}
        current.update(cfg)
        path.write_text(json.dumps(current))

    def run_cli(self, *args, wave="G01", date="2026-12-21", environment="lab", extra_env=None, journal=True, **kw):
        env = {**os.environ, "PATH": f"{self.tree / 'bin'}:{os.environ['PATH']}", "STUB_TREE": str(self.tree),
               "NETSCHOOL_LAB_EVIDENCE": str(self.lab), "HOME": str(self.work), "PGPASSWORD": "s3cret-password",
               "PGSSLMODE": "verify-full", **(extra_env or {})}
        argv = ["bash", str(self.script), wave, date, str(self.rooms)]
        if environment:
            argv += ["--environment", environment]
        if journal:
            argv += ["--dir", str(self.journal), "--from", "2026-12-21T03:00:00Z", "--to", "2026-12-21T13:00:00Z",
                     "--clock", str(self.clock), "--hub", "1.4.0", "--student", "1.4.0", "--teacher", "1.4.0",
                     "--conditions", json.dumps({"devices": ["PC-01", "PC-02"]})]
        argv += list(args)
        return subprocess.run(argv, capture_output=True, encoding="utf-8", env=env, cwd=self.work, timeout=60, **kw)

    def prepare(self, wave):
        for name in ("heartbeat", "fanout"):
            (self.journal / f"{wave}-{name}-2026-12-21.csv").write_text("x\n")

    def wipe(self):
        """Oldingi yurish natijalari: ustidan yozilmagani uchun keyingi yurishdan oldin olib tashlanadi."""
        for leftover in [*self.lab.iterdir(), *self.journal.glob("*-report-*.csv")]:
            leftover.unlink()

    def calls(self, prefix):
        log = self.tree / "calls.log"
        return [line for line in (log.read_text().splitlines() if log.exists() else []) if line.startswith(prefix)]

    def listing(self, directory):
        return sorted(p.name for p in directory.iterdir())

    def assert_stop(self, run):
        self.assertEqual(run.returncode, 3, run.stderr)
        self.assertEqual(run.stdout.splitlines()[0], BANNER)

    # --- muhit ---
    def test_environment_is_required_and_has_no_default(self):
        run = self.run_cli(environment=None, extra_env={"WAVE_ENVIRONMENT": "campus", "ENVIRONMENT": "campus"})
        self.assertEqual(run.returncode, 2)
        self.assertIn("--environment", run.stderr)
        self.assertEqual((self.listing(self.lab), self.listing(self.tree / "docs/poc/results")), ([], []))
        self.assertEqual(self.calls("psql"), [])

    def test_environment_must_be_lab_or_campus(self):
        for value in ("staging", "Campus", "", "release"):
            run = self.run_cli(environment=value)
            self.assertEqual(run.returncode, 2, value)
        self.assertEqual(self.calls("psql"), [])

    # --- lab / campus ajratish ---
    def test_lab_run_writes_only_to_lab_dir_never_results(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn(BANNER, run.stdout)
        self.assertEqual(self.listing(self.tree / "docs/poc/results"), [])
        names = self.listing(self.lab)
        self.assertEqual(names, ["2026-12-21-g01-campus-rooms.csv", "2026-12-21-g01-campus.json",
                                 "2026-12-21-g01-legacy.csv", "2026-12-21-g01-manual.md"])
        args = json.loads(self.calls("campus_report")[0].split(" ", 1)[1])
        self.assertEqual(args[args.index("--environment") + 1], "lab")
        self.assertEqual(args[args.index("--out") + 1], str(self.lab / "2026-12-21-g01-campus.json"))
        self.assertEqual(args[args.index("--protocol") + 1], "results/2026-12-21-g01-manual.md")

    def test_lab_refuses_results_dir_even_through_a_symlink(self):
        results = self.tree / "docs/poc/results"
        link = self.work / "looks-harmless"
        link.symlink_to(results)
        for target in (results, link, results / "sub"):
            run = self.run_cli(extra_env={"NETSCHOOL_LAB_EVIDENCE": str(target)})
            self.assertEqual(run.returncode, 2, target)
        self.assertEqual(self.listing(results), [])
        self.assertEqual(self.calls("psql"), [])

    def test_campus_run_writes_to_results_and_needs_verified_tls(self):
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.listing(self.lab), [])
        self.assertIn("2026-12-21-g01-campus.json", self.listing(self.tree / "docs/poc/results"))
        for mode in ("disable", "require", ""):
            self.assertEqual(self.run_cli(environment="campus", extra_env={"PGSSLMODE": mode}).returncode, 2, mode)

    def test_skeleton_is_the_untouched_template_and_never_overwrites(self):
        self.assertEqual(self.run_cli().returncode, 0)
        skeleton = self.lab / "2026-12-21-g01-manual.md"
        self.assertEqual(skeleton.read_text(encoding="utf-8"), TEMPLATE.read_text(encoding="utf-8"))
        # odam ertalab to'ldirgan bayonnoma kun oxirida yo'qolmaydi.
        skeleton.unlink()
        skeleton.write_text("odam to'ldirgan\n")
        for name in ("campus.json", "campus-rooms.csv", "legacy.csv"):
            (self.lab / f"2026-12-21-g01-{name}").unlink()
        (self.journal / "G01-report-2026-12-21.csv").unlink()
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(skeleton.read_text(), "odam to'ldirgan\n")

    def test_no_gate_step_and_no_evidence_beyond_collectors(self):
        self.assertEqual(self.run_cli().returncode, 0)
        doc = json.loads((self.lab / "2026-12-21-g01-campus.json").read_text())
        self.assertFalse([s for s in doc["steps"] if s["id"].startswith("G")])
        self.assertNotIn("Reliz: hub `1", (self.lab / "2026-12-21-g01-manual.md").read_text(encoding="utf-8"))

    # --- to'xtatish qoidasi ---
    def test_stop_on_foreign_delivery(self):
        self.stub(campus={"rc": 3, "steps": {**CLEAN, "K12": [2, 60, 60]}, "help": CAMPUS_FLAGS})
        self.prepare("G04")
        (self.journal / "G04-host.csv").write_text("t,cpu\n")
        run = self.run_cli("--server", "hub-central", wave="G04")
        self.assert_stop(run)
        self.assertEqual(self.calls("sample_host"), [])  # to'xtatishdan keyin boshqa hech narsa yurmaydi.
        self.assertFalse([c for c in self.calls("psql") if "legacy-report.sql" in c])

    def test_stop_on_foreign_delivery_even_if_child_exits_zero(self):
        self.stub(campus={"rc": 0, "steps": {**CLEAN, "K12": [1, 60, 60]}, "help": CAMPUS_FLAGS})
        self.assert_stop(self.run_cli())

    def test_stop_on_duplicate_execution(self):
        self.stub(campus={"rc": 0, "steps": {**CLEAN, "K11": [3, 60, 60]}, "help": CAMPUS_FLAGS})
        self.assert_stop(self.run_cli())

    def test_stop_on_lost_message_by_value_and_by_observed(self):
        for k10 in ([1, 60, 59], [0, 60, 59]):  # ikkinchisida value 0, lekin observed < expected
            self.stub(campus={"rc": 0, "steps": {**CLEAN, "K10": k10}, "help": CAMPUS_FLAGS})
            self.prepare("G02")
            self.assert_stop(self.run_cli(wave="G02"))
            self.wipe()

    def test_stop_on_lost_file(self):
        # K10-K12 toza, lekin campus_report.py file-check bo'yicha kod 3 va `stop: true` beradi.
        self.stub(campus={"rc": 3, "steps": CLEAN, "stop": True, "help": CAMPUS_FLAGS})
        run = self.run_cli("--", "--file-check", "files.csv")
        self.assert_stop(run)
        self.assertIn("--file-check", self.calls("campus_report")[0])
        self.stub(campus={"rc": 0, "steps": CLEAN, "stop": True, "help": CAMPUS_FLAGS})
        self.wipe()
        self.assert_stop(self.run_cli())

    def test_no_stop_when_clean(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn(BANNER, run.stdout)
        self.assertEqual(len(self.calls("campus_report")), 1)

    def test_stop_banner_is_first_line_after_all_child_output(self):
        self.stub(campus={"rc": 3, "steps": {**CLEAN, "K12": [1, 60, 60]}, "help": CAMPUS_FLAGS})
        run = self.run_cli()
        self.assertEqual(run.stdout.splitlines()[0], BANNER)
        self.assertIn("K12", run.stdout)
        self.assertTrue((self.lab / "2026-12-21-g01-manual.md").exists())  # voqea bayonnomasi skeleti ham tayyor

    # --- xato holatlari (kod 2) ---
    def test_missing_heartbeat_log_exits_2_with_nothing_written(self):
        (self.journal / "G01-heartbeat-2026-12-21.csv").unlink()
        run = self.run_cli()
        self.assertEqual(run.returncode, 2)
        self.assertIn("heartbeat", run.stderr)
        self.assertEqual(self.listing(self.lab), [])
        self.assertEqual(self.calls("psql"), [])

    def test_missing_fanout_log_exits_2(self):
        (self.journal / "G01-fanout-2026-12-21.csv").unlink()
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.calls("psql"), [])

    def test_child_failure_is_exit_2_not_zero_and_not_three(self):
        for code in (2, 1, 137):
            self.stub(campus={"rc": code, "steps": CLEAN, "help": CAMPUS_FLAGS})
            self.wipe()
            run = self.run_cli()
            self.assertEqual(run.returncode, 2, code)
            self.assertNotIn(BANNER, run.stdout)

    def test_missing_or_malformed_k_steps_exit_2(self):
        broken = [{k: v for k, v in CLEAN.items() if k != "K11"},
                  {**CLEAN, "K10": ["x", 60, 60]},
                  {**CLEAN, "K12": [0, None, None]}]
        for steps in broken:
            self.stub(campus={"rc": 0, "steps": steps, "help": CAMPUS_FLAGS})
            self.wipe()
            self.assertEqual(self.run_cli().returncode, 2, steps)

    def test_zero_exit_without_evidence_file_exits_2(self):
        self.stub(campus={"rc": 0, "steps": CLEAN, "write": False, "help": CAMPUS_FLAGS})
        self.assertEqual(self.run_cli().returncode, 2)

    def test_collector_help_contract_is_checked_before_anything_runs(self):
        self.stub(campus={"rc": 0, "steps": CLEAN, "help": [f for f in CAMPUS_FLAGS if f != "--wave"]})
        run = self.run_cli()
        self.assertEqual(run.returncode, 2)
        self.assertIn("--wave", run.stderr)
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual(self.listing(self.lab), [])

    def test_rooms_file_must_hold_uuids(self):
        for text in ("", "# faqat izoh\n\n", f"{ROOM_A}\nA-101\n"):
            self.rooms.write_text(text)
            run = self.run_cli()
            self.assertEqual(run.returncode, 2, text)
        self.assertEqual(self.calls("psql"), [])

    def test_arguments_are_validated(self):
        for kw in ({"wave": "G06"}, {"wave": "g01"}, {"date": "2026-02-30"}, {"date": "21.12.2026"}):
            self.assertEqual(self.run_cli(**kw).returncode, 2, kw)
        self.assertEqual(self.run_cli("--from", "2026-12-21T13:00:00Z").returncode, 2)  # from == to
        self.assertEqual(self.run_cli("--from", "2026-12-21T03:00:00").returncode, 2)  # vaqt mintaqasiz
        self.assertEqual(self.calls("psql"), [])

    def test_existing_outputs_are_refused_before_running(self):
        (self.lab / "2026-12-21-g01-campus.json").write_text("{}")
        run = self.run_cli()
        self.assertEqual(run.returncode, 2)
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual((self.lab / "2026-12-21-g01-campus.json").read_text(), "{}")

    # --- psql ---
    def test_psql_is_read_only_and_its_stderr_is_never_relayed(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        call = self.calls("psql")[0]
        self.assertIn("default_transaction_read_only=on", call)
        self.assertIn(f"rooms={ROOM_A},{ROOM_B}", call)
        self.assertIn("from=2026-12-21T03:00:00Z", call)
        failed = self.run_cli(wave="G01", date="2026-12-21", extra_env={"STUB_PSQL_RC": "3"})
        self.assertIn(failed.returncode, (2,))  # psql 3 kodi to'xtatish emas
        for text in (run.stdout, run.stderr, failed.stdout, failed.stderr):
            self.assertNotIn("leaked-device-detail", text)
            self.assertNotIn("s3cret-password", text)

    def test_sslmode_is_not_modified_for_lab(self):
        self.assertEqual(self.run_cli(extra_env={"PGSSLMODE": "disable"}).returncode, 0)
        self.assertIn("PGSSLMODE=disable", self.calls("psql")[0])

    # --- uzilish natijasi (watch) ---
    def watch(self, environment):
        path = self.work / "reconnect.json"
        path.write_text(json.dumps({"schema": "netschool-evidence/1", "environment": environment,
                                    "steps": [{"id": "K05", "status": "partial", "stat": "p95", "value": 1.2,
                                               "limit": 2, "unit": "s"}]}))
        return path

    def test_watch_result_is_copied_when_environment_matches(self):
        run = self.run_cli("--watch", str(self.watch("lab")))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("2026-12-21-g01-reconnect.json", self.listing(self.lab))

    def test_watch_result_of_another_environment_is_refused(self):
        self.assertEqual(self.run_cli("--watch", str(self.watch("campus"))).returncode, 2)
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual(self.run_cli("--watch", str(self.work / "yoq.json")).returncode, 2)

    # --- G04 / G05: xost o'lchovlari ---
    def test_g04_needs_host_samples_and_server_name(self):
        for wave in ("G04", "G05"):
            for name in ("heartbeat-2026-12-21", "fanout-2026-12-21"):
                (self.journal / f"{wave}-{name}.csv").write_text("x\n")
            self.assertEqual(self.run_cli(wave=wave).returncode, 2, wave)  # G0n-host.csv ham, --server ham yo'q
        (self.journal / "G04-host.csv").write_text("t,cpu\n")
        self.assertEqual(self.run_cli(wave="G04").returncode, 2)  # --server yo'q
        run = self.run_cli("--server", "hub-central", wave="G04")
        self.assertEqual(run.returncode, 0, run.stderr)
        call = json.loads(self.calls("sample_host")[0].split(" ", 1)[1])
        self.assertEqual(call[0], "summarize")
        self.assertIn(str(self.journal / "G04-host.csv"), call)
        self.assertIn("--central", call)
        self.assertEqual(call[call.index("--server") + 1], "hub-central")
        self.assertIn("2026-12-21-g04-host.json", self.listing(self.lab))

    def test_g01_does_not_run_sample_host(self):
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(self.calls("sample_host"), [])

    # --- shartlar ---
    def test_conditions_record_wave_and_room_count_and_keep_devices(self):
        self.assertEqual(self.run_cli().returncode, 0)
        args = json.loads(self.calls("campus_report")[0].split(" ", 1)[1])
        conditions = json.loads(args[args.index("--conditions") + 1])
        self.assertEqual((conditions["wave"], conditions["roomCount"]), ("G01", 2))
        self.assertEqual(conditions["devices"], ["PC-01", "PC-02"])
        self.assertEqual(args[args.index("--scope") + 1], "room")
        self.assertEqual(args[args.index("--rooms-file") + 1], str(self.rooms))
        self.assertEqual(args[args.index("--wave") + 1], "G01")

    def test_g05_uses_campus_scope(self):
        for name in ("heartbeat-2026-12-21", "fanout-2026-12-21"):
            (self.journal / f"G05-{name}.csv").write_text("x\n")
        (self.journal / "G05-host.csv").write_text("t,cpu\n")
        run = self.run_cli("--server", "hub-central", wave="G05")
        self.assertEqual(run.returncode, 0, run.stderr)
        args = json.loads(self.calls("campus_report")[0].split(" ", 1)[1])
        self.assertEqual(args[args.index("--scope") + 1], "campus")

    def test_help_exits_zero(self):
        run = subprocess.run(["bash", str(SCRIPT), "--help"], capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(run.returncode, 0)
        self.assertIn("--environment", run.stdout)


if __name__ == "__main__":
    unittest.main()
