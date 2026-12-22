"""route_usage.py sinovlari: fallback hisobi, Electron'ga xos yo'llar va «o'qilmagan yoki qoplanmagan davr 0 emas» qoidasi.

Rad etish sinovlari sababni ham tekshiradi: boshqa tekshiruv tasodifan rad etgani yetarli emas.
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import route_usage  # noqa: E402

START = datetime(2026, 12, 21, 3, 0, tzinfo=timezone.utc)
FROM, TO = "2026-12-21T08:00:00+05:00", "2026-12-21T14:00:00+05:00"  # 03:00Z..09:00Z
MINUTES = range(-3, 368, 5)  # -3: --from dan oldingi xulosa; 362: --to dan keyingisi


def stamp(minute):
    return (START + timedelta(minutes=minute)).strftime("%Y-%m-%dT%H:%M:%SZ")


def call(path, fallback=False, client="node", count=1, method="GET"):
    return f'method={method} pattern="{path}" fallback={"true" if fallback else "false"} client="{client}" count={count}'


HEALTHZ = call("/api/v1/healthz", client="curl/8.5")
ME = call("/api/v1/me", client="curl/8.5")
OLD = call("/api/v1/old", fallback=True)


def flush(minute, *calls, hub="hub-1", since=-10, final=False):
    """Bitta flush: yozuvlar va ularning soni bilan xulosa qatori."""
    head = f"2026/12/21 08:00:00 route_usage hub={hub} since={stamp(since)} at={stamp(minute)}"
    return [*(f"{head} {row}" for row in calls), f"{head} records={len(calls)}{' final=true' if final else ''}"]


def text(rows):
    return "".join(f"{row}\n" for row in rows)


def day(extra=None, minutes=MINUTES, calls=(HEALTHZ, ME), **kwargs):
    """6 soatlik oynani qoplaydigan 5 daqiqalik flush'lar; `extra` = {daqiqa: qo'shimcha chaqiruvlar}."""
    return text(row for minute in minutes for row in flush(minute, *calls, *(extra or {}).get(minute, ()), **kwargs))


class RouteUsageTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab")})
        patch.start()
        self.addCleanup(patch.stop)
        self.runs = 0

    def log(self, content, name="hub.log"):
        path = self.dir / name
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        return path

    def run_tool(self, *logs, environment="campus", start=FROM, end=TO):
        self.runs += 1
        out = self.dir / ("lab" if environment == "lab" else "out") / f"usage-{self.runs}.json"
        argv = [*map(str, logs), "--from", start, "--to", end, "--environment", environment,
                "--protocol", "results/2026-12-21-x-manual.md", "--hub", "1.0.0", "--student", "1.0.0",
                "--teacher", "1.0.0", "--conditions", '{"hosts": ["hub-1"]}', "--out", str(out)]
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = route_usage.run(argv)
        body = json.loads(out.read_text()) if out.exists() else None
        return code, body, stdout.getvalue() + stderr.getvalue()

    def refused(self, *logs, why, **kwargs):
        code, body, output = self.run_tool(*logs, **kwargs)
        self.assertEqual((code, body), (2, None), output)
        self.assertIn(why, output)

    def test_no_fallback_passes(self):
        code, body, output = self.run_tool(self.log(day()))
        self.assertEqual(code, 0, output)
        step = body["steps"][0]
        self.assertEqual((step["id"], step["value"], step["limit"], step["status"]), ("fallbackHits", 0, 0, "passed"))
        self.assertEqual(body["conditions"]["window"], {"from": FROM, "to": TO})
        usage = body["routeUsage"]
        self.assertEqual(usage["hubs"], ["hub-1"])
        self.assertEqual(usage["routes"]["GET /api/v1/healthz"]["calls"], len(MINUTES))
        self.assertEqual((usage["electronOnly"], usage["unidentifiedCalls"]), ([], 0))

    def test_fallback_calls_are_summed_across_hubs(self):
        first = self.log(day({12: [call("/api/v1/old", True, count=3)]}), "a.log")
        second = self.log(day({22: [call("/api/v1/old", True, "", 2)], 27: [call("/api/v1/old")]}, hub="hub-2"), "b.log")
        code, body, output = self.run_tool(first, second)
        self.assertEqual(code, 1, output)
        self.assertEqual((body["steps"][0]["value"], body["steps"][0]["status"]), (5, "failed"))
        self.assertEqual(body["routeUsage"]["hubs"], ["hub-1", "hub-2"])
        self.assertEqual(body["routeUsage"]["routes"]["GET /api/v1/old"],
                         {"calls": 6, "fallbackCalls": 5, "clients": {"node": 4, "": 2}})

    def test_rotated_files_split_inside_a_flush(self):
        rows = day().splitlines()
        code, _, output = self.run_tool(self.log(text(rows[:100]), "a.log"), self.log(text(rows[100:]), "b.log"))
        self.assertEqual(code, 0, output)

    def test_lab_is_partial(self):
        code, body, output = self.run_tool(self.log(day()), environment="lab")
        self.assertEqual(code, 0, output)
        self.assertEqual(body["steps"][0]["status"], "partial")

    def test_electron_only_routes(self):
        log = self.log(day({12: [
            call("/a", client="node"), call("/a", client="Electron/33.2.0"),
            call("/b", client="node"), call("/b", client="curl/8.5"),
            call("/d", client="nodemon/1", method="POST"), call("/e", client='we\\"ird', method="M-SEARCH")]}))
        code, body, output = self.run_tool(log)
        self.assertEqual(code, 0, output)
        self.assertEqual(body["routeUsage"]["electronOnly"], ["GET /a"])
        self.assertNotIn("electronOnlyReason", body["routeUsage"])

    def test_electron_only_is_unknown_with_unidentified_clients(self):
        for agent in ("", "Mozilla/5.0"):  # node:https va .NET UA yubormaydi; desktop qobig'i brauzerdek
            with self.subTest(agent=agent):
                code, body, output = self.run_tool(self.log(day({12: [call("/a"), call("/x", client=agent)]})))
                self.assertEqual(code, 0, output)
                usage = body["routeUsage"]
                self.assertEqual((usage["electronOnly"], usage["unidentifiedCalls"]), (None, 1))
                self.assertIn("unknown", usage["electronOnlyReason"])
                self.assertIn("noma'lum", output)

    def test_prefixes_crlf_and_other_lines(self):
        content = "hub-1  | 2026/12/21 08:00:00 [abc] GET /x: boom\n" + day({12: [OLD], 17: [OLD]}).replace(
            "2026/12/21 08:00:00 route_usage", "hub-1  | 2026-12-21T03:04:00.1Z route_usage")
        code, body, output = self.run_tool(self.log(content.replace("\n", "\r\n")))
        self.assertEqual((code, body["steps"][0]["value"]), (1, 2), output)

    def test_nestproxy_line_is_a_fallback_hit(self):
        row = "2026/12/21 08:00:00 nestproxy: GET /api/v1/devices/4f2a9c: dial tcp: connection refused\n"
        code, body, output = self.run_tool(self.log(day() + row))
        self.assertEqual(code, 1, output)
        self.assertEqual((body["steps"][0]["value"], body["routeUsage"]["nestproxyLines"]), (1, 1))
        self.assertNotIn("4f2a9c", json.dumps(body))  # xom yo'l dalilga ko'chmaydi

    def test_unreadable_input_is_not_zero(self):
        good = self.log(day(), "good.log")
        cases = {
            "missing": ("No such file", [self.dir / "nope.log"]),
            "directory": ("Is a directory", [self.dir]),
            "empty": ("cut-off", [self.log("", "empty.log")]),
            "Nest log": ("no route_usage lines",
                         [self.log("[Nest] 1  - LOG [RouterExplorer] Mapped {/api/v1/me, GET} route\n", "n.log")]),
            "one without lines": ("no route_usage lines",
                                  [good, self.log("2026/12/21 08:00:00 listening\n", "other.log")]),
            "gzip": ("utf-8", [self.log(b"\x1f\x8b\x08\x00\xff\n", "g.log")]),
            "utf-16": ("utf-8", [self.log(day().encode("utf-16"), "u.log")]),
            "utf-16 appended": ("UTF-16", [self.log(
                day().encode() + text(flush(367, OLD)).encode("utf-16-le") + b"\n", "m.log")]),
            "cut mid-line": ("cut-off", [self.log(day()[:-1], "cut.log")]),
            "bad byte": ("utf-8", [self.log(day().encode().replace(b"usage", b"us\xffge", 1), "x.log")]),
        }
        for name, (why, logs) in cases.items():
            with self.subTest(name):
                self.refused(*logs, why=why)

    def test_malformed_line_is_not_skipped(self):
        ok, summary = flush(12, OLD)[0], flush(12)[0]
        cases = {
            "missing field": ok.replace(' client="node"', ""),
            "no hub": ok.replace("hub=hub-1 ", ""),
            "no since": ok.replace(f"since={stamp(-10)} ", ""),
            "extra field": ok + " x=1",
            "cut": ok[:-9],
            "zero count": ok.replace("count=1", "count=0"),
            "bad count": ok.replace("count=1", "count=many"),
            "bad flag": ok.replace("fallback=true", "fallback=1"),
            "bad at": ok.replace("at=2026-12-21T", "at=2026-13-21T"),
            "bad since": ok.replace("since=2026-12-21T", "since=2026-12-41T"),
            "two records in one line": ok[:60] + ok,
            "bad record total": summary.replace("records=0", "records=x"),
            "bad final": summary + " final=false",
            "emitter error": "2026/12/21 08:00:00 route_usage flush failed",
            "method in the pattern": ok.replace('pattern="/', 'pattern="GET /'),
            "empty pattern": ok.replace('pattern="/api/v1/old"', 'pattern=""'),
        }
        for name, broken in cases.items():
            with self.subTest(name):
                self.refused(self.log(day() + broken + "\n"), why="does not match the contract")

    def test_incomplete_flush_is_refused(self):
        rows = day({12: [OLD]}).splitlines()
        old = next(i for i, row in enumerate(rows) if "/api/v1/old" in row)
        cases = {
            "lost record": rows[:old] + rows[old + 1:],
            "lost summary": rows[:old + 1] + rows[old + 2:],
            "starts mid-record": [rows[0][45:], *rows[1:]],
            "stops before the summary": rows + flush(372, ME)[:1],
            "more records than promised": rows[:old] + [rows[old]] + rows[old:],
        }
        for name, broken in cases.items():
            with self.subTest(name):
                self.refused(self.log(text(broken)), why="incomplete flush")

    def test_restart_needs_final_flush_and_start_summary(self):
        before = [row for m in range(-3, 98, 5) for row in flush(m, HEALTHZ, ME)]
        stop, begin = flush(100, ME, final=True), flush(101, since=101)
        after = [row for m in range(106, 368, 5) for row in flush(m, HEALTHZ, ME, since=101)]
        code, _, output = self.run_tool(self.log(text(before + stop + begin + after)))
        self.assertEqual(code, 0, output)
        for name, rows in {"killed: no final flush": before + begin + after,
                           "no start summary": before + stop + after}.items():
            with self.subTest(name):
                self.refused(self.log(text(rows)), why="lost counts")

    def test_coverage_is_per_hub(self):
        full = self.log(day(), "a.log")
        cases = {
            "half the window": (range(-3, 180, 5), "hub hub-2: route_usage summaries do not reach"),
            "gap": ([m for m in MINUTES if not 100 < m < 110], "hub hub-2: no route_usage summary between"),
            "starts late": (range(12, 368, 5), "hub hub-2: route_usage summaries do not reach"),
        }
        for name, (minutes, why) in cases.items():
            with self.subTest(name):
                self.refused(full, self.log(day(minutes=minutes, hub="hub-2"), "b.log"), why=why)

    def test_window_must_be_covered(self):
        cases = {
            "gap": ([m for m in MINUTES if not 100 < m < 110], "no route_usage summary between"),
            "starts late": (range(12, 368, 5), "do not reach"),
            "nothing at or before --from": (range(2, 368, 5), "do not reach"),
            "ends early": (range(-3, 355, 5), "do not reach"),
            "another day": (range(1437, 1808, 5), "do not reach"),
        }
        for name, (minutes, why) in cases.items():
            with self.subTest(name):
                self.refused(self.log(day(minutes=minutes)), why=why)

    def test_window_without_real_calls_is_refused(self):
        cases = {
            "idle": [day(calls=())],
            "healthz only": [day(calls=(HEALTHZ,))],
            "real calls only before --from": [day({-3: [ME]}, calls=(HEALTHZ,))],
            "one of two hubs unused": [day(), day(calls=(HEALTHZ,), hub="hub-2")],
        }
        for name, contents in cases.items():
            with self.subTest(name):
                logs = [self.log(content, f"{i}.log") for i, content in enumerate(contents)]
                self.refused(*logs, why="except healthz")

    def test_healthz_only_window_written_with_the_method_does_not_pass(self):
        """ServeMux naqshida usul ham bor ("GET /..."): bunday emitter healthz qoidasini chetlab o'tmasin."""
        probe = call("GET /api/v1/healthz", client="curl/8.5")
        self.refused(self.log(day(calls=(probe,))), why="does not match the contract")

    def test_window_arguments(self):
        log = self.log(day())
        self.refused(log, start="2026-12-21T08:00:00", why="time zone")
        self.refused(log, start=TO, end=FROM, why="--to must be after")
        self.refused(log, start=FROM, end=FROM, environment="lab", why="--to must be after")
        self.refused(log, end="2026-12-21T09:00:00+05:00", why="at least 6 hours")
        code, _, output = self.run_tool(log, end="2026-12-21T09:00:00+05:00", environment="lab")
        self.assertEqual(code, 0, output)

    def test_unexpected_errors_are_not_exit_1(self):
        """1 «eski yo'l ishlatilgan» degani: kutilmagan xato hech qachon 1 bo'lib chiqmaydi."""
        log = self.log(day())
        self.refused(log, end="9999-12-31T23:59:59Z", why="route_usage")
        with unittest.mock.patch.object(route_usage, "parse_log", side_effect=OverflowError("boom")):
            self.refused(log, why="boom")

    def test_contract_in_the_docstring(self):
        examples = [row.strip() for row in route_usage.__doc__.splitlines() if row.strip().startswith("route_usage hub=")]
        records, summaries, _ = route_usage.parse_log(self.log(text(examples)))
        self.assertEqual((len(records), len(summaries)), (1, 1))
        contract = " ".join(route_usage.__doc__.split())
        for rule in ("chegaralangan naqsh", "xom yo'l", "tashqi handlerda", "upstream sozlanmagan", "faqat /api emas",
                     "8444", "usulsiz", "bitta `at`", "count=0", "uzatishdan oldin"):
            self.assertIn(rule, contract)

    def test_ci_runs_this_file(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("- run: python3 tests/migration/test_route_usage.py", workflow)


if __name__ == "__main__":
    unittest.main()
