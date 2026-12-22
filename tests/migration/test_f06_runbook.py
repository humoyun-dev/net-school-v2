"""F06 runbook'ining 8 soatlik sikli (docs/poc/migration-f-load.md) hujjat matnidan olinib, soxta `fanout` bilan yurgiziladi."""
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

RUNBOOK = Path(__file__).resolve().parents[2] / "docs/poc/migration-f-load.md"


def loop():
    """F06 «8 soat» bandining sh bloki."""
    text = RUNBOOK.read_text(encoding="utf-8")
    text = text[text.index("## F06"):]
    text = text[text.index("### 8 soat"):]
    body = text[text.index("```sh\n") + 6:]
    return textwrap.dedent(body[:body.index("```")])


class HourlyLoopTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        (self.dir / "bin").mkdir()
        # fanout: chaqiruvlarni sanaydi, FAIL_AT-chisida yiqiladi. sleep: kutmaydi, so'ralgan soniyani yozadi.
        self.script("fanout", 'cat >/dev/null; echo x >>calls; [ "$(wc -l <calls)" -ne "${FAIL_AT:-0}" ] || exit 1; echo csv')
        self.script("bin/sleep", 'echo "$1" >>sleeps')
        (self.dir / "fanout-input.json").write_text("{}")

    def script(self, name, body):
        path = self.dir / name
        path.write_text(f"#!/usr/bin/env bash\n{body}\n")
        path.chmod(0o755)

    def run_loop(self, fail_at=0):
        env = {**os.environ, "FAIL_AT": str(fail_at), "PATH": f"{self.dir / 'bin'}:{os.environ['PATH']}"}
        done = subprocess.run(["bash"], input=loop(), cwd=self.dir, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def lines(self, name):
        return (self.dir / name).read_text().splitlines() if (self.dir / name).exists() else []

    def sends(self):
        return sorted(p.name for p in self.dir.glob("f06-sends-*.csv"))

    def test_eight_good_hours_leave_eight_windows_spread_over_eight_hours(self):
        out = self.run_loop()
        self.assertEqual([line.split()[0] for line in self.lines("f06-oynalar.txt")], [str(h) for h in range(1, 9)])
        self.assertEqual(len(self.sends()), 8)
        self.assertNotIn("YAROQSIZ", out)
        # Har kutish sikl boshidan hisoblanadi: oxirgisi T0 + 8 soatdan oldin tugamaydi.
        for hour, seconds in enumerate(map(int, self.lines("sleeps")), 1):
            self.assertTrue(hour * 3600 - 30 <= seconds <= hour * 3600 + 1, f"{hour}-soat: {seconds}")

    def test_a_failed_hour_stops_the_run_and_writes_no_window_for_it(self):
        out = self.run_loop(fail_at=3)
        self.assertEqual(len(self.lines("calls")), 3, "yiqilgandan keyin ham fanout chaqirildi")
        self.assertEqual(len(self.lines("f06-oynalar.txt")), 2)
        self.assertEqual(self.sends(), ["f06-sends-1.csv", "f06-sends-2.csv"])
        self.assertIn("YAROQSIZ", out)

    def test_windows_of_an_earlier_attempt_are_not_counted(self):
        (self.dir / "f06-oynalar.txt").write_text("".join(f"{h} eski eski\n" for h in range(1, 9)))
        self.run_loop(fail_at=3)
        self.assertEqual(len(self.lines("f06-oynalar.txt")), 2)


if __name__ == "__main__":
    unittest.main()
