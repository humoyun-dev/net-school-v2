import hashlib
import csv
import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts/migration/wave-day.sh"
EVIDENCE = REPO / "scripts/migration/evidence.py"
TEMPLATE = REPO / "docs/poc/templates/g-wave-day.md"
BASH = os.environ.get("WAVE_DAY_BASH", "bash")  # bash 3.2 (macOS) va bash 5 bilan yurgiziladi
BANNER = "TARQATISH TO'XTATILSIN"
ROOM_A, ROOM_B = "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"
CAMPUS_FLAGS = ["--wave", "--rooms-file", "--files-lost", "--heartbeats", "--sends", "--scope", "--clock", "--environment",
                "--protocol", "--conditions", "--out", "--rooms-out", "--date", "--hub", "--student", "--teacher"]
HOST_FLAGS = ["--server", "--central", "--stage", "--from", "--to", "--environment", "--protocol", "--conditions", "--clock", "--out", "--date",
              "--hub", "--student", "--teacher"]

# campus_report.py / sample_host.py bu yerda soxta: wave-day.sh faqat ularning `--help` shartnomasi, chiqish kodi va dalil
# JSON siga tayanadi. Soxta campus_report.py conditions ni dalilga o'zgarishsiz yozadi (haqiqiysi ham shunday).
CAMPUS_STUB = '''import json, sys
from pathlib import Path
tree = Path(__file__).resolve().parents[2]
cfg = json.loads((tree / "stub.json").read_text())["campus"]
argv = sys.argv[1:]
if "--help" in argv:
    print(" ".join(cfg["help"]))
    sys.exit(0)
def arg(name):
    return argv[argv.index(name) + 1]
with (tree / "calls.log").open("a") as log:
    log.write("campus_report " + json.dumps(argv) + "\\n")
conditions = json.loads(arg("--conditions"))
if cfg.get("drop_filecheck"):
    conditions.pop("fileCheck")
steps = [{"id": k, "status": cfg.get("status", "partial"), "stat": "count", "value": v[0], "limit": 0, "unit": "ta",
          "expected": v[1], "observed": v[2]} for k, v in cfg["steps"]]
doc = {"schema": "netschool-evidence/1", "environment": cfg.get("environment") or arg("--environment"),
       "conditions": conditions, "steps": steps}
if "stop" in cfg:
    doc["stop"] = cfg["stop"]
if cfg.get("write", True):
    Path(arg("--out")).write_text(json.dumps(doc))
    rooms = [l.strip() for l in open(arg("--rooms-file")) if l.strip() and not l.startswith("#")]
    rows = ["room_id,online,n"] + [f"{r},{cfg.get('online', {}).get(r, 3)},3" for r in rooms if r != cfg.get("omit_room")]
    Path(arg("--rooms-out")).write_text("\\n".join(rows) + "\\n")
print(arg("--out"))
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
                           "steps": [{"id": "K08", "status": cfg.get("status", "partial"), "stat": "p95", "value": 40,
                                      "limit": 70, "unit": "%"}]}))
print(out)
sys.exit(cfg["rc"])
'''
PSQL_STUB = '''#!/usr/bin/env bash
echo "psql $* PGOPTIONS=${PGOPTIONS:-} PGSSLMODE=${PGSSLMODE:-}" >> "$STUB_TREE/calls.log"
echo "ERROR:  stub xatosi" >&2
echo "DETAIL: Key (device_id)=(leaked-device-detail) is secret" >&2
[ "${STUB_PSQL_RC:-0}" = 0 ] || exit "$STUB_PSQL_RC"
case "$*" in
  *legacy-report.sql*)
    echo "room_id,legacy_found,legacy_none,unreported,hostnames,generated_at"
    if [ -n "${STUB_LEGACY_ROWS:-}" ]; then printf '%s\\n' "$STUB_LEGACY_ROWS"
    elif [ -z "${STUB_LEGACY_EMPTY:-}" ]; then  # standart: sinovlardagi hamma xona (1..100) toza
      for n in $(seq 1 100); do printf '00000000-0000-4000-8000-%012d,0,2,0,[],2026-12-01T08:00:00Z\\n' "$n"; done
    fi ;;
  *)
    if [ -n "${STUB_REPORT_FILE:-}" ]; then cat "$STUB_REPORT_FILE"; exit 0; fi
    echo "kind,room_id"
    [ -n "${STUB_REPORT_EMPTY:-}" ] || echo "target,00000000-0000-4000-8000-000000000001" ;;
esac
'''
CLEAN = [("K10", [0, 60, 60]), ("K11", [0, 60, 60]), ("K12", [0, 60, 60])]


def legacy_row(room, found, unreported):
    return f"{room},{found},2,{unreported},[],2026-12-01T08:00:00Z"


def clean(**changes):
    return [(k, changes.get(k, v)) for k, v in CLEAN]


class WaveDayBase(unittest.TestCase):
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
        self.results = self.tree / "docs/poc/results"
        self.script = mig / "wave-day.sh"
        self.script.write_text(SCRIPT.read_text(encoding="utf-8"), encoding="utf-8")
        (mig / "evidence.py").write_text(EVIDENCE.read_text(encoding="utf-8"), encoding="utf-8")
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
        self.prepare("G01")
        self.clock = self.work / "clock.json"
        self.clock.write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-host", "fanout-host"]}))
        self.window = ["--from", "2026-12-21T03:00:00Z", "--to", "2026-12-21T13:00:00Z"]
        self.stop_dir = self.work / ".netschool/rollout-stop"  # NETSCHOOL_STOP_DIR berilmasa: $HOME/.netschool/rollout-stop
        self.tmp = self.work / "tmp"
        self.tmp.mkdir()
        self.ref = self.work / "file-check.txt"
        self.ref.write_text("files checked: 120, lost: 0\n")
        self.touch_ref(self.ref, "2026-12-21T13:01:00+00:00")  # --to (13:00Z) dan keyin yozilgan

    @staticmethod
    def touch_ref(path, iso):
        moment = datetime.fromisoformat(iso).timestamp()
        os.utime(path, (moment, moment))

    def stub(self, **cfg):
        path = self.tree / "stub.json"
        current = json.loads(path.read_text()) if path.exists() else {}
        for key, value in cfg.items():
            current[key] = {**current.get(key, {}), **value} if isinstance(value, dict) and key == "host" else value
        path.write_text(json.dumps(current))

    def campus_cfg(self, **changes):
        self.stub(campus={"rc": 0, "steps": CLEAN, "help": CAMPUS_FLAGS, **changes})

    def prepare(self, wave):
        for name in ("heartbeat", "fanout"):
            (self.journal / f"{wave}-{name}-2026-12-21.csv").write_text("x\n")

    def watch(self, environment, ids=("K05",), status="partial", name="reconnect.json", wave="G01", date="2026-12-21"):
        path = self.work / name
        path.write_text(json.dumps({"schema": "netschool-evidence/1", "environment": environment, "date": date,
                                    "conditions": {"wave": wave},
                                    "steps": [{"id": i, "status": status, "stat": "p95", "value": 1.2, "limit": 2,
                                               "unit": "s"} for i in ids]}))
        return str(path)

    def run_cli(self, *args, wave="G01", date="2026-12-21", environment="lab", extra_env=None, journal=True,
                files_lost="0", ref=True, rooms=None, watch=True, window=True, conditions=None, remove_env=(), **kw):
        env = {**os.environ, "PATH": f"{self.tree / 'bin'}:{os.environ['PATH']}", "STUB_TREE": str(self.tree),
               "NETSCHOOL_LAB_EVIDENCE": str(self.lab), "HOME": str(self.work), "PGPASSWORD": "s3cret-password",
               "PGSSLMODE": "verify-full", "TMPDIR": str(self.tmp), **(extra_env or {})}
        for name in remove_env:
            env.pop(name, None)
        argv = [BASH, str(self.script), wave, date, str(rooms or self.rooms)]
        if environment:
            argv += ["--environment", environment]
        if journal:
            argv += ["--dir", str(self.journal), "--clock", str(self.clock), "--hub", "1.4.0", "--student", "1.4.0",
                     "--teacher", "1.4.0", "--conditions", json.dumps(conditions or {"devices": ["PC-01", "PC-02"]})]
            if window:
                argv += self.window
        if files_lost is not None:
            argv += ["--files-lost", files_lost]
            if ref:
                argv += ["--file-check-ref", str(self.ref)]
        if watch and wave == "G01" and environment in ("lab", "campus") and "--watch" not in args:
            argv += ["--watch", self.watch(environment)]
        argv += list(args)
        return subprocess.run(argv, capture_output=True, encoding="utf-8", env=env, cwd=self.work, timeout=90, **kw)

    def calls(self, prefix):
        log = self.tree / "calls.log"
        return [line for line in (log.read_text().splitlines() if log.exists() else []) if line.startswith(prefix)]

    def campus_args(self):
        return json.loads(self.calls("campus_report")[0].split(" ", 1)[1])

    def listing(self, directory):
        return sorted(p.name for p in directory.iterdir())

    def wipe(self):
        """Oldingi yurish natijalari: ustidan yozilmagani uchun keyingi yurishdan oldin olib tashlanadi."""
        stops = list(self.stop_dir.iterdir()) if self.stop_dir.exists() else []
        for leftover in [*self.lab.iterdir(), *self.results.iterdir(), *self.journal.glob("*-report-*.csv"), *stops]:
            leftover.unlink()

    def assert_stop(self, run):
        self.assertEqual(run.returncode, 3, run.stderr + run.stdout)
        self.assertEqual(run.stdout.splitlines()[0], BANNER)

    def assert_nothing_written(self):
        self.assertEqual((self.listing(self.lab), self.listing(self.results)), ([], []))
        self.assertEqual(list(self.journal.glob("*-report-*")), [])
        self.assertEqual(self.listing(self.tmp), [])  # psql stderr va log vaqtinchalik fayllari ham qolmaydi


class WaveDayTest(WaveDayBase):
    # --- muhit ---
    def test_environment_is_required_and_has_no_default(self):
        run = self.run_cli(environment=None, extra_env={"WAVE_ENVIRONMENT": "campus", "ENVIRONMENT": "campus"})
        self.assertEqual(run.returncode, 2)
        self.assertIn("--environment", run.stderr)
        self.assert_nothing_written()
        self.assertEqual(self.calls("psql"), [])

    def test_environment_must_be_lab_or_campus(self):
        for value in ("staging", "Campus", "", "release"):
            self.assertEqual(self.run_cli(environment=value).returncode, 2, value)
        self.assertEqual(self.calls("psql"), [])

    # --- lab / campus ajratish ---
    def test_lab_run_writes_only_to_lab_dir_never_results(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn(BANNER, run.stdout)
        self.assertEqual(self.listing(self.results), [])
        self.assertEqual(self.listing(self.lab), ["2026-12-21-g01-campus-rooms.csv", "2026-12-21-g01-campus.json",
                                                  "2026-12-21-g01-legacy.csv", "2026-12-21-g01-manual.md",
                                                  "2026-12-21-g01-reconnect-1.json"])
        args = self.campus_args()
        self.assertEqual(args[args.index("--environment") + 1], "lab")
        self.assertIn(f"{self.lab.name}", args[args.index("--out") + 1])  # `.stage-*` lab katalogida (evidence.py talabi)
        self.assertEqual(Path(args[args.index("--out") + 1]).parent, self.lab)
        self.assertEqual(args[args.index("--protocol") + 1], "results/2026-12-21-g01-manual.md")
        self.assertEqual(args[args.index("--files-lost") + 1], "0")

    def test_lab_refuses_results_dir_even_through_a_symlink(self):
        link = self.work / "looks-harmless"
        link.symlink_to(self.results)
        for target in (self.results, link, self.results / "sub"):
            self.assertEqual(self.run_cli(extra_env={"NETSCHOOL_LAB_EVIDENCE": str(target)}).returncode, 2, target)
        self.assertEqual(self.listing(self.results), [])
        self.assertEqual(self.calls("psql"), [])

    def test_dir_inside_results_is_refused(self):
        inner = self.results / "journal"
        inner.mkdir()
        link = self.work / "journal-link"
        link.symlink_to(inner)
        for environment in ("lab", "campus"):
            for target in (inner, link):
                run = self.run_cli("--dir", str(target), environment=environment, files_lost="0")
                self.assertEqual(run.returncode, 2, (environment, target))
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual(self.listing(inner), [])

    def test_campus_run_writes_to_results(self):
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.listing(self.lab), [])
        self.assertIn("2026-12-21-g01-campus.json", self.listing(self.results))
        self.assertNotIn("TO'LIQ EMAS", run.stdout)
        self.assertIn("to'xtatish qoidasi tekshirildi", run.stdout)

    def test_tls_must_be_verify_full_in_campus_and_lab(self):
        for environment in ("campus", "lab"):
            for mode in ("disable", "require", "prefer", ""):
                self.assertEqual(self.run_cli(environment=environment, extra_env={"PGSSLMODE": mode}).returncode, 2,
                                 (environment, mode))
            for var in ("PGDATABASE", "PGSERVICE"):
                run = self.run_cli(environment=environment, extra_env={var: "postgresql://hub/db?sslmode=disable"})
                self.assertEqual(run.returncode, 2, (environment, var))
        self.assertEqual(self.calls("psql"), [])

    def test_skeleton_is_the_untouched_template_and_never_overwrites(self):
        self.assertEqual(self.run_cli().returncode, 0)
        skeleton = self.lab / "2026-12-21-g01-manual.md"
        self.assertEqual(skeleton.read_text(encoding="utf-8"), TEMPLATE.read_text(encoding="utf-8"))
        # odam ertalab to'ldirgan bayonnoma kun oxirida yo'qolmaydi.
        skeleton.write_text("odam to'ldirgan\n")
        for path in self.lab.iterdir():
            if path != skeleton:
                path.unlink()
        (self.journal / "G01-report-2026-12-21.csv").unlink()
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(skeleton.read_text(), "odam to'ldirgan\n")

    def test_no_gate_step_is_written(self):
        self.assertEqual(self.run_cli().returncode, 0)
        doc = json.loads((self.lab / "2026-12-21-g01-campus.json").read_text())
        self.assertFalse([s for s in doc["steps"] if s["id"].startswith("G")])
        self.assertNotIn("Reliz: hub `1", (self.lab / "2026-12-21-g01-manual.md").read_text(encoding="utf-8"))

    # --- to'xtatish qoidasi ---
    def test_stop_on_foreign_delivery(self):
        self.prepare("G04")
        (self.journal / "G04-host.csv").write_text("t,cpu\n")
        self.campus_cfg(rc=3, steps=clean(K12=[2, 60, 60]))
        run = self.run_cli("--server", "hub-central", "--expect-rooms", "2", wave="G04")
        self.assert_stop(run)
        self.assertEqual(self.calls("sample_host"), [])  # to'xtatishdan keyin boshqa hech narsa yurmaydi.
        self.assertFalse([c for c in self.calls("psql") if "legacy-report.sql" in c])

    def test_stop_on_foreign_delivery_even_if_child_exits_zero(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())

    def test_stop_on_duplicate_execution(self):
        self.campus_cfg(steps=clean(K11=[3, 60, 60]))
        self.assert_stop(self.run_cli())

    def test_stop_on_lost_message_by_value_and_by_observed(self):
        for k10 in ([1, 60, 59], [0, 60, 59]):  # ikkinchisida value 0, lekin observed < expected
            self.campus_cfg(steps=clean(K10=k10))
            self.prepare("G02")
            self.assert_stop(self.run_cli(wave="G02"))
            self.wipe()

    def test_stop_on_lost_file_from_the_file_check_count(self):
        # K10-K12 toza, campus_report.py kod 0 beradi, lekin fayl solishtiruvi yo'qolgan fayl topgan.
        run = self.run_cli(files_lost="2")
        self.assert_stop(run)
        self.assertIn("yo'qolgan fayllar = 2", run.stdout)
        self.assertEqual(self.campus_args()[self.campus_args().index("--files-lost") + 1], "2")

    def test_stop_on_stop_flag_and_on_exit_3_without_evidence(self):
        self.campus_cfg(rc=3, stop=True)
        self.assert_stop(self.run_cli())
        self.wipe()
        self.campus_cfg(rc=3, write=False)
        run = self.run_cli()
        self.assert_stop(run)
        self.assertTrue((self.lab / "2026-12-21-g01-stop.json").exists())

    def test_child_exit_2_with_positive_evidence_is_still_a_stop(self):
        self.campus_cfg(rc=2, steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())
        self.wipe()
        self.campus_cfg(rc=137, steps=clean(K10=[2, 60, 58]))
        self.assert_stop(self.run_cli())

    def test_no_stop_when_clean(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn(BANNER, run.stdout)
        self.assertEqual(len(self.calls("campus_report")), 1)
        self.assertFalse((self.lab / "2026-12-21-g01-stop.json").exists())

    def test_stop_banner_is_first_line_after_all_child_output(self):
        self.campus_cfg(rc=3, steps=clean(K12=[1, 60, 60]))
        run = self.run_cli()
        self.assertEqual(run.stdout.splitlines()[0], BANNER)
        self.assertIn("K12", run.stdout)
        self.assertTrue((self.lab / "2026-12-21-g01-manual.md").exists())  # voqea bayonnomasi skeleti ham tayyor

    def test_stop_record_blocks_later_runs_until_the_owner_removes_it(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())
        record = json.loads((self.lab / "2026-12-21-g01-stop.json").read_text())
        self.assertEqual((record["wave"], record["date"], record["environment"]), ("G01", "2026-12-21", "lab"))
        self.assertTrue(any("K12" in r for r in record["reasons"]))
        self.assertRegex(record["recordedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.campus_cfg()  # tuzatildi, lekin yozuv qolgan
        before = len(self.calls("psql"))
        run = self.run_cli()
        self.assert_stop(run)
        self.assertIn("stop.json", run.stdout)
        self.assertEqual(len(self.calls("psql")), before)
        self.wipe()  # egasi qo'lda o'chirdi
        self.assertEqual(self.run_cli().returncode, 0)

    def test_campus_stop_writes_evidence_stop_record_and_skeleton_in_results(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli(environment="campus"))
        self.assertEqual(self.listing(self.results), ["2026-12-21-g01-campus-rooms.csv", "2026-12-21-g01-campus.json",
                                                      "2026-12-21-g01-manual.md", "2026-12-21-g01-stop.json"])
        self.assertEqual(self.listing(self.lab), [])

    # --- yaroqsiz yoki bo'sh o'lchov (kod 2) ---
    def test_missing_heartbeat_log_exits_2_with_nothing_written(self):
        (self.journal / "G01-heartbeat-2026-12-21.csv").unlink()
        run = self.run_cli()
        self.assertEqual(run.returncode, 2)
        self.assertIn("heartbeat", run.stderr)
        self.assert_nothing_written()
        self.assertEqual(self.calls("psql"), [])

    def test_missing_fanout_log_exits_2(self):
        (self.journal / "G01-fanout-2026-12-21.csv").unlink()
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.calls("psql"), [])

    def test_child_failure_is_exit_2_and_leaves_nothing_behind(self):
        for code in (2, 1, 137):
            self.campus_cfg(rc=code)
            for environment in ("lab", "campus"):
                run = self.run_cli(environment=environment)
                self.assertEqual(run.returncode, 2, (code, environment))
                self.assertNotIn(BANNER, run.stdout)
                self.assert_nothing_written()

    def test_missing_malformed_or_duplicate_k_steps_exit_2(self):
        broken = [[s for s in CLEAN if s[0] != "K11"], clean(K10=["x", 60, 60]), clean(K12=[0, None, None]),
                  [*CLEAN, ("K10", [0, 60, 60])]]
        for steps in broken:
            self.campus_cfg(steps=steps)
            self.assertEqual(self.run_cli().returncode, 2, steps)
            self.assert_nothing_written()

    def test_zero_expected_is_a_vacuous_measurement_not_a_pass(self):
        self.campus_cfg(steps=clean(K10=[0, 0, 0]))
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 2, run.stdout)
        self.assertIn("expected", run.stderr)
        self.assert_nothing_written()

    def test_every_room_needs_online_targets_in_the_per_room_csv(self):
        for cfg in ({"online": {ROOM_B: 0}}, {"omit_room": ROOM_B}):
            self.campus_cfg(**cfg)
            run = self.run_cli(environment="campus")
            self.assertEqual(run.returncode, 2, cfg)
            self.assert_nothing_written()

    def test_empty_report_csv_exits_2(self):
        run = self.run_cli(extra_env={"STUB_REPORT_EMPTY": "1"})
        self.assertEqual(run.returncode, 2)
        self.assertEqual(self.calls("campus_report"), [])
        self.assert_nothing_written()

    def test_empty_legacy_report_exits_2_and_leaves_nothing(self):
        run = self.run_cli(environment="campus", extra_env={"STUB_LEGACY_EMPTY": "1"})
        self.assertEqual(run.returncode, 2)
        self.assert_nothing_written()

    def test_legacy_traces_or_unreported_devices_in_a_wave_room_fail_the_day(self):
        cases = {"legacy_found": legacy_row(ROOM_B, 1, 0), "unreported": legacy_row(ROOM_B, 0, 1), "missing room": None}
        for name, bad in cases.items():
            with self.subTest(name):
                self.wipe()
                rows = [legacy_row(ROOM_A, 0, 0)] + ([bad] if bad else [])
                run = self.run_cli(environment="campus", extra_env={"STUB_LEGACY_ROWS": "\n".join(rows)})
                self.assertEqual(run.returncode, 2, run.stderr + run.stdout)
                self.assertIn(ROOM_B, run.stderr)
                self.assertNotIn(ROOM_A, run.stderr)
                self.assertNotIn(BANNER, run.stdout)  # to'xtatish emas: yozuv yozilmaydi
                self.assertEqual(list(self.stop_dir.iterdir()), [])
                self.assert_nothing_written()

    def test_clean_wave_rooms_pass_whatever_other_rooms_report(self):
        named = f'{ROOM_A},0,2,0,"[""PC-1"", ""PC-2""]",2026-12-01T08:00:00Z'  # psql --csv shunday tirnoqlaydi
        rows = [named, legacy_row(ROOM_B, 0, 0), legacy_row("00000000-0000-4000-8000-000000000099", 7, 9),
                legacy_row("", 1, 1)]  # hali ko'chirilmagan xona va xonasiz qurilmalar to'lqinga kirmaydi
        run = self.run_cli(environment="campus", extra_env={"STUB_LEGACY_ROWS": "\n".join(rows)})
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        self.assertIn("2026-12-21-g01-legacy.csv", self.listing(self.results))

    def test_zero_exit_without_evidence_file_exits_2(self):
        self.campus_cfg(write=False)
        self.assertEqual(self.run_cli().returncode, 2)

    def test_evidence_of_another_environment_is_refused(self):
        self.campus_cfg(environment="lab")
        self.assertEqual(self.run_cli(environment="campus").returncode, 2)
        self.assert_nothing_written()

    def test_collector_help_contract_is_checked_before_anything_runs(self):
        for missing in ("--wave", "--files-lost", "--out"):
            # `--out-dir` bor, lekin `--out` yo'q: so'z bo'yicha moslik, qism qatori emas.
            flags = [f for f in CAMPUS_FLAGS if f != missing] + (["--out-dir"] if missing == "--out" else [])
            self.campus_cfg(help=flags)
            run = self.run_cli()
            self.assertEqual(run.returncode, 2, missing)
            self.assertIn(missing, run.stderr)
            self.assertEqual(self.calls("psql"), [])
            self.assert_nothing_written()

    def test_rooms_file_must_hold_uuids(self):
        for text in ("", "# faqat izoh\n\n", f"{ROOM_A}\nA-101\n", f"{ROOM_A}\n{ROOM_A}\n"):
            self.rooms.write_text(text)
            self.assertEqual(self.run_cli().returncode, 2, text)
        self.assertEqual(self.calls("psql"), [])

    def test_arguments_are_validated(self):
        for kw in ({"wave": "G06"}, {"wave": "g01"}, {"date": "2026-02-30"}, {"date": "21.12.2026"}):
            self.assertEqual(self.run_cli(**kw).returncode, 2, kw)
        self.assertEqual(self.calls("psql"), [])

    def test_existing_outputs_are_refused_before_running(self):
        (self.lab / "2026-12-21-g01-campus.json").write_text("{}")
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual((self.lab / "2026-12-21-g01-campus.json").read_text(), "{}")

    # --- oyna ---
    def test_window_must_match_the_date_and_cover_a_working_day(self):
        cases = [("2026-12-20T03:00:00Z", "2026-12-20T13:00:00Z"),  # boshqa sana
                 ("2026-12-21T03:00:00Z", "2026-12-22T01:00:00Z"),  # --to boshqa sanada
                 ("2026-12-21T03:00:00Z", "2026-12-21T05:00:00Z"),  # 2 soat: 6 dan kam
                 ("2026-12-21T13:00:00Z", "2026-12-21T03:00:00Z"),  # teskari
                 ("2026-12-21T03:00:00", "2026-12-21T13:00:00")]  # mintaqasiz
        for start, end in cases:
            self.window = ["--from", start, "--to", end]
            self.assertEqual(self.run_cli().returncode, 2, (start, end))
            self.assertEqual(self.run_cli(environment="campus").returncode, 2, (start, end))
        self.assertEqual(self.calls("psql"), [])

    def test_short_window_needs_lab_and_an_explicit_flag(self):
        self.window = ["--from", "2026-12-21T03:00:00Z", "--to", "2026-12-21T05:00:00Z"]
        self.assertEqual(self.run_cli("--min-span-hours", "1").returncode, 0)
        self.wipe()
        self.assertEqual(self.run_cli("--min-span-hours", "1", environment="campus").returncode, 2)

    def test_local_offset_window_and_span_is_printed(self):
        self.window = ["--from", "2026-12-21T08:00:00+05:00", "--to", "2026-12-21T18:00:00+05:00"]
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("(10.00 soat)", run.stdout)
        conditions = json.loads(self.campus_args()[self.campus_args().index("--conditions") + 1])
        self.assertEqual(conditions["window"]["spanHours"], 10.0)

    # --- fayl solishtiruvi (C1) ---
    def test_file_check_is_mandatory_before_anything_runs(self):
        for environment in ("lab", "campus"):
            run = self.run_cli(environment=environment, files_lost=None)
            self.assertEqual(run.returncode, 2, environment)
            self.assertIn("FILE CHECK NOT RUN", run.stderr)
        self.assertEqual(self.calls("psql"), [])
        self.assert_nothing_written()
        self.assertEqual(self.run_cli(files_lost="-1").returncode, 2)
        self.assertEqual(self.run_cli(files_lost="x").returncode, 2)

    def test_skip_file_check_is_lab_only_and_loud(self):
        run = self.run_cli("--skip-file-check", environment="campus", files_lost=None)
        self.assertEqual(run.returncode, 2)
        self.assertIn("FILE CHECK NOT RUN", run.stderr)
        both = self.run_cli("--skip-file-check", files_lost="0")
        self.assertEqual(both.returncode, 2)
        run = self.run_cli("--skip-file-check", files_lost=None)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("FILE CHECK O'TKAZIB YUBORILDI", run.stdout)
        self.assertIn("TO'LIQ EMAS", run.stdout)
        self.assertNotIn("to'xtatish qoidasi tekshirildi", run.stdout)
        self.assertNotIn("--files-lost", self.calls("campus_report")[0])
        doc = json.loads((self.lab / "2026-12-21-g01-campus.json").read_text())
        self.assertEqual(doc["conditions"]["fileCheck"], {"run": False, "skipped": "lab"})

    def test_evidence_must_record_the_file_check(self):
        self.campus_cfg(drop_filecheck=True)
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 2)
        self.assertIn("fileCheck", run.stderr)
        self.assert_nothing_written()
        self.wipe()
        self.campus_cfg()
        run = self.run_cli(environment="campus", files_lost="0")
        self.assertEqual(run.returncode, 0, run.stderr)
        doc = json.loads((self.results / "2026-12-21-g01-campus.json").read_text())
        digest = hashlib.sha256(self.ref.read_bytes()).hexdigest()
        self.assertEqual(doc["conditions"]["fileCheck"],
                         {"source": "operator", "filesLost": 0, "ref": str(self.ref), "sha256": digest})
        self.assertNotIn("run", doc["conditions"]["fileCheck"])

    # --- psql ---
    def test_psql_is_read_only_and_only_error_headlines_are_shown(self):
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        call = self.calls("psql")[0]
        self.assertIn("default_transaction_read_only=on", call)
        self.assertIn(f"rooms={ROOM_A},{ROOM_B}", call)
        self.assertIn("from=2026-12-21T03:00:00Z", call)
        self.wipe()
        failed = self.run_cli(extra_env={"STUB_PSQL_RC": "3"})
        self.assertEqual(failed.returncode, 2)  # psql 3 kodi to'xtatish emas
        self.assertIn("ERROR:  stub xatosi", failed.stderr)
        for text in (run.stdout, run.stderr, failed.stdout, failed.stderr):
            self.assertNotIn("leaked-device-detail", text)
            self.assertNotIn("s3cret-password", text)

    # --- uzilish natijasi va majburiy qadamlar (I8) ---
    def test_watch_result_of_another_environment_is_refused(self):
        self.assertEqual(self.run_cli("--watch", self.watch("campus"), watch=False).returncode, 2)
        self.assertEqual(self.run_cli("--watch", self.watch("lab"), watch=False, environment="campus").returncode, 2)
        self.assertEqual(self.run_cli("--watch", str(self.work / "yoq.json"), watch=False).returncode, 2)
        self.assertEqual(self.calls("psql"), [])

    def test_campus_g01_requires_k05_and_lab_lists_it_as_skipped(self):
        run = self.run_cli(environment="campus", watch=False)
        self.assertEqual(run.returncode, 2)
        self.assertIn("K05", run.stderr)
        self.assert_nothing_written()
        run = self.run_cli(watch=False)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("TO'LIQ EMAS", run.stdout)
        self.assertIn("K05 (--watch)", run.stdout)
        self.assertNotIn("to'xtatish qoidasi tekshirildi", run.stdout)

    def test_campus_g05_requires_k05_and_k06_and_a_100_room_list(self):
        rooms = self.work / "rooms100.txt"
        rooms.write_text("".join("00000000-0000-4000-8000-%012d\n" % n for n in range(1, 101)))
        self.prepare("G05")
        (self.journal / "G05-host.csv").write_text("t,cpu\n")
        base = ("--server", "hub-central", "--expect-rooms", "100")
        one = self.watch("campus", ("K05",), name="a.json", wave="G05")
        both = [self.watch("campus", ("K05",), name="b.json", wave="G05"), self.watch("campus", ("K06",), name="c.json", wave="G05")]
        self.assertEqual(self.run_cli(*base, "--watch", one, wave="G05", environment="campus", rooms=rooms).returncode, 2)
        run = self.run_cli(*base, "--watch", both[0], "--watch", both[1], wave="G05", environment="campus", rooms=rooms)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(self.campus_args()[self.campus_args().index("--scope") + 1], "campus")
        self.assertIn("2026-12-21-g05-reconnect-2.json", self.listing(self.results))

    def test_g05_needs_expect_rooms_equal_to_the_list(self):
        self.prepare("G05")
        (self.journal / "G05-host.csv").write_text("t,cpu\n")
        both = ["--watch", self.watch("lab", ("K05", "K06"), wave="G05")]
        common = ("--server", "hub-central", *both)
        self.assertEqual(self.run_cli(*common, wave="G05").returncode, 2)  # --expect-rooms yo'q
        self.assertEqual(self.run_cli(*common, "--expect-rooms", "100", wave="G05").returncode, 2)  # ro'yxatda 2 xona
        self.assertEqual(self.run_cli(*common, "--expect-rooms", "2", wave="G05").returncode, 0)  # lab: kichik N mumkin
        self.wipe()
        three = self.work / "rooms3.txt"
        three.write_text(f"{ROOM_A}\n{ROOM_B}\n00000000-0000-4000-8000-000000000003\n")
        run = self.run_cli(*common, "--expect-rooms", "100", wave="G05", environment="campus", rooms=three)
        self.assertEqual(run.returncode, 2)  # 3 xonali ro'yxat 100 deb o'tmaydi
        self.assertEqual(self.run_cli(*common, "--expect-rooms", "3", wave="G05", environment="campus", rooms=three).returncode, 2)
        self.assertEqual(self.run_cli("--expect-rooms", "5").returncode, 2)  # G01 da ham mos kelmasa rad
        self.assert_nothing_written()

    def test_wave_scale_passed_steps_never_reach_results(self):
        self.campus_cfg(status="passed")
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 2)
        self.assertIn("passed", run.stderr)
        self.assert_nothing_written()
        self.wipe()
        self.assertEqual(self.run_cli(environment="campus", watch=False).returncode, 2)
        # watch va host dalillari ham to'lqin miqyosida `passed` bo'lmasligi kerak
        self.campus_cfg()
        run = self.run_cli("--watch", self.watch("campus", status="passed"), environment="campus", watch=False)
        self.assertEqual(run.returncode, 2)
        self.assert_nothing_written()

    def test_full_campus_g05_may_keep_passed_steps(self):
        rooms = self.work / "rooms100.txt"
        rooms.write_text("".join("00000000-0000-4000-8000-%012d\n" % n for n in range(1, 101)))
        self.prepare("G05")
        (self.journal / "G05-host.csv").write_text("t,cpu\n")
        self.campus_cfg(status="passed")
        self.stub(host={"status": "passed"})
        watches = ["--watch", self.watch("campus", ("K05",), "passed", "a.json", "G05"),
                   "--watch", self.watch("campus", ("K06",), "passed", "b.json", "G05")]
        run = self.run_cli("--server", "hub-central", "--expect-rooms", "100", *watches, wave="G05", environment="campus",
                           rooms=rooms)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn("--stage", self.calls("sample_host")[0])  # faqat 100 xonali campus G05 to'liq

    def test_g04_needs_host_samples_and_server_name_on_campus(self):
        self.prepare("G04")
        run = self.run_cli(wave="G04", environment="campus")
        self.assertEqual(run.returncode, 2)  # --server yo'q
        self.assertIn("--server", run.stderr)
        run = self.run_cli("--server", "hub-central", wave="G04", environment="campus")
        self.assertEqual(run.returncode, 2)  # G04-host.csv yo'q
        self.assertEqual(self.calls("sample_host"), [])
        (self.journal / "G04-host.csv").write_text("t,cpu\n")
        run = self.run_cli("--server", "hub-central", wave="G04", environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr)
        call = json.loads(self.calls("sample_host")[0].split(" ", 1)[1])
        self.assertEqual(call[0], "summarize")
        self.assertIn(str(self.journal / "G04-host.csv"), call)
        self.assertIn("--central", call)
        self.assertEqual(call[call.index("--server") + 1], "hub-central")
        self.assertEqual(call[call.index("--from") + 1], "2026-12-21T03:00:00Z")
        self.assertEqual(call[call.index("--stage") + 1], "G04")  # to'liq kampus emas: K08/K09 partial qoladi
        self.assertIn("2026-12-21-g04-host.json", self.listing(self.results))

    def test_g04_on_lab_lists_the_skipped_host_step(self):
        self.prepare("G04")
        run = self.run_cli(wave="G04")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("K08/K09 (--server)", run.stdout)
        self.assertEqual(self.calls("sample_host"), [])

    def test_server_outside_g04_g05_is_refused_without_bash_array_errors(self):
        run = self.run_cli("--server", "hub-central")
        self.assertEqual(run.returncode, 2)
        self.assertNotIn("unbound variable", run.stderr)
        self.assertEqual(self.run_cli("--host-csv", str(self.journal / "x.csv")).returncode, 2)
        self.assertEqual(self.run_cli().returncode, 0)  # --server yo'q: bo'sh massiv bash 3.2 da ham yiqilmaydi

    # --- campus muhiti (I7) ---
    def test_campus_refuses_lab_markers_and_missing_hardware_ids(self):
        bad = [{"devices": ["macbook-lab"]}, {"devices": ["PC-01"], "note": "Wine rehearsal"}, {"server": "x"},
               {"devices": []}, {"hosts": ["nsmig-hub"]}]
        for conditions in bad:
            self.assertEqual(self.run_cli(environment="campus", conditions=conditions).returncode, 2, conditions)
        self.clock.write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["my-macbook"]}))
        self.assertEqual(self.run_cli(environment="campus").returncode, 2)
        self.assertEqual(self.calls("psql"), [])
        self.assertEqual(self.run_cli(conditions={"x": 1}).returncode, 0)  # lab da kerak emas

    # --- shartlar ---
    def test_conditions_record_wave_room_count_window_and_keep_devices(self):
        self.assertEqual(self.run_cli().returncode, 0)
        args = self.campus_args()
        conditions = json.loads(args[args.index("--conditions") + 1])
        self.assertEqual((conditions["wave"], conditions["roomCount"]), ("G01", 2))
        self.assertEqual(conditions["devices"], ["PC-01", "PC-02"])
        self.assertEqual(conditions["window"], {"from": "2026-12-21T03:00:00Z", "to": "2026-12-21T13:00:00Z",
                                                "spanHours": 10.0})
        self.assertEqual(args[args.index("--scope") + 1], "room")
        self.assertEqual(args[args.index("--rooms-file") + 1], str(self.rooms))
        self.assertEqual(args[args.index("--wave") + 1], "G01")
        self.assertNotIn("--", args[args.index("--teacher") + 2:])  # `--` orqali qo'shimcha argument o'tkazilmaydi

    def test_extra_arguments_cannot_be_passed_through(self):
        run = self.run_cli("--", "--environment", "lab", environment="campus")
        self.assertEqual(run.returncode, 2)
        self.assertEqual(self.calls("campus_report"), [])

    # --- fix round 2 ---
    def wipe_results_only(self):
        for leftover in [*self.lab.iterdir(), *self.results.iterdir(), *self.journal.glob("*-report-*.csv")]:
            leftover.unlink()

    def test_file_check_ref_is_mandatory_on_campus_and_is_hashed(self):
        run = self.run_cli(environment="campus", ref=False)
        self.assertEqual(run.returncode, 2)
        self.assertIn("FILE CHECK NOT RUN", run.stderr)
        for bad in (self.work / "yoq.txt", self.work):
            self.assertEqual(self.run_cli("--file-check-ref", str(bad), environment="campus", ref=False).returncode, 2)
        empty = self.work / "empty.txt"
        empty.write_text(" \n")
        self.assertEqual(self.run_cli("--file-check-ref", str(empty), environment="campus", ref=False).returncode, 2)
        self.assertEqual(self.calls("psql"), [])
        self.assert_nothing_written()
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr)
        args = self.campus_args()
        check = json.loads(args[args.index("--conditions") + 1])["fileCheck"]
        self.assertEqual(check["source"], "operator")
        self.assertEqual(check["sha256"], hashlib.sha256(self.ref.read_bytes()).hexdigest())
        self.wipe()
        self.assertEqual(self.run_cli("--skip-file-check", files_lost=None).returncode, 0)  # lab skip o'zgarmagan
        self.wipe()
        self.assertEqual(self.run_cli("--skip-file-check", "--file-check-ref", str(self.ref), files_lost=None).returncode, 2)
        self.wipe()
        self.assertEqual(self.run_cli(ref=False).returncode, 0)  # lab mashqida ref ixtiyoriy
        doc = json.loads((self.lab / "2026-12-21-g01-campus.json").read_text())
        self.assertIsNone(doc["conditions"]["fileCheck"]["sha256"])

    def test_authoritative_stop_record_lives_outside_the_checkout_and_blocks_every_checkout(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli(environment="campus"))
        auth = self.stop_dir / "G01-2026-12-21-stop.json"
        self.assertTrue(auth.exists())
        self.assertEqual(json.loads(auth.read_text())["wave"], "G01")
        self.assertTrue((self.results / "2026-12-21-g01-stop.json").exists())  # dalil yonidagi nusxa
        # boshqa checkout: ichki nusxa yo'q, lekin vakolatli yozuv rad etadi
        self.wipe_results_only()
        self.campus_cfg()
        before = len(self.calls("psql"))
        run = self.run_cli(environment="campus")
        self.assert_stop(run)
        self.assertIn("G01-2026-12-21-stop.json", run.stdout)
        self.assertEqual(len(self.calls("psql")), before)
        auth.unlink()
        self.assertEqual(self.run_cli(environment="campus").returncode, 0)

    def test_lab_rehearsal_stop_never_blocks_a_campus_day(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())
        self.assertEqual(self.listing(self.stop_dir), ["lab-G01-2026-12-21-stop.json"])
        self.wipe_results_only()
        self.campus_cfg()
        self.assertEqual(self.run_cli(environment="campus").returncode, 0)

    def test_stop_banner_and_exit_3_survive_an_unwritable_stop_record(self):
        blocker = self.work / "not-a-dir"
        blocker.write_text("x")
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        run = self.run_cli(extra_env={"NETSCHOOL_STOP_DIR": str(blocker / "sub")})
        self.assert_stop(run)
        self.assertIn("STOP RECORD NOT WRITTEN", run.stderr)
        self.assertTrue((self.lab / "2026-12-21-g01-stop.json").exists())  # dalil yonidagi nusxa baribir yoziladi
        self.assertTrue((self.lab / "2026-12-21-g01-campus.json").exists())

    def test_stop_dir_inside_the_checkout_is_refused(self):
        run = self.run_cli(extra_env={"NETSCHOOL_STOP_DIR": str(self.tree / "docs/poc/stop")})
        self.assertEqual(run.returncode, 2)
        self.assertEqual(self.calls("psql"), [])

    def test_temp_files_do_not_survive_success_failure_or_stop(self):
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(self.listing(self.tmp), [])
        self.wipe()
        self.assertEqual(self.run_cli(extra_env={"STUB_PSQL_RC": "3"}).returncode, 2)
        self.assertEqual(self.listing(self.tmp), [])
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())
        self.assertEqual(self.listing(self.tmp), [])

    def test_watch_must_belong_to_the_wave_and_date(self):
        for kw in ({"wave": "G02"}, {"date": "2026-12-20"}):
            run = self.run_cli("--watch", self.watch("lab", **kw), watch=False)
            self.assertEqual(run.returncode, 2, kw)
        bare = self.work / "bare.json"
        bare.write_text(json.dumps({"schema": "netschool-evidence/1", "environment": "lab", "date": "2026-12-21",
                                    "steps": [{"id": "K05", "status": "partial"}]}))
        self.assertEqual(self.run_cli("--watch", str(bare), watch=False).returncode, 2)  # conditions.wave yo'q
        self.assertEqual(self.calls("psql"), [])

    def test_nan_and_infinite_counts_are_not_numbers(self):
        nan, inf = float("nan"), float("inf")
        for k10 in ([nan, nan, nan], [0, nan, nan], [0, inf, inf], [0, 60, nan]):
            self.campus_cfg(steps=clean(K10=k10))
            self.assertEqual(self.run_cli().returncode, 2, k10)
            self.assert_nothing_written()

    def test_stale_stage_leftovers_are_removed_but_a_live_run_is_kept(self):
        dead = subprocess.Popen(["true"])
        dead.wait()
        old = self.lab / f".stage-{dead.pid}-campus.json"
        mine = self.lab / f".stage-{os.getpid()}-campus.json"
        old.write_text("{}")
        mine.write_text("{}")
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertFalse(old.exists())
        self.assertTrue(mine.exists())
        self.assertIn("eski qoldiq", run.stderr)
        mine.unlink()

    # --- fix round 3 ---
    def test_campus_preflights_the_stop_dir_before_any_measurement(self):
        (self.work / ".netschool").write_text("fayl, katalog emas")  # $HOME/.netschool katalog bo'lib yaratilolmaydi
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 2)
        self.assertIn("to'xtatish katalog", run.stderr)
        self.assertEqual(self.calls("psql"), [])
        self.assert_nothing_written()

    def test_campus_creates_the_stop_dir_privately_and_prints_and_records_its_path(self):
        run = self.run_cli(environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(stat.S_IMODE(self.stop_dir.stat().st_mode), 0o700)
        expected = self.stop_dir / "G01-2026-12-21-stop.json"
        self.assertIn(f"to'xtatish yozuvi (vakolatli): {expected}", run.stdout)
        doc = json.loads((self.results / "2026-12-21-g01-campus.json").read_text())
        self.assertEqual(doc["conditions"]["stopRecord"], str(expected))
        self.assertEqual(self.listing(self.stop_dir), [])  # sinov fayli qoldirilmaydi

    def test_campus_refuses_a_temporary_or_mktemp_looking_stop_dir_override(self):
        for target in (self.work / "stop", Path("/tmp/rollout-stop"), Path("/var/tmp/x"), self.tmp / "stop",
                       Path("/srv/ops/tmpab12cd/stop"), Path("/srv/ops/wave.AbC123/stop")):
            run = self.run_cli(environment="campus", extra_env={"NETSCHOOL_STOP_DIR": str(target)})
            self.assertEqual(run.returncode, 2, target)
            self.assertIn("NETSCHOOL_STOP_DIR", run.stderr)
        self.assertEqual(self.calls("psql"), [])
        # lab mashqida vaqtinchalik katalog mumkin (mashq campus kunini to'smaydi)
        self.assertEqual(self.run_cli(extra_env={"NETSCHOOL_STOP_DIR": str(self.work / "stop")}).returncode, 0)

    def test_campus_accepts_a_permanent_stop_dir_override(self):
        shared = Path.home() / f".wave-day-test-{os.getpid()}"
        self.addCleanup(shutil.rmtree, shared, True)
        run = self.run_cli(environment="campus", extra_env={"NETSCHOOL_STOP_DIR": str(shared / "stop")})
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(shared.joinpath("stop").is_dir())
        self.assertFalse(self.stop_dir.exists())

    def test_unset_home_is_a_clear_exit_2_not_an_unbound_variable(self):
        for environment in ("campus", "lab"):
            run = self.run_cli(environment=environment, remove_env=("HOME", "NETSCHOOL_STOP_DIR", "NETSCHOOL_LAB_EVIDENCE"))
            self.assertEqual(run.returncode, 2, environment)
            self.assertIn("HOME", run.stderr)
            self.assertNotIn("unbound variable", run.stderr)
        self.assertEqual(self.calls("psql"), [])

    def test_file_check_ref_must_be_newer_than_the_window_end_and_not_in_the_future(self):
        for iso in ("2026-12-21T12:59:00+00:00", "2026-12-20T09:00:00+00:00", "2099-01-01T00:00:00+00:00"):
            self.touch_ref(self.ref, iso)
            for environment in ("campus", "lab"):
                run = self.run_cli(environment=environment)
                self.assertEqual(run.returncode, 2, (iso, environment))
                self.assertRegex(run.stderr, r"--to|kelajak")
        self.assertEqual(self.calls("psql"), [])
        self.touch_ref(self.ref, "2026-12-21T13:00:00+00:00")  # aynan --to: chegarada ruxsat
        self.assertEqual(self.run_cli(environment="campus").returncode, 0)

    def test_file_check_ref_is_documented_as_an_unverified_audit_trail(self):
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("AUDIT IZI", text)
        self.assertNotIn("yetmaydi", text)
        self.assertIn("Task 22", text)
        self.assertIn("TEKSHIRILMAGAN", text)

    def test_stale_cleanup_treats_a_live_process_of_another_user_as_alive(self):
        # pid 1 boshqa foydalanuvchiniki (root): kill -0 EPERM beradi, lekin jarayon tirik.
        theirs = self.lab / ".stage-1-campus.json"
        theirs.write_text("{}")
        run = self.run_cli()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(theirs.exists())
        self.assertNotIn(".stage-1-", run.stderr)

    def test_a_malformed_rerun_of_a_stopped_wave_still_prints_the_stop_banner(self):
        self.campus_cfg(steps=clean(K12=[1, 60, 60]))
        self.assert_stop(self.run_cli())
        self.campus_cfg()
        run = self.run_cli(journal=False, files_lost=None)  # --dir, --from, --clock ... yo'q
        self.assert_stop(run)
        self.assertEqual(self.run_cli("--bogus").returncode, 3)
        self.assertEqual(self.run_cli(wave="G06").returncode, 2)  # to'lqin yaroqsiz: kod 2
        self.assertEqual(self.run_cli(date="2026-13-01").returncode, 2)
        self.assertEqual(self.run_cli(environment="staging").returncode, 2)
        self.assertEqual(self.run_cli(wave="G02").returncode, 2)  # boshqa to'lqin to'xtatilmagan, jurnali yo'q

    def test_help_exits_zero(self):
        run = subprocess.run([BASH, str(SCRIPT), "--help"], capture_output=True, encoding="utf-8", timeout=20)
        self.assertEqual(run.returncode, 0)
        self.assertIn("--environment", run.stdout)
        self.assertIn("--files-lost", run.stdout)


def stamp(seconds):
    moment = datetime(2026, 12, 21, 3, 0, 0, tzinfo=timezone.utc) + timedelta(seconds=seconds)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z"


def device(n):
    return "10000000-0000-4000-8000-%012d" % n


REPORT_COLUMNS = ["kind", "room_id", "lesson_id", "command_id", "type", "issued_at", "device_id", "sent_at", "acknowledged_at",
                  "finished_at", "status", "r_acknowledged", "r_succeeded", "r_failed", "r_ack_after_final",
                  "lesson_room_id", "device_room_id", "total", "window_from", "window_to"]


class RealCollectorTest(WaveDayBase):
    """Haqiqiy campus_report.py, reconnect_watch.py, evidence.py va haqiqiy shakldagi hisobot CSV, jurnal va fanout bilan.
    Faqat psql (tayyor CSV beradi) soxta; sample_host.py uchun faqat `--help` shartnomasi tekshiriladi."""

    def setUp(self):
        super().setUp()
        mig = self.tree / "scripts/migration"
        for name in ("campus_report.py", "reconnect_watch.py", "sample_host.py"):
            (mig / name).write_text((REPO / "scripts/migration" / name).read_text(encoding="utf-8"), encoding="utf-8")
        self.rooms.write_text(f"{ROOM_A}\n{ROOM_B}\n")
        self.write_inputs()

    def write_inputs(self, foreign=False, wave="G01"):
        rows, sends, beats = [], [], []
        base_ms = datetime(2026, 12, 21, 3, 1, tzinfo=timezone.utc).timestamp() * 1000
        for index, room in enumerate((ROOM_A, ROOM_B)):
            command = "20000000-0000-4000-8000-%012d" % (index + 1)
            sends.append(f"{command},{room},{base_ms:.0f},9.5")
            for n in range(3):
                dev = device(index * 3 + n + 1)
                beats.append([dev, stamp(50), stamp(51), room])
                other = ROOM_B if (foreign and index == 0 and n == 0) else room  # xato manzil: dars xonasi boshqa
                rows.append(dict.fromkeys(REPORT_COLUMNS, "") | dict(
                    kind="target", room_id=room, lesson_id="30000000-0000-4000-8000-%012d" % (index + 1),
                    command_id=command, type="message.show", issued_at=stamp(60), device_id=dev, sent_at=stamp(60.01),
                    acknowledged_at=stamp(60.04), finished_at=stamp(60.1), status="succeeded", r_acknowledged=1,
                    r_succeeded=1, r_failed=0, r_ack_after_final=0, lesson_room_id=other, device_room_id=room))
        rows.append(dict.fromkeys(REPORT_COLUMNS, "") | dict(kind="total", total=len(rows), window_from=stamp(0),
                                                             window_to=stamp(36000)))
        self.report = self.work / "psql-report.csv"
        with self.report.open("w", encoding="utf-8", newline="") as out:
            writer = csv.DictWriter(out, fieldnames=REPORT_COLUMNS)
            writer.writeheader()
            writer.writerows(rows)
        header = "command_id,room_id,sent_at_ms,http202_ms\n"
        (self.journal / f"{wave}-fanout-2026-12-21.csv").write_text(header + "\n".join(sends) + "\n")
        with (self.journal / f"{wave}-heartbeat-2026-12-21.csv").open("w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            writer.writerow(["device_id", "heartbeat_at", "polled_at", "room_id"])
            writer.writerow(["#start", "", stamp(-60), ""])
            writer.writerows(beats)
            writer.writerow(["#end", "", stamp(36060), ""])
            writer.writerow(["#gaps", "", "", ""])

    def real_run(self, *args, **kw):
        return self.run_cli(*args, extra_env={"STUB_REPORT_FILE": str(self.report)}, **kw)

    def test_real_help_flags_match_what_wave_day_probes(self):
        for command, flags in ((["campus_report.py"], CAMPUS_FLAGS), (["sample_host.py", "summarize"], HOST_FLAGS)):
            text = subprocess.run(["python3", "-I", str(REPO / "scripts/migration" / command[0]), *command[1:], "--help"],
                                  capture_output=True, encoding="utf-8", check=True).stdout
            for flag in flags:
                self.assertRegex(text, rf"(^|[^\w-]){flag}([^\w-]|$)", f"{command} {flag}")

    def test_real_lab_run_passes_conditions_through_and_writes_the_rooms_csv_with_online(self):
        run = self.real_run()
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        doc = json.loads((self.lab / "2026-12-21-g01-campus.json").read_text())
        self.assertEqual(doc["conditions"]["wave"], "G01")
        self.assertEqual(doc["conditions"]["roomCount"], 2)
        self.assertEqual(doc["conditions"]["fileCheck"]["source"], "operator")
        self.assertEqual(doc["environment"], "lab")
        steps = {s["id"]: s for s in doc["steps"]}
        self.assertEqual([(steps[k]["expected"], steps[k]["observed"]) for k in ("K10", "K11", "K12")], [(6, 6)] * 3)
        with (self.lab / "2026-12-21-g01-campus-rooms.csv").open() as handle:
            rows = list(csv.DictReader(handle))
        self.assertEqual({r["room_id"]: r["online"] for r in rows}, {ROOM_A: "3", ROOM_B: "3"})
        self.assertTrue(any(line.startswith("target,") for line in self.report.read_text().splitlines()))

    def test_real_campus_run_keeps_wave_scale_steps_partial(self):
        run = self.real_run(environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        doc = json.loads((self.results / "2026-12-21-g01-campus.json").read_text())
        self.assertEqual(doc["environment"], "campus")
        self.assertTrue(doc["steps"])
        # haqiqiy kollektor o'zi `partial` yozadi (scale_only); wave-day buni faqat tekshiradi (passed bo'lsa kod 2).
        self.assertEqual({s["status"] for s in doc["steps"]}, {"partial"})
        self.assertEqual(doc["steps"][0]["details"]["wave"], {"id": "G01", "rooms": 2, "fullCampus": False})

    def test_real_wrong_room_delivery_stops_the_wave(self):
        self.write_inputs(foreign=True)
        run = self.real_run(environment="campus")
        self.assert_stop(run)
        self.assertIn("K12", run.stdout)
        doc = json.loads((self.results / "2026-12-21-g01-campus.json").read_text())
        self.assertTrue(doc["stop"])
        self.assertTrue((self.stop_dir / "G01-2026-12-21-stop.json").exists())

    def test_real_lost_files_stop_the_wave(self):
        run = self.real_run(environment="campus", files_lost="2")
        self.assert_stop(run)
        self.assertIn("yo'qolgan fayllar = 2", run.stdout)
        doc = json.loads((self.results / "2026-12-21-g01-campus.json").read_text())
        self.assertEqual(doc["conditions"]["fileCheck"]["filesLost"], 2)

    def host_samples(self, wave, host="hub-central", step=5):
        path = self.journal / f"{wave}-host.csv"
        with path.open("w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            writer.writerow(["at", "source", "metric", "value"])
            writer.writerow([stamp(-step), "proc", "#start", json.dumps({"host": host, "interval": step, "cores": 16,
                                                                         "memTotalKiB": int(32 * 1024 * 1024 * 0.97)})])
            for t in range(0, 36000 + 2 * step, step):
                for metric, value in (("cpu_pct", 40.0), ("mem_used_pct", 50.0), ("busy_cores", 6.4),
                                      ("nic_rx_bytes", 1000 * (t + step)), ("nic_tx_bytes", 500 * (t + step))):
                    writer.writerow([stamp(t), "proc", metric, value])
            writer.writerow([stamp(36000 + step), "proc", "#end", ""])

    def test_real_campus_g04_runs_the_real_sample_host_with_stage(self):
        self.write_inputs(wave="G04")
        self.host_samples("G04")
        run = self.real_run("--server", "hub-central", "--expect-rooms", "2", wave="G04", environment="campus")
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        doc = json.loads((self.results / "2026-12-21-g04-host.json").read_text())
        self.assertEqual({s["status"] for s in doc["steps"]}, {"partial"})  # --stage K08/K09 ni yopmaydi
        self.assertEqual(doc["steps"][0]["details"]["stage"], "G04")
        self.assertEqual(doc["conditions"]["server"], {"cores": 16, "ramGiB": 32})
        self.assertEqual(doc["conditions"]["wave"], "G04")

    def test_real_empty_window_is_exit_2(self):
        self.report.write_text(",".join(REPORT_COLUMNS) + "\n")
        run = self.real_run()
        self.assertEqual(run.returncode, 2)
        self.assert_nothing_written()


if __name__ == "__main__":
    unittest.main()
