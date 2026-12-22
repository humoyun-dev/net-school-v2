"""F03 runbook'ining 7- va 8-qadamlari (docs/poc/migration-f-load.md) hujjat matnidan olinib, soxta kirishlar bilan yurgiziladi."""
import csv
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from datetime import timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
from test_campus_report import COLUMNS, T0, device, iso  # noqa: E402

RUNBOOK = ROOT / "docs/poc/migration-f-load.md"
ROOMS, SEATS, MESSAGES = 100, 30, 20
K02 = (0, 60)  # oyna: T0 dan soniyalar
K03 = (200, 300)


def block(step):
    """F03 «Har topologiya» ro'yxatidagi `step`-bandning birinchi sh bloki."""
    text = RUNBOOK.read_text(encoding="utf-8")
    text = text[text.index("### Har topologiya"):text.index("### Solishtirish")]
    item = text[text.index(f"\n{step}. "):]
    body = item[item.index("```sh\n") + 6:]
    return textwrap.dedent(body[:body.index("   ```")])


def uid(kind, n):
    return "%d0000000-0000-4000-8000-%012d" % (kind, n)


def ms(seconds):
    return (T0 + timedelta(seconds=seconds)).timestamp() * 1000


def write_csv(path, header, rows):
    with path.open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        writer.writerow(header)
        writer.writerows(rows)


def phase(directory, name, rooms, window, frames):
    """Bitta bosqich: psql hisoboti va fanout jurnali; kadrlar `frames` ga qo'shiladi. Hamma nishon 100 ms da ACK."""
    rows, sends = [], []
    for r in range(rooms):
        for m in range(MESSAGES):
            command, sent = uid(3 if rooms == 1 else 4, r * MESSAGES + m), window[0] + 10 + m
            sends.append((command, uid(1, r), f"{ms(sent):.0f}", 12.5))
            for seat in range(SEATS):
                who = device(r * SEATS + seat)
                row = dict(kind="target", room_id=uid(1, r), lesson_id=uid(2, r), command_id=command, type="message.show",
                           issued_at=iso(sent + 0.01), device_id=who, sent_at=iso(sent + 0.02),
                           acknowledged_at=iso(sent + 0.1), finished_at=iso(sent + 0.15), status="succeeded",
                           r_acknowledged=1, r_succeeded=1, r_failed=0, r_ack_after_final=0, lesson_room_id=uid(1, r),
                           device_room_id=uid(1, r))
                rows.append([row.get(column, "") for column in COLUMNS])
                frames.append((command, who, f"{ms(sent + 0.05):.0f}"))
    total = dict(kind="total", total=len(rows), window_from=iso(window[0]), window_to=iso(window[1]))
    write_csv(directory / f"report-{name}.csv", COLUMNS, [*rows, [total.get(column, "") for column in COLUMNS]])
    write_csv(directory / f"sends-{name}.csv", ["command_id", "room_id", "sent_at_ms", "http202_ms"], sends)


def samples(path, host, source, metrics, until=320):
    meta = json.dumps({"host": host, "interval": 1, "cores": 16, "memTotalKiB": 32 * 1024 * 1024 - 4096})
    rows = [[iso(100), source, "#start", meta]]
    rows += [[iso(t), source, metric, value] for t in range(101, until + 1) for metric, value in metrics(t)]
    write_csv(path, ["at", "source", "metric", "value"], [*rows, [iso(until), source, "#end", ""]])


class Step7Test(unittest.TestCase):
    def test_profile_starts_on_the_sending_line(self):
        with tempfile.TemporaryDirectory() as scratch:
            home = Path(scratch)
            (home / "bin").mkdir()
            # fanout: kirishlar (kutish), so'ng «yuborish boshlandi». ssh: chaqirilgan paytda qator bor-yo'qligini yozadi,
            # `-n` siz haqiqiy ssh kabi stdin ni o'qib ketadi va profil olinmagandek 2 bilan chiqadi.
            script(home / "fanout", "cat >/dev/null; sleep 1; : >sending; echo '2026/12/22 yuborish boshlandi' >&2; sleep 1")
            script(home / "bin/ssh", '[ "$1" = -n ] || cat >/dev/null\n'
                   '[ -e sending ] && echo "after $*" >>ssh.log || echo "before $*" >>ssh.log\nexit 2')
            (home / "fanout-k03.json").write_text("{}")
            env = {**os.environ, "HOME": str(home), "PATH": f"{home / 'bin'}:{os.environ['PATH']}", "N": "2"}
            # Terminalga qo'yilgandek: bash qatorlarni stdin dan bittalab o'qiydi.
            done = subprocess.run(["bash"], input=block(7) + 'echo "oxiri=${K03_TO:+yozildi}"\n', cwd=home, env=env,
                                  capture_output=True, text=True, timeout=60)
            calls = (home / "ssh.log").read_text().splitlines() if (home / "ssh.log").exists() else []
            self.assertEqual(len(calls), 1, done.stderr)
            self.assertIn(" after ", f" {calls[0]}")
            self.assertIn("profile-capture.sh", calls[0])
            self.assertIn("http://127.0.0.1:6061 http://127.0.0.1:6062", calls[0])
            self.assertIn("f03-pg.env", calls[0])  # SSH sessiyasida PG* muhiti yo'q
            self.assertIn("oxiri=yozildi", done.stdout, "blokning qolgani yurmadi")
            self.assertIn("PROFIL OLINMADI", done.stdout)


def script(path, body):
    path.write_text(f"#!/usr/bin/env bash\n{body}\n")
    path.chmod(0o755)


class Step8Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(scratch.cleanup)
        cls.base = base = Path(scratch.name)
        frames = []
        phase(base, "k02", 1, K02, frames)
        phase(base, "k03", ROOMS, K03, frames)
        write_csv(base / "f03-2gw-frames.csv", ["command_id", "device_id", "received_at_ms"], frames)
        nics = [("nic_rx_bytes", 1000), ("nic_tx_bytes", 500)]
        for name, host in (("host", "hub-1"), ("load", "load-1")):
            samples(base / f"f03-2gw-{name}.csv", host, "proc",
                    lambda t: [("cpu_pct", 20), ("mem_used_pct", 40), ("busy_cores", 3), *((m, v * t) for m, v in nics)])
        samples(base / "f03-2gw-pg.csv", "pg-1", "pg", lambda t: [("outbox_depth", t % 7), ("masked_sessions", 0)])
        (base / "chrony.json").write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-1", "driver-1", "load-1"]}))
        (base / "f03-2gw-sessions.json").write_text("[1500, 1500]\n")
        (base / "bin").mkdir()
        script(base / "bin/psql", f'case "$*" in *"from={iso(K02[0])}"*) cat report-k02.csv ;; *) cat report-k03.csv ;; esac')

    def run_step(self, *, gone=0, agents_exit=0, sends_k03=None):
        """8-qadamni yangi katalogda yurgizadi. `gone` — heartbeat yubormagan (yo'qolgan) qurilmalar soni."""
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        work = Path(scratch.name)
        for source in self.base.iterdir():
            (shutil.copytree if source.is_dir() else shutil.copy)(source, work / source.name)
        (work / "scripts").symlink_to(ROOT / "scripts")
        beats = [[device(n), iso(t), iso(t + 1), uid(1, n // SEATS)]
                 for n in range(ROOMS * SEATS - gone) for t in (*range(-20, 80, 10), *range(180, 320, 10))]
        write_csv(work / "f03-2gw-heartbeats.csv", ["device_id", "heartbeat_at", "polled_at", "room_id"],
                  [["#start", "", iso(-60), ""], *beats, ["#end", "", iso(400), ""], ["#gaps", "", "", ""]])
        (work / "f03-2gw-agents.exit").write_text(f"{agents_exit}\n")
        if sends_k03 is not None:
            (work / "sends-k03.csv").write_text(sends_k03)
        # Hujjatdagi buyruqlar aynan o'zicha: faqat <…> o'rindiqlari to'ldiriladi.
        commands = block(8).replace("<sana>", "2026-12-22").replace("<v>", "1.0.0").replace("<katalog>", "out")
        env = {**os.environ, "PATH": f"{work / 'bin'}:{os.environ['PATH']}", "N": "2",
               "K02_FROM": iso(K02[0]), "K02_TO": iso(K02[1]), "K03_FROM": iso(K03[0]), "K03_TO": iso(K03[1])}
        done = subprocess.run(["bash", "-c", commands], cwd=work, env=env, capture_output=True, text=True, timeout=300)
        written = {name: json.loads(path.read_text())
                   for name in ("k02", "k03", "host")
                   if (path := work / f"out/2026-12-22-f03-2gw-{name}.json").exists()}
        return done, written

    def test_step_8_as_documented(self):
        done, written = self.run_step()
        self.assertEqual(done.returncode, 0, done.stderr + done.stdout)
        self.assertEqual(sorted(written), ["host", "k02", "k03"])
        for doc in written.values():
            self.assertEqual(doc["environment"], "staging")
            self.assertEqual(doc["conditions"]["hosts"], ["hub-1", "load-1"])
            self.assertEqual(doc["conditions"]["sessionsPerGateway"], [1500, 1500])
        steps = {name: {s["id"]: s for s in doc["steps"]} for name, doc in written.items()}
        self.assertEqual((steps["k02"]["K02"]["expected"], steps["k03"]["K03"]["expected"]), (600, 60000))
        # CPU oynasi: K03 ning birinchi yuborishi (210 s) dan oxirgi ACK (229,1 s) gacha, 7-qadamdagi FROM/TO emas.
        hosts = {h["name"]: h for h in steps["host"]["K08"]["details"]["servers"]}
        self.assertEqual(hosts["hub-1"]["window"], {"from": iso(210), "to": iso(229.1)})
        self.assertEqual({name: h["central"] for name, h in hosts.items()}, {"hub-1": True, "load-1": False})

    def test_an_incomplete_run_leaves_no_comparable_evidence(self):
        header = "command_id,room_id,sent_at_ms,http202_ms\n"
        for case in (dict(gone=1000), dict(agents_exit=1), dict(sends_k03=""), dict(sends_k03=header)):
            with self.subTest(**case):
                done, written = self.run_step(**case)
                self.assertNotEqual(done.returncode, 0)
                self.assertFalse({"k03", "host"} & set(written), done.stderr)


if __name__ == "__main__":
    unittest.main()
