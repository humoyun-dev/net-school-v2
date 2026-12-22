import contextlib
import csv
import io
import json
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
import sample_host  # noqa: E402

T0 = datetime(2026, 12, 20, 9, 0, 0, tzinfo=timezone.utc)
RELEASE = ["--hub", "1.0.0", "--student", "1.0.0", "--teacher", "1.0.0"]
PROTOCOL = "results/2026-12-20-f02-manual.md"
GIB_KIB = 1024 * 1024


def stat(user, idle):
    return f"cpu  {user} 0 0 {idle} 0 0 0 0 0 0\ncpu0 {user // 2} 0 0 {idle // 2} 0 0 0 0 0 0\ncpu1 {user // 2} 0 0 {idle // 2} 0 0 0 0 0 0\n"


def iso(seconds):
    return (T0 + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z"


class ParsersTest(unittest.TestCase):
    def test_cpu_percent_from_two_proc_stat_readings(self):
        first, cores = sample_host.parse_stat(stat(100, 900))
        second, _ = sample_host.parse_stat(stat(400, 1600))  # 300 band, 700 bo'sh
        self.assertEqual(cores, 2)
        self.assertAlmostEqual(sample_host.cpu_percent(first, second), 30.0)

    def test_iowait_counts_as_idle_and_a_frozen_counter_is_an_error(self):
        first, _ = sample_host.parse_stat("cpu  100 0 0 100 100 0 0 0 0 0\ncpu0 1 0 0 1 1 0 0 0 0 0\n")
        second, _ = sample_host.parse_stat("cpu  200 0 0 100 200 0 0 0 0 0\ncpu0 1 0 0 1 1 0 0 0 0 0\n")
        self.assertAlmostEqual(sample_host.cpu_percent(first, second), 50.0)
        with self.assertRaises(sample_host.PollError):
            sample_host.cpu_percent(first, first)

    def test_memory_share_uses_mem_available(self):
        text = "MemTotal:       32000000 kB\nMemFree:          100000 kB\nMemAvailable:    8000000 kB\nBuffers: 5 kB\n"
        used, total = sample_host.parse_meminfo(text)
        self.assertAlmostEqual(used, 75.0)
        self.assertEqual(total, 32000000)
        with self.assertRaises(sample_host.PollError):
            sample_host.parse_meminfo("MemTotal: 1 kB\n")

    def test_nic_bytes_skip_loopback(self):
        text = ("Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n"
                "    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: 1000 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n"
                "  eth1: 24 1 0 0 0 0 0 0 6 1 0 0 0 0 0 0\n")
        self.assertEqual(sample_host.parse_net(text), (1024, 506))

    def test_ps_cputime_formats(self):
        self.assertAlmostEqual(sample_host.parse_cputime("0:12.50"), 12.5)
        self.assertEqual(sample_host.parse_cputime("1:02:03"), 3723)
        self.assertEqual(sample_host.parse_cputime("2-00:00:01"), 172801)

    def test_pg_lines(self):
        rows = sample_host.parse_pg("outbox_depth|12\nconn.active|3\nwait.Lock.relation|1\nblocked|0\n")
        self.assertEqual(rows, [("outbox_depth", 12.0), ("conn.active", 3.0), ("wait.Lock.relation", 1.0), ("blocked", 0.0)])
        with self.assertRaises(sample_host.PollError):
            sample_host.parse_pg("outbox_depth|bu-son-emas\n")


class RecordTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)

    def record(self, polls, name="r.csv"):
        out = self.dir / name
        queue = iter(polls)
        now = [0.0]

        def poll():
            item = next(queue)
            if isinstance(item, Exception):
                raise item
            return item

        def clock():
            now[0] += 1
            return T0.timestamp() + now[0]

        sample_host.record(poll, out, source="proc", interval=1, host="hub-1", meta={"cores": 16, "memTotalKiB": 32 * GIB_KIB},
                           clock=clock, sleep=lambda s: None, max_polls=len(polls))
        with out.open() as handle:
            return list(csv.reader(handle))

    def test_writes_start_samples_and_end(self):
        rows = self.record([[("cpu_pct", 10.0)], [("cpu_pct", 20.0)]])
        self.assertEqual(rows[0], ["at", "source", "metric", "value"])
        self.assertEqual(rows[1][2], "#start")
        self.assertEqual(json.loads(rows[1][3]), {"host": "hub-1", "interval": 1, "cores": 16, "memTotalKiB": 32 * GIB_KIB})
        self.assertEqual([r[2:] for r in rows[2:4]], [["cpu_pct", "10.0"], ["cpu_pct", "20.0"]])
        self.assertEqual(rows[-1][2], "#end")

    def test_a_failed_poll_is_a_gap_not_a_zero(self):
        rows = self.record([[("cpu_pct", 10.0)], sample_host.PollError("pid yo'q"), [("cpu_pct", 30.0)]])
        self.assertEqual([r[3] for r in rows if r[2] == "cpu_pct"], ["10.0", "30.0"])

    def test_an_existing_file_is_not_overwritten(self):
        self.record([[("cpu_pct", 1.0)]])
        with self.assertRaises(FileExistsError):
            self.record([[("cpu_pct", 2.0)]])

    def test_baseline_poll_without_metrics_writes_no_sample(self):
        rows = self.record([[], [("cpu_pct", 5.0)]])
        self.assertEqual([r[2] for r in rows[2:]], ["cpu_pct", "#end"])


class PsSourceTest(unittest.TestCase):
    def test_ps_source_records_which_process_it_measures(self):
        child = subprocess.Popen(["sleep", "30"])
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        _, meta = sample_host.make_source(f"ps:{child.pid}")
        self.assertEqual((meta["pid"], meta["command"]), (child.pid, "sleep"))  # to'liq yo'l emas

    def test_recording_a_process_that_is_not_there_exits_2(self):
        child = subprocess.Popen(["true"])
        child.wait()
        # `record` mock: yozuv boshlansa sinov cheksiz kutmaydi, yiqiladi.
        with unittest.mock.patch.object(sample_host, "record") as record, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sample_host.run(["record", "--source", f"ps:{child.pid}", "--out", "x.csv"]), 2)
        record.assert_not_called()


class SummarizeTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab")})
        patch.start()
        self.addCleanup(patch.stop)
        self.clock = self.dir / "chrony.json"
        self.clock.write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-1", "driver-1"]}))

    def host_csv(self, name, *, host="hub-1", source="proc", cpu=None, mem=None, seconds=120, cores=16, ram_gib=32,
                 start=0, end=None, skip=(), extra=None, drop_end=False, interval=1, nic=True, base=True):
        """Har soniyada namuna. cpu/mem: son yoki f(t)."""
        cpu = (lambda t: 20.0) if cpu is None else (cpu if callable(cpu) else (lambda t, v=cpu: v))
        mem = (lambda t: 40.0) if mem is None else (mem if callable(mem) else (lambda t, v=mem: v))
        proc = source == "proc"
        path = self.dir / f"{name}.csv"
        with path.open("w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            writer.writerow(["at", "source", "metric", "value"])
            writer.writerow([iso(start), source, "#start", json.dumps({"host": host, "interval": interval, "cores": cores,
                                                                      "memTotalKiB": int(ram_gib * GIB_KIB * 0.97)})])
            for t in range(start + 1, seconds + 1):
                if t in skip:
                    continue
                rows = [("cpu_pct" if proc else "proc_cpu_pct", cpu(t)), ("mem_used_pct" if proc else "proc_mem_pct", mem(t))]
                if not base:
                    rows = []
                if proc and nic:
                    rows += [("busy_cores", cpu(t) / 100 * cores), ("nic_rx_bytes", 1000 * t), ("nic_tx_bytes", 500 * t)]
                for metric, value in [*rows, *(extra(t) if extra else [])]:
                    writer.writerow([iso(t), source, metric, value])
            if not drop_end:
                writer.writerow([iso(seconds if end is None else end), source, "#end", ""])
        return path

    def pg_csv(self, name="pg", *, masked=0, seconds=120):
        def extra(t):
            return [("outbox_depth", t % 7), ("outbox_oldest_age_s", t % 5 + 0.5), ("conn.active", 4), ("conn.idle", 20),
                    ("wait.Lock.relation", 1 if t == 60 else 0), ("blocked", 0), ("masked_sessions", masked)]
        return self.host_csv(name, host="db-1", source="pg", extra=extra, nic=False, base=False)

    def summarize(self, files, *, server=("hub-1",), central=True, environment="lab", expect=0, conditions=None, extra=()):
        out = self.dir / "lab" / "host.json" if environment == "lab" else self.dir / "host.json"
        cond = {"devices": ["pc-1"]} if conditions is None else conditions
        argv = ["summarize", *map(str, files), "--environment", environment, "--protocol", PROTOCOL, "--clock", str(self.clock),
                "--conditions", json.dumps(cond), "--out", str(out), *RELEASE, *extra]
        for name in server:
            argv += ["--server", name]
        if central:
            argv.append("--central")
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            try:
                code = sample_host.run(argv)
            except SystemExit as error:
                code = error.code
        self.assertEqual(code, expect, stderr.getvalue())
        if expect:
            self.assertFalse(out.exists())
            return None
        return json.loads(out.read_text())

    def steps(self, doc):
        return {s["id"]: s for s in doc["steps"]}

    def test_k08_is_the_p95_of_cpu_and_k09_the_max_of_ram(self):
        cpu = lambda t: float(t)  # 1..120: p95 = 114  # noqa: E731
        doc = self.summarize([self.host_csv("h", cpu=cpu, mem=lambda t: 50.0 + t / 10)], environment="campus",
                             conditions={"devices": ["srv-1"]}, expect=0)
        steps = self.steps(doc)
        self.assertEqual((steps["K08"]["stat"], steps["K08"]["value"], steps["K08"]["limit"]), ("p95", 114.0, 70))
        self.assertEqual((steps["K09"]["stat"], steps["K09"]["value"], steps["K09"]["limit"]), ("max", 62.0, 75))
        self.assertEqual(steps["K08"]["status"], "failed")  # 114 > 70
        self.assertEqual(steps["K09"]["status"], "passed")

    def test_two_servers_pick_the_largest_and_both_are_listed(self):
        a = self.host_csv("a", host="hub-1", cpu=30.0, mem=40.0)
        b = self.host_csv("b", host="hub-2", cpu=60.0, mem=70.0)
        doc = self.summarize([a, b], server=("hub-1", "hub-2"), environment="campus", conditions={"devices": ["s1", "s2"]})
        steps = self.steps(doc)
        self.assertEqual((steps["K08"]["value"], steps["K09"]["value"]), (60.0, 70.0))
        listed = {s["name"]: s for s in steps["K08"]["details"]["servers"]}
        self.assertEqual(set(listed), {"hub-1", "hub-2"})
        self.assertEqual(listed["hub-2"]["cpuP95"], 60.0)
        self.assertEqual(steps["K08"]["details"]["worstServer"], "hub-2")

    def test_other_nodes_are_listed_apart_and_never_in_the_central_numbers(self):
        hub = self.host_csv("hub", host="hub-1", cpu=30.0)
        livekit = self.host_csv("lk", host="livekit-1", cpu=95.0)
        doc = self.summarize([hub, livekit], environment="campus", conditions={"devices": ["s1"]})
        steps = self.steps(doc)
        self.assertEqual(steps["K08"]["value"], 30.0)
        nodes = {s["name"]: s["central"] for s in steps["K08"]["details"]["servers"]}
        self.assertEqual(nodes, {"hub-1": True, "livekit-1": False})

    def test_central_stamps_the_measured_hardware_not_the_flag(self):
        doc = self.summarize([self.host_csv("h")], environment="campus", conditions={"devices": ["s1"]})
        self.assertEqual(doc["conditions"]["server"], {"cores": 16, "ramGiB": 32})
        (self.dir / "host.json").unlink()
        doc = self.summarize([self.host_csv("s", cores=8, ram_gib=16)], environment="campus", conditions={"devices": ["s1"]})
        self.assertEqual(doc["conditions"]["server"], {"cores": 8, "ramGiB": 16})

    def test_the_weakest_central_server_sets_the_condition(self):
        doc = self.summarize([self.host_csv("a", host="hub-1"), self.host_csv("b", host="hub-2", cores=8, ram_gib=16)],
                             server=("hub-1", "hub-2"), environment="campus", conditions={"devices": ["s1"]})
        self.assertEqual(doc["conditions"]["server"], {"cores": 8, "ramGiB": 16})

    def test_without_central_the_evidence_has_no_server_condition(self):
        doc = self.summarize([self.host_csv("h")], central=False, environment="campus", conditions={"devices": ["s1"]})
        self.assertNotIn("server", doc["conditions"])
        self.assertIs(self.steps(doc)["K08"]["details"]["central"], False)

    def test_a_hand_written_server_condition_is_refused(self):
        self.summarize([self.host_csv("h")], central=False, environment="campus",
                       conditions={"devices": ["s1"], "server": {"cores": 16, "ramGiB": 32}}, expect=2)
        self.summarize([self.host_csv("h")], environment="campus",
                       conditions={"devices": ["s1"], "server": {"cores": 4, "ramGiB": 8}}, expect=2)

    def test_lab_is_partial_and_marked(self):
        doc = self.summarize([self.host_csv("h")])
        self.assertEqual({s["status"] for s in doc["steps"]}, {"partial"})
        self.assertEqual(doc["environment"], "lab")

    def test_a_stage_label_keeps_the_steps_partial_and_is_recorded(self):
        # F02 bosqichi (300/1 000 mijoz) K08/K09 ni yopmaydi: faqat to'liq kampus (G05) yopadi.
        doc = self.summarize([self.host_csv("h")], environment="campus", conditions={"devices": ["srv-1"]},
                             extra=["--stage", "F02-300"])
        self.assertEqual({s["status"] for s in doc["steps"]}, {"partial"})
        self.assertEqual(self.steps(doc)["K08"]["details"]["stage"], "F02-300")
        (self.dir / "host.json").unlink()
        failing = self.summarize([self.host_csv("f", cpu=99.0)], environment="campus", conditions={"devices": ["srv-1"]},
                                 extra=["--stage", "F02-300"])
        self.assertEqual(self.steps(failing)["K08"]["status"], "failed")  # chegaradan oshgan qadam partial bo'lib yashirinmaydi

    def test_gap_in_the_samples_exits_2(self):
        self.summarize([self.host_csv("h", skip=range(40, 60))], expect=2)
        self.summarize([self.host_csv("h2", skip=(40, 41))])  # 3 s dan kam bo'shliq ruxsat

    def test_truncated_file_without_end_exits_2(self):
        self.summarize([self.host_csv("h", drop_end=True)], expect=2)

    def test_samples_stopping_before_the_end_marker_exit_2(self):
        # Oxirgi 30 s da namuna yo'q, lekin #end yozilgan: jurnal oxirigacha bo'sh.
        self.summarize([self.host_csv("h", skip=range(91, 121))], expect=2)

    def test_empty_or_missing_inputs_exit_2(self):
        empty = self.dir / "empty.csv"
        empty.write_text("at,source,metric,value\n")
        self.summarize([empty], expect=2)
        self.summarize([self.dir / "yoq.csv"], expect=2)
        no_samples = self.host_csv("n", skip=range(1, 121))
        self.summarize([no_samples], expect=2)

    def test_unknown_server_name_exits_2(self):
        self.summarize([self.host_csv("h")], server=("hub-9",), expect=2)

    def test_outside_lab_only_whole_machine_samples_count(self):
        self.summarize([self.host_csv("p", source="ps")], environment="campus", conditions={"devices": ["s1"]}, expect=2)

    def test_lab_accepts_a_process_source_and_says_so(self):
        doc = self.summarize([self.host_csv("p", source="ps", cpu=12.0, mem=3.0)], central=False)
        self.assertEqual(self.steps(doc)["K08"]["details"]["servers"][0]["basis"], "process")
        self.assertEqual(self.steps(doc)["K08"]["value"], 12.0)

    def test_central_needs_whole_machine_samples_even_in_the_lab(self):
        self.summarize([self.host_csv("p", source="ps")], expect=2)

    def test_stage_window_must_be_covered(self):
        csv_path = self.host_csv("h", seconds=120)
        self.summarize([csv_path], extra=["--from", iso(10), "--to", iso(200)], expect=2)
        doc = self.summarize([csv_path], extra=["--from", iso(10), "--to", iso(110)])
        self.assertEqual(doc["steps"][0]["details"]["servers"][0]["window"], {"from": iso(10), "to": iso(110)})

    def test_window_uses_only_its_own_samples(self):
        path = self.host_csv("h", cpu=lambda t: 90.0 if t > 100 else 10.0)
        doc = self.summarize([path], extra=["--from", iso(5), "--to", iso(95)])
        self.assertEqual(self.steps(doc)["K08"]["value"], 10.0)

    def test_nic_bytes_and_busy_cores_are_reported(self):
        doc = self.summarize([self.host_csv("h", cpu=50.0)])
        server = self.steps(doc)["K08"]["details"]["servers"][0]
        self.assertEqual((server["nicRxBytes"], server["nicTxBytes"]), (1000 * 119, 500 * 119))
        self.assertAlmostEqual(server["busyCoresMax"], 8.0)

    def test_nic_counter_reset_exits_2(self):
        path = self.host_csv("h", nic=False, extra=lambda t: [("nic_rx_bytes", 1000 * (t if t < 60 else t - 60)), ("nic_tx_bytes", 1)])
        self.summarize([path], expect=2)

    def test_pg_outbox_connections_waits_and_blocks_are_summarized(self):
        doc = self.summarize([self.host_csv("h"), self.pg_csv()])
        pg = self.steps(doc)["K08"]["details"]["pg"]
        self.assertEqual(pg["outboxDepthMax"], 6)
        self.assertEqual(pg["outboxOldestAgeMaxS"], 4.5)
        self.assertEqual(pg["connectionsMax"], {"active": 4, "idle": 20})
        self.assertEqual(pg["waitsMax"], {"Lock.relation": 1})
        self.assertEqual((pg["blockedMax"], pg["maskedSessionsMax"]), (0, 0))

    def test_masked_pg_sessions_exit_2(self):
        self.summarize([self.host_csv("h"), self.pg_csv(masked=3)], expect=2)

    def test_pg_gap_exits_2(self):
        pg = self.pg_csv()
        lines = pg.read_text().splitlines()
        kept = [l for l in lines if not (iso(30) <= l.split(",")[0] < iso(60) and "#" not in l)]
        pg.write_text("\n".join(kept) + "\n")
        self.summarize([self.host_csv("h"), pg], expect=2)

    def test_two_files_for_the_same_host_and_source_exit_2(self):
        self.summarize([self.host_csv("a"), self.host_csv("b")], expect=2)

    def test_help_lists_the_flags_wave_day_expects(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            sample_host.run(["summarize", "--help"])
        for flag in ("--server", "--central", "--environment", "--protocol", "--conditions", "--clock", "--out", "--date",
                     "--hub", "--student", "--teacher"):
            self.assertIn(flag, out.getvalue())

    def test_isolated_interpreter_can_run_the_script(self):
        run = subprocess.run([sys.executable, "-I", str(ROOT / "scripts/migration/sample_host.py"), "summarize", "--help"],
                             capture_output=True, encoding="utf-8")
        self.assertEqual(run.returncode, 0, run.stderr)


class TrendTest(unittest.TestCase):
    """F06: 6 ta 10 daqiqalik bo'lak = 1 soat, namuna har 10 s."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)

    def series(self, levels, *, source="ps", metric=None, skip=lambda t: False, end=None, drop_end=False, value=None, tail=0):
        """levels[i]: i-bo'lakdagi qiymat. value(i, t) berilsa o'sha; tail: oxirgi bo'lakdan keyingi qo'shimcha soniyalar."""
        metric = metric or ("outbox_depth" if source == "pg" else "proc_rss_kib")
        seconds = len(levels) * 600 + tail
        path = self.dir / f"trend-{len(list(self.dir.iterdir()))}.csv"
        with path.open("w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            writer.writerow(["at", "source", "metric", "value"])
            process = {"pid": 4242, "command": "hub"} if source == "ps" else {}
            writer.writerow([iso(0), source, "#start", json.dumps({"host": "hub-1", "interval": 10, **process})])
            for t in range(10, seconds + 1, 10):
                if skip(t):
                    continue
                i = min((t - 1) // 600, len(levels) - 1)
                writer.writerow([iso(t), source, metric, value(i, t) if value else levels[i]])
            if not drop_end:
                writer.writerow([iso(seconds if end is None else end), source, "#end", ""])
        return path

    def trend(self, path, *, column="rss", bucket="10m", start=0, stop=3600, expect=0, argv=None):
        argv = argv or ["trend", str(path), "--column", column, "--bucket", bucket, "--from", iso(start), "--to", iso(stop)]
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(stdout):
            try:
                code = sample_host.run(argv)
            except SystemExit as error:
                code = error.code
        self.assertEqual(code, expect, stderr.getvalue() + stdout.getvalue())
        if expect == 2:
            self.assertEqual(stdout.getvalue(), "")  # o'lchanmagan yurishdan natija chiqmaydi
            return stderr.getvalue()
        doc = json.loads(stdout.getvalue())
        self.assertEqual(doc["result"], "failed" if expect else "passed")
        return doc

    def test_trend_flat_passes(self):
        doc = self.trend(self.series([5000] * 6))
        self.assertEqual((doc["medians"], doc["longestRise"], doc["hours"], doc["host"]), ([5000] * 6, 1, 1.0, "hub-1"))

    def test_trend_prints_which_process_the_rss_file_measured(self):
        doc = self.trend(self.series([5000] * 6))
        self.assertEqual((doc["pid"], doc["command"]), (4242, "hub"))
        self.assertNotIn("pid", self.trend(self.series([0] * 6, source="pg"), column="outbox_depth"))

    def test_trend_monotonic_fails(self):
        doc = self.trend(self.series([1000, 1050, 1100, 1150, 1200, 1250]), expect=1)
        self.assertEqual((doc["longestRise"], doc["column"], doc["bucket"]), (6, "rss", "10m"))

    def test_trend_spike_then_flat_passes(self):
        # Oxirgi bo'lak birinchisidan 30 % katta, lekin ketma-ket o'sish yo'q.
        self.trend(self.series([1000, 4000, 1300, 1300, 1300, 1300]))

    def test_trend_five_rising_buckets_are_not_enough(self):
        self.assertEqual(self.trend(self.series([1000, 1200, 1400, 1600, 1800, 1000]))["longestRise"], 5)

    def test_trend_exactly_ten_percent_passes(self):
        self.trend(self.series([1000, 1020, 1040, 1060, 1080, 1100]))
        self.trend(self.series([1000, 1020, 1040, 1060, 1080, 1101]), expect=1)

    def test_trend_a_high_warm_up_bucket_does_not_hide_a_later_climb(self):
        self.trend(self.series([2000, 1000, 1100, 1200, 1300, 1400, 1500]), stop=4200, expect=1)

    def test_trend_step_then_slow_climb_fails_on_the_whole_run(self):
        self.trend(self.series([1000, 3000, 2000, 2001, 2002, 2003, 2004, 2005]), stop=4800, expect=1)

    def test_trend_outbox_from_zero(self):
        self.trend(self.series([0, 1, 2, 3, 4, 5], source="pg"), column="outbox_depth", expect=1)
        self.trend(self.series([0] * 6, source="pg"), column="outbox_depth")

    def test_trend_uses_the_median_not_the_peaks(self):
        peaks = lambda i, t: 100000 * (i + 1) if t % 600 == 100 else 5000  # noqa: E731
        self.assertEqual(self.trend(self.series([0] * 6, value=peaks))["medians"], [5000] * 6)

    def test_trend_remainder_joins_the_last_bucket_and_outside_the_window_is_ignored(self):
        path = self.series([1000] * 6, tail=900, value=lambda i, t: 9000 if t > 3350 else 1000)
        self.assertEqual(self.trend(path, stop=3900)["medians"], [1000] * 5 + [9000])  # 3000-3900 bitta bo'lak
        self.assertEqual(self.trend(path, stop=3600)["medians"], [1000] * 6)  # 3351-3600 yarimdan kam: mediana 1000

    def refused(self, because, path, **kwargs):
        self.assertIn(because, self.trend(path, expect=2, **kwargs))

    def test_trend_hours_are_rounded_down(self):
        # 7 soat 59 daqiqa 46 s "8.0" ko'rinmaydi: runbook `hours` kamida 8 bo'lishini talab qiladi.
        path = self.series([1000] * 48)
        self.assertEqual(self.trend(path, bucket="1h", stop=28786)["hours"], 7.99)

    def test_trend_fewer_than_six_whole_buckets_exits_2(self):
        path = self.series([1000] * 6)
        self.refused("kamida 6", path, stop=3590)
        self.refused("kamida 6", path, bucket="1h")

    def test_trend_a_csv_shorter_than_the_claimed_run_exits_2(self):
        path = self.series([1000] * 6)
        self.refused("qoplamaydi", path, stop=8 * 3600)
        self.refused("qoplamaydi", path, start=-600)
        self.refused("uzilish", self.series([1000] * 6, skip=lambda t: t > 1800))  # #end to'liq, namunalar yo'q

    def test_trend_a_gap_or_a_vanished_process_exits_2(self):
        self.refused("uzilish", self.series([1000] * 6, skip=lambda t: 1800 < t < 1900))
        self.refused("uzilish", self.series([1000] * 6, skip=lambda t: t > 3500))
        self.refused("#end", self.series([1000] * 6, drop_end=True))
        self.refused("zombi", self.series([1000] * 6, value=lambda i, t: 0 if t > 3000 else 1000))

    def test_trend_two_recordings_in_one_file_exit_2(self):
        path = self.series([1000] * 6)
        lines = path.read_text().splitlines(keepends=True)
        path.write_text("".join(lines + lines[1:]))
        self.refused("#start", path)

    def test_trend_a_corrupt_csv_is_unmeasured_not_failed(self):
        path = self.series([1000] * 6)
        path.write_text(path.read_text() + '"yarim')
        self.refused("sample_host:", path)

    def test_trend_wrong_source_for_the_column_exits_2(self):
        # docker: konteyner qayta ishga tushsa uzilish qolmaydi, RSS esa noldan boshlanadi.
        self.refused("faqat `ps`", self.series([1000] * 6, source="docker"))
        self.refused("faqat `ps`", self.series([1000] * 6, source="proc", metric="mem_used_pct"))
        self.refused("faqat `ps`", self.series([1] * 6, source="pg"))
        self.refused("faqat `pg`", self.series([1000] * 6), column="outbox_depth")

    def test_trend_bad_arguments_exit_2(self):
        path = self.series([1000] * 6)
        for bucket in ("1d", "0m", "soat"):
            self.refused("--bucket", path, bucket=bucket)
        self.refused("bo'sh bo'lak", path, bucket="1s")  # namunadan mayda bo'lak
        self.refused("--from", path, argv=["trend", str(path), "--column", "rss", "--bucket", "10m"])  # da'vo qilingan oyna yo'q


if __name__ == "__main__":
    unittest.main()
