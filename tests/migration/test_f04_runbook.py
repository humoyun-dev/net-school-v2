"""F04 runbook'ining buyruqlari (docs/poc/migration-f-load.md) hujjat matnidan olinib, soxta ssh va docker bilan yurgiziladi."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
from test_campus_report import iso  # noqa: E402
from test_evidence import netprobe_run  # noqa: E402
from test_f03_runbook import samples  # noqa: E402

SCRIPT = ROOT / "native/media/test-interop.sh"
SECRET = "f04-sinov-siri-0123456789abcdef0123456789"


def section():
    text = (ROOT / "docs/poc/migration-f-load.md").read_text(encoding="utf-8")
    return text[text.index("\n## F04 "):]


def blocks(step, lang="sh"):
    """F04 ichidagi «### <step>.» bo'limining `lang` bloklari."""
    text = section()
    text = text[text.index(f"\n### {step}. "):]
    end = text.find("\n### ", 1)
    return re.findall(rf"```{lang}\n(.*?)```", text if end < 0 else text[:end], re.S)


def fake(path, body):
    path.write_text("#!/usr/bin/env bash\n" + body)
    path.chmod(0o755)


class F04Test(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        (self.dir / "bin").mkdir()
        # Hubdagi `docker compose ps` va `inspect` javob beradi; boshqa chaqiruv = skript tekshiruvlardan o'tdi (kod 42).
        fake(self.dir / "bin/docker", '''echo "$*" >> "$F04/docker.log"
case "$1 $2" in
  "compose ps") echo abc123 ;;
  "inspect -f") [[ $4 == abc123 ]] && echo 172.20.0.5 ;;
  rm*|network*) ;;
  *) exit 42 ;;
esac
''')
        # `ssh host "buyruq"` buyruqni shu yerda yurgizadi; tunnel chaqiruvi faqat yoziladi.
        fake(self.dir / "bin/ssh", '''if [[ $1 == -f ]]; then echo "$*" >> "$F04/tunnel.log"; exit 0; fi
exec bash -c "$2"
''')
        fake(self.dir / "bin/scp", 'cp "${1#*:}" "$2"\n')
        self.env = {**os.environ, "PATH": f"{self.dir / 'bin'}:{os.environ['PATH']}", "F04": str(self.dir),
                    "HOME": str(self.dir), "NETSCHOOL_LAB_EVIDENCE": str(self.dir)}
        for name in ("LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"):
            self.env.pop(name, None)

    def bash(self, script, **env):
        return subprocess.run(["bash", "-c", script], cwd=self.dir, capture_output=True, text=True, timeout=60,
                              env={**self.env, **env})

    def test_load_commands_reach_docker_without_printing_the_secret(self):
        hub = self.dir / "hub/infra/compose"
        hub.mkdir(parents=True)
        (hub / ".env").write_text(f"LIVEKIT_API_KEY=k1\nLIVEKIT_API_SECRET={SECRET}\n")
        (hub / "secrets").mkdir()
        (hub / "secrets/hub-ca.pem").write_text("ca\n")
        (self.dir / "native/media").mkdir(parents=True)
        shutil.copy(SCRIPT, self.dir / "native/media/test-interop.sh")
        script = "\n".join(blocks(3))
        self.assertIn("HUB_REPO=/opt/net-school", script)
        done = self.bash(script.replace("HUB_REPO=/opt/net-school", f"HUB_REPO={self.dir / 'hub'}"))
        self.assertEqual(done.stdout.count("kod=42"), 2, done.stdout + done.stderr)  # sinov yurishi va yuk
        self.assertIn("127.0.0.1:7880:172.20.0.5:7880", (self.dir / "tunnel.log").read_text())
        calls = (self.dir / "docker.log").read_text()
        self.assertIn("run --cpus=0 --memory=0 --memory-swap=0 --pids-limit=-1 -d --network host", calls)
        self.assertEqual(done.stdout.count("YUK YAROQSIZ"), 2, done.stdout + done.stderr)  # ikkala yurish o'z logini hukmlaydi
        self.assertNotIn("No such file", done.stderr)
        logs = "".join((self.dir / name).read_text() for name in ("f04-trial.log", "f04-load.log"))
        self.assertNotIn(SECRET, calls + done.stdout + done.stderr + logs)

    def test_external_mode_refuses_before_touching_docker(self):
        ca = self.dir / "hub-ca.pem"
        ca.write_text("ca\n")
        keys = {"LIVEKIT_API_KEY": "k1", "LIVEKIT_API_SECRET": SECRET}
        good = ["--classroom", "--url", "wss://hub:8443", "--ca", str(ca), "--lab-hub"]
        cases = {
            "lab-hub yo'q": ([a for a in good if a != "--lab-hub"], keys),
            "kalit yo'q": (good, {}),
            "CA yo'q": (["--classroom", "--url", "wss://hub:8443", "--lab-hub"], keys),
            "CA fayli yo'q": (["--classroom", "--url", "wss://hub:8443", "--ca", "yoq.pem", "--lab-hub"], keys),
            "TLS siz url": (["--classroom", "--url", "ws://hub:7880", "--ca", str(ca), "--lab-hub"], keys),
            "tarmoqda ochiq admin": (good + ["--admin-url", "http://10.0.0.5:7880"], keys),
            "nol xona": (["--classroom", "--rooms", "0"], keys),
            "qiymatsiz": (["--classroom", "--rooms"], keys),
            "url siz ca": (["--classroom", "--ca", str(ca)], keys),
            "boshqa rejimda rooms": (["--nest", "--rooms", "2"], keys),
        }
        for name, (args, env) in cases.items():
            with self.subTest(name):
                done = subprocess.run(["bash", str(SCRIPT), *args], cwd=self.dir, capture_output=True, text=True,
                                      timeout=30, env={**self.env, **env})
                self.assertEqual(done.returncode, 2, done.stderr)
        self.assertFalse((self.dir / "docker.log").exists())

    def test_report_commands_write_evidence_that_closes_nothing(self):
        (self.dir / "scripts").symlink_to(ROOT / "scripts")
        out = self.dir / "f04"
        out.mkdir()
        for n in range(31):
            run = netprobe_run(f"PC-{n:02d}", startedAt=iso(200), finishedAt=iso(801))
            (out / f"netprobe-PC-{n:02d}.json").write_text(json.dumps(run))
        for host in ("hub-1", "load-1"):
            samples(out / f"f04-{host}.csv", host, "proc",
                    lambda t: [("cpu_pct", 20), ("mem_used_pct", 40), ("busy_cores", 3), ("nic_rx_bytes", t), ("nic_tx_bytes", t)], until=1400)
        script, = blocks(6)
        done = self.bash(script, FROM=iso(110), TO=iso(1310))
        self.assertIn("kod=0", done.stdout, done.stdout + done.stderr)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        for name in ("net", "host"):
            data = json.loads((out / f"2027-01-15-f04-{name}.json").read_text())
            self.assertEqual({s["status"] for s in data["steps"]}, {"partial"}, name)

    def test_window_and_samplers_start_before_the_probes(self):
        text = section()
        step = text[text.index("\n### 4. "):text.index("\n### 5. ")]
        probe = step.index(".\\NetProbe.exe --to")
        self.assertLess(step.index("\npython3 scripts/migration/sample_host.py record"), probe)
        self.assertLess(step.index("\npython3 scripts/migration/sample_host.py record"), step.index("\nFROM=$(date"))
        self.assertLess(step.index("\nFROM=$(date"), probe)
        self.assertGreater(step.index("\nTO=$(date"), probe)

    def test_load_verdict_tells_lost_frames_from_a_broken_load(self):
        verdict, = [block for block in blocks(3) if "YAROQSIZ" in block]
        sources = (ROOT / "native/media/classroom_test.go").read_text(encoding="utf-8")
        # t.Fatal* JAMI dan oldin to'xtatadi; bu yerda yurish davom etadigan xatolar.
        messages = re.findall(r'(?:t\.Errorf|errors\.New|fmt\.Errorf)\("((?:[^"\\]|\\.)*)"', sources)
        lost = [m for m in messages if "yo'qoldi" in m]
        cleanup = [m for m in messages if "o'chiril" in m]  # xona yukdan keyin o'chiriladi
        broken = [m for m in messages if m not in lost + cleanup and m != "%s: %v"]
        self.assertEqual((len(lost), len(cleanup)), (1, 2))
        self.assertGreaterEqual(len(broken), 9)

        def line(message):
            return "    classroom_test.go:1: " + re.sub("%[dsv]", "7", message) + "\n"

        header = line("ID | olingan | yetishmagan | AU indekslari | tartib xatosi | takror | noma'lum | kech")
        fine = (header + line("xona-01: stdin EOF: 31/31 jarayon xatosiz chiqdi, SFU xonasida 0 ishtirokchi")
                + line("xona-01: kadr olgan 30/30 | yo'qotish 1/2842 AU | tartib 0, takror 0, noma'lum 0"))
        total = line("JAMI: kadr olgan tomoshabin 30/30") + "--- FAIL: TestClassroom (1.00s)\n"

        def judge(log):
            (self.dir / "f04-load.log").write_text(log, encoding="utf-8")
            out = self.bash(f"{verdict}\nhukm f04-load.log").stdout
            self.assertNotEqual("yuk yaroqli" in out, "YUK YAROQSIZ" in out, out)
            return "yuk yaroqli" in out

        self.assertTrue(judge(fine + total))
        self.assertTrue(judge(fine + line(lost[0]) + total))
        self.assertTrue(judge(fine + total + line(cleanup[0])))
        self.assertFalse(judge(fine + line(lost[0])), "JAMI siz log: sinov oxirigacha bormagan")
        for message in broken:
            with self.subTest(message):
                self.assertFalse(judge(fine + line(message) + total))

    def test_netprobe_options_in_the_runbook_exist(self):
        program = (ROOT / "tests/migration/NetProbe/Program.cs").read_text(encoding="utf-8")
        used = {option for line in section().splitlines() if "NetProbe" in line
                for option in re.findall(r"(?<=\s)--[a-z-]+", line.split("NetProbe", 1)[1])
                if "dotnet publish" not in line}
        self.assertGreaterEqual(used, {"--self-test", "--echo", "--to", "--room", "--seconds", "--out"})
        for option in used:
            self.assertIn(f'"{option}"', program)


if __name__ == "__main__":
    unittest.main()
