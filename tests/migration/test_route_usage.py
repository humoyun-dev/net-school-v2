"""route_usage.py sinovlari: fallback hisobi, Electron'ga xos yo'llar va «o'qilmagan kirish 0 emas» qoidasi."""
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


def line(minute, path="/api/v1/me", fallback=False, client="node", count=1, method="GET"):
    at = (START + timedelta(minutes=minute)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return (f'2026/12/21 08:00:00 route_usage at={at} method={method} pattern="{path}" '
            f'fallback={"true" if fallback else "false"} client="{client}" count={count}')


def day(*extra, minutes=range(2, 368, 5)):
    """6 soatlik oynani qoplaydigan 5 daqiqalik yozuvlar va qo'shimcha qatorlar."""
    return "".join(f"{row}\n" for row in [*(line(m, path="/api/v1/healthz", client="curl/8.5") for m in minutes), *extra])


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

    def refused(self, *logs, **kwargs):
        code, body, output = self.run_tool(*logs, **kwargs)
        self.assertEqual((code, body), (2, None), output)
        return output

    def test_no_fallback_passes(self):
        code, body, output = self.run_tool(self.log(day()))
        self.assertEqual(code, 0, output)
        step = body["steps"][0]
        self.assertEqual((step["id"], step["value"], step["limit"], step["status"]), ("fallbackHits", 0, 0, "passed"))
        self.assertEqual(body["conditions"]["window"], {"from": FROM, "to": TO})
        self.assertEqual(body["routeUsage"]["routes"]["GET /api/v1/healthz"]["calls"], 74)

    def test_fallback_calls_are_summed_across_files(self):
        first = self.log(day(line(10, "/api/v1/old", True, count=3)), "a.log")
        second = self.log(day(line(20, "/api/v1/old", True, "", 2), line(25, "/api/v1/old")), "b.log")
        code, body, output = self.run_tool(first, second)
        self.assertEqual(code, 1, output)
        self.assertEqual((body["steps"][0]["value"], body["steps"][0]["status"]), (5, "failed"))
        self.assertEqual(body["routeUsage"]["routes"]["GET /api/v1/old"],
                         {"calls": 6, "fallbackCalls": 5, "clients": {"node": 4, "": 2}})

    def test_lab_is_partial(self):
        code, body, output = self.run_tool(self.log(day()), environment="lab")
        self.assertEqual(code, 0, output)
        self.assertEqual(body["steps"][0]["status"], "partial")

    def test_electron_only_routes(self):
        log = self.log(day(
            line(1, "/a", client="node"), line(1, "/a", client="Electron/33.2.0"),
            line(1, "/b", client="node"), line(1, "/b", client=""),  # .NET va node:https UA yubormaydi
            line(1, "/c", client="node"), line(1, "/c", client="Mozilla/5.0"),
            line(1, "/d", client="nodemon/1", method="POST"),
            line(1, "/e", client='we\\"ird', method="M-SEARCH")))
        code, body, output = self.run_tool(log)
        self.assertEqual(code, 0, output)
        self.assertEqual(body["routeUsage"]["electronOnly"], ["GET /a"])
        self.assertEqual(body["routeUsage"]["unidentifiedCalls"], 2)
        self.assertIn("to'liq emas", output)

    def test_prefixes_crlf_and_other_lines(self):
        content = "hub-1  | 2026/12/21 08:00:00 [abc] GET /x: boom\n" + day(
            "hub-1  | " + line(3, "/api/v1/old", True), "2026-12-21T03:04:00.1Z " + line(4, "/api/v1/old", True))
        code, body, output = self.run_tool(self.log(content.replace("\n", "\r\n")))
        self.assertEqual((code, body["steps"][0]["value"]), (1, 2), output)

    def test_unreadable_input_is_not_zero(self):
        good = self.log(day(), "good.log")
        cases = {
            "missing": [self.dir / "nope.log"],
            "directory": [self.dir],
            "empty": [self.log("", "empty.log")],
            "no usage lines (Nest)": [self.log("[Nest] 1  - LOG [RouterExplorer] Mapped {/api/v1/me, GET} route\n", "n.log")],
            "one good, one without lines": [good, self.log("2026/12/21 08:00:00 listening\n", "other.log")],
            "gzip": [self.log(b"\x1f\x8b\x08\x00\xff\n", "g.log")],
            "utf-16": [self.log(day().encode("utf-16"), "u.log")],
            "utf-16 appended": [self.log(day().encode() + (line(1, fallback=True) + "\n").encode("utf-16-le") + b"\n", "m.log")],
            "cut mid-line": [self.log(day()[:-1], "cut.log")],
            "bad byte inside the marker": [self.log(
                day().encode() + line(1, fallback=True).encode().replace(b"usage", b"us\xffge") + b"\n", "x.log")],
        }
        for name, logs in cases.items():
            with self.subTest(name):
                self.refused(*logs)

    def test_malformed_line_is_not_skipped(self):
        ok = line(1, "/api/v1/old", True)
        cases = {
            "missing field": ok.replace(' client="node"', ""),
            "extra field": ok + " x=1",
            "cut": ok[:-9],
            "zero count": ok.replace("count=1", "count=0"),
            "bad count": ok.replace("count=1", "count=many"),
            "bad flag": ok.replace("fallback=true", "fallback=1"),
            "bad time": ok.replace("2026-12-21T", "2026-13-21T"),
            "two records in one line": ok[:60] + ok,
            "emitter error": "2026/12/21 08:00:00 route_usage flush failed",
        }
        for name, broken in cases.items():
            with self.subTest(name):
                self.assertIn("hub.log", self.refused(self.log(day(broken))))

    def test_window_must_be_covered(self):
        cases = {
            "gap": {"minutes": [m for m in range(2, 368, 5) if not 100 < m < 110]},
            "starts late": {"minutes": range(12, 368, 5)},
            "ends early": {"minutes": range(2, 355, 5)},
            "lines from another day": {"minutes": range(1442, 1808, 5)},
        }
        for name, kwargs in cases.items():
            with self.subTest(name):
                self.assertIn("route_usage", self.refused(self.log(day(**kwargs))))

    def test_window_arguments(self):
        log = self.log(day())
        self.assertIn("time zone", self.refused(log, start="2026-12-21T08:00:00"))
        self.refused(log, start=TO, end=FROM)
        self.refused(log, start=FROM, end=FROM, environment="lab")
        self.refused(log, end="2026-12-21T09:00:00+05:00")  # campus uchun 6 soatdan kam
        code, _, output = self.run_tool(log, end="2026-12-21T09:00:00+05:00", environment="lab")
        self.assertEqual(code, 0, output)


if __name__ == "__main__":
    unittest.main()
