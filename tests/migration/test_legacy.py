"""legacy-scan.ps1 (soxta faktlar va soxta PC daraxti bilan) va legacy_collect.py sinovlari.

PowerShell qismi `pwsh` bo'lsa o'zida, bo'lmasa lokal .NET SDK konteynerida (tarmoqsiz) yuradi; ikkalasi ham bo'lmasa skip.
NETSCHOOL_SLOT berilsa `docker run` shu o'ram orqali chaqiriladi.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCAN = REPO / "scripts/migration/legacy-scan.ps1"
COLLECT = REPO / "scripts/migration/legacy_collect.py"
IMAGE = os.environ.get("NETSCHOOL_PWSH_IMAGE", "mcr.microsoft.com/dotnet/sdk:10.0.405")
APP = r"C:\Program Files\NetSchool Student"

# nom -> (rol, faktlar, kutilgan chiqish kodi)
CASES = {
    "clean": ("Student", {}, 0),
    "uninstall": ("Student", {"uninstall": [{"displayName": "NetSchool Companion"}]}, 1),
    "teacher_shell": ("Teacher", {"shortcuts": [
        {"name": "NetSchool.lnk", "target": r"C:\Program Files\NetSchool Desktop\NetSchool Desktop.exe",
         "startup": False}]}, 1),
    # To'liq ko'chirilgan .NET PC: yangi mahsulot nomlari (MSI, xizmat, exe, yorliq) eski iz emas.
    "migrated": ("Student", {
        "files": [{"name": n, "path": APP + "\\" + n} for n in ("NetSchool.Student.exe", "NetSchool.Service.exe")],
        "uninstall": [{"displayName": "NetSchool Student", "installLocation": APP,
                       "uninstallString": "MsiExec.exe /X{11111111-1111-1111-1111-111111111111}"}],
        "services": ["NetSchoolStudent"],
        "shortcuts": [{"name": "NetSchool Student.lnk", "target": APP + r"\NetSchool.Student.exe",
                       "startup": False}]}, 0),
    "migrated_teacher": ("Teacher", {
        "uninstall": [{"displayName": "NetSchool Teacher"}],
        "shortcuts": [{"name": "NetSchool Teacher.lnk",
                       "target": r"C:\Users\x\AppData\Local\Programs\NetSchool Teacher\NetSchool.Teacher.exe",
                       "startup": False}]}, 0),
    "foreign": ("Student", {
        "processes": [{"name": "electron.exe", "path": r"C:\Users\x\game\electron.exe"},
                      {"name": "msedgewebview2.exe", "path": r"C:\Program Files (x86)\Microsoft\EdgeWebView\msedgewebview2.exe"}],
        "runValues": [{"name": "OtherApp", "data": r"C:\x\Update.exe --processStart other.exe"}]}, 0),
    "process": ("Student", {"processes": [
        {"name": "NetSchool Companion.exe", "path": r"C:\Program Files\NetSchool\companion\NetSchool Companion.exe"}]}, 1),
    "service_task": ("Student", {"services": ["NetSchoolHelper"],
                                 "tasks": [{"name": "NetSchool Update", "execute": r"C:\NetSchool\Update.exe"}]}, 1),
    "incomplete": ("Student", {"probeErrors": ["files"]}, 2),
    "teacher_userdata": ("Teacher", {"shellDirs": [{"name": "desktop"}]}, 1),
}

FIXTURE_DRIVER = r'''
Set-StrictMode -Version Latest
$out = @{}
foreach ($case in Get-Content -Raw (Join-Path $PSScriptRoot 'cases.json') | ConvertFrom-Json) {
    $name = $case.name
    pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'legacy-scan.ps1') -Role $case.role `
        -Out (Join-Path $PSScriptRoot "$name.out.json") -FactsFile (Join-Path $PSScriptRoot "$name.facts.json") 2>$null | Out-Null
    $out[$name] = $LASTEXITCODE
}
# nisbiy -Out PowerShell joyiga yoziladi; mavjud fayl ustidan yozilmaydi.
New-Item -ItemType Directory (Join-Path $PSScriptRoot 'rel') | Out-Null
Set-Location (Join-Path $PSScriptRoot 'rel')
$facts = Join-Path $PSScriptRoot 'clean.facts.json'
pwsh -NoProfile -NonInteractive -Command "Set-Location '$PWD'; & '$PSScriptRoot/legacy-scan.ps1' -Role Student -Out r.json -FactsFile '$facts'; exit `$LASTEXITCODE" | Out-Null
$out['relative'] = $LASTEXITCODE
pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'legacy-scan.ps1') -Role Student -Out r.json -FactsFile $facts 2>$null | Out-Null
$out['existing'] = $LASTEXITCODE
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'legacy-scan.ps1'), [ref]$null, [ref]$null)
$out['commands'] = @($ast.FindAll({ $args[0] -is [Management.Automation.Language.CommandAst] }, $true) |
    ForEach-Object { $_.GetCommandName() } | Sort-Object -Unique)
$out['functions'] = @($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) |
    ForEach-Object { $_.Name })
$out | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $PSScriptRoot 'fixtures.json')
'''

# Haqiqiy o'qish yo'li (Get-LiveFacts): Windows cmdlet'lari o'rniga shu yerdagi soxtalari, fayllar esa soxta daraxtdan.
LIVE_DRIVER = r'''
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'legacy-scan.ps1'), [ref]$null, [ref]$null)
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.IfStatementAst]) { break }
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -or
        $statement -is [Management.Automation.Language.AssignmentStatementAst]) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}
$pc = Join-Path $PSScriptRoot 'pc'
$env:SystemDrive = $pc
$env:ProgramFiles = Join-Path $pc 'Program Files'
${env:ProgramFiles(x86)} = Join-Path $pc 'none'
$env:ProgramData = Join-Path $pc 'ProgramData'
$env:LOCALAPPDATA = Join-Path $pc 'Users/system/AppData/Local'
$env:APPDATA = Join-Path $pc 'Users/system/AppData/Roaming'
$RecordingRoot = Join-Path $pc 'D/NetSchool/yozuvlar'
function Test-Elevated { $env:FAKE_ELEVATED -eq '1' }
# FAKE_ELEVATED=1 yurishida haqiqiy Test-Wow64 ishlaydi (64-bit: false), 0 da WOW64 taqlid qilinadi.
if ($env:FAKE_ELEVATED -eq '0') { function Test-Wow64 { $true } }
function Get-CimInstance {
    [pscustomobject]@{ Name = 'NetSchool Companion.exe'; ExecutablePath = 'C:\Program Files\NetSchool\companion\NetSchool Companion.exe' }
    # FAKE_ELEVATED=0 yurishida hech kim kirmagan PC ham taqlid qilinadi.
    if (Test-Elevated) { [pscustomobject]@{ Name = 'explorer.exe'; ExecutablePath = 'C:\Windows\explorer.exe' } }
}
function Get-Service { [pscustomobject]@{ Name = 'NetSchoolHelper' }; [pscustomobject]@{ Name = 'Spooler' } }
function Get-ScheduledTask { }
function Get-ChildItem {
    if ("$args" -like '*Registry::HKEY_USERS*') { return }
    Microsoft.PowerShell.Management\Get-ChildItem @args
}
function Get-RegistryEntries([string[]]$Paths, [switch]$Children) {
    if ($Children) { [pscustomobject]@{ DisplayName = 'NetSchool Companion' }; [pscustomobject]@{ Other = 1 } }
    else { [pscustomobject]@{ 'NetSchool Companion' = 'C:\x\NetSchool Companion.exe'; PSPath = 'x' } }
}
function New-Object {
    $shell = [pscustomobject]@{}
    $shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value { [pscustomobject]@{ TargetPath = 'C:\x\NetSchool Companion.exe' } }
    return $shell
}
$facts = Get-LiveFacts
ConvertTo-LegacyScan $facts 'Student' 'system' | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $PSScriptRoot "live-$env:FAKE_ELEVATED.json")
'''

PC_FILES = {
    "Program Files/NetSchool/companion/NetSchool Companion.exe": 1,
    "Users/u1/AppData/Roaming/netschool-companion/recordings-archive/a.webm": 7,
    "Users/u1/AppData/Local/netschool-companion-updater/pending": 1,
    "Users/u1/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/NetSchool.lnk": 1,
    "D/NetSchool/yozuvlar/ali-abc/recordings-spool/b.webm": 5,
    "Users/u1/AppData/Roaming/@netschool/desktop/config.json": 1,
}
# Sinovdagi skan va CSV vaqti hamda ularni qabul qiladigan chegara.
SCANNED, SINCE = "2026-12-01T08:00:00Z", "2026-12-01T00:00:00Z"


def pwsh_command(work):
    """work katalogidagi skriptni yurgizadigan buyruq prefiksi yoki None."""
    if shutil.which("pwsh"):
        return lambda script: ["pwsh", "-NoProfile", "-NonInteractive", "-File", str(work / script)]
    if not shutil.which("docker") or subprocess.run(["docker", "image", "inspect", IMAGE],
                                                    capture_output=True).returncode != 0:
        return None
    wrapper = [os.environ["NETSCHOOL_SLOT"]] if os.environ.get("NETSCHOOL_SLOT") else []
    return lambda script: [*wrapper, "docker", "run", "--rm", "--pull", "never", "--network", "none", "-v", f"{work}:/w",
                           IMAGE, "sh", "-c", "cd /w && FAKE_ELEVATED=$FAKE pwsh -NoProfile -NonInteractive -File "
                           f"/w/{script}"]


class ScanScriptTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scratch = tempfile.TemporaryDirectory(dir=os.environ.get("NETSCHOOL_TEST_TMP"))
        cls.addClassCleanup(scratch.cleanup)
        cls.work = work = Path(scratch.name).resolve()
        command = pwsh_command(work)
        if command is None:
            raise unittest.SkipTest(f"pwsh ham, {IMAGE} ham yo'q: PowerShell sinovlari yurmadi")
        shutil.copy(SCAN, work / "legacy-scan.ps1")
        (work / "cases.json").write_text(json.dumps([{"name": n, "role": r} for n, (r, _, _) in CASES.items()]))
        for name, (_, facts, _) in CASES.items():
            (work / f"{name}.facts.json").write_text(json.dumps({"hostname": name, **facts}))
        for path, size in PC_FILES.items():
            (work / "pc" / path).parent.mkdir(parents=True, exist_ok=True)
            (work / "pc" / path).write_bytes(b"x" * size)
        (work / "fixtures.ps1").write_text(FIXTURE_DRIVER)
        (work / "live.ps1").write_text(LIVE_DRIVER)
        for script, elevated in (("fixtures.ps1", "1"), ("live.ps1", "1"), ("live.ps1", "0")):
            argv = command(script)
            if "sh" in argv:
                argv[-1] = argv[-1].replace("$FAKE", elevated)
            run = subprocess.run(argv, capture_output=True, text=True, timeout=600,
                                 env={**os.environ, "FAKE_ELEVATED": elevated})
            if run.returncode != 0:
                raise AssertionError(f"{script}: {run.stdout}{run.stderr}")
        cls.results = json.loads((work / "fixtures.json").read_text(encoding="utf-8-sig"))

    def read(self, name):
        return json.loads((self.work / name).read_text(encoding="utf-8-sig"))

    def test_exit_codes(self):
        self.assertEqual({n: self.results[n] for n in CASES}, {n: c[2] for n, c in CASES.items()})

    def test_flags(self):
        self.assertTrue(self.read("uninstall.out.json")["found"]["companionInstalled"])
        self.assertEqual(self.read("teacher_shell.out.json")["found"]["desktopShell"], 1)
        self.assertEqual(self.read("process.out.json")["found"]["electronProcesses"], 1)
        found = self.read("service_task.out.json")["found"]
        self.assertEqual((found["helperService"], found["scheduledTasks"]), (True, 1))
        clean = self.read("clean.out.json")
        self.assertEqual((clean["legacy"], clean["complete"], clean["source"], clean["probeErrors"]),
                         (False, True, "fixture", []))

    def test_out_path(self):
        self.assertEqual(self.results["relative"], 0)
        self.assertEqual(self.results["existing"], 2)  # 1 ("iz topildi") emas
        self.assertEqual(json.loads((self.work / "rel/r.json").read_text())["role"], "Student")

    def test_live_collection_on_a_fake_pc(self):
        scan = self.read("live-1.json")
        # Linux'da COM papkalari bo'sh qaytadi, qolgan hamma bo'lim xatosiz o'qilishi shart.
        self.assertEqual(scan["probeErrors"], [])
        self.assertTrue(scan["complete"])
        self.assertEqual(scan["found"], {
            "electronProcesses": 1, "webView2InNetSchoolDirs": 0, "companionInstalled": True, "updaterPresent": True,
            "autostartPresent": True, "helperService": True, "uninstallEntries": 1, "scheduledTasks": 0,
            "desktopShell": 1})
        self.assertEqual(scan["legacyRecordings"], {"dirs": 2, "bytes": 12})
        # Natijada foydalanuvchi nomi va yo'l yo'q.
        self.assertNotRegex(json.dumps(scan), r"ali-abc|u1|webm|[\\/]Users")

    def test_not_elevated_or_nobody_signed_in_is_incomplete(self):
        scan = self.read("live-0.json")
        self.assertEqual((scan["complete"], scan["probeErrors"]),
                         (False, ["not-elevated", "32-bit-process", "no-user-session"]))

    def test_only_read_commands(self):
        allowed = {"Set-StrictMode", "Test-Path", "Join-Path", "Get-ChildItem", "Get-ItemProperty", "Get-CimInstance",
                   "Get-Service", "Get-ScheduledTask", "Get-Content", "ConvertFrom-Json", "ConvertTo-Json",
                   "Where-Object", "ForEach-Object", "Sort-Object", "New-Object"}
        self.assertEqual(set(self.results["commands"]) - set(self.results["functions"]) - allowed, set())

    def test_collector_accepts_the_script_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp).resolve()
            scans = tmp / "scans"
            scans.mkdir()
            shutil.copy(self.work / "migrated.out.json", scans / "s.json")
            shutil.copy(self.work / "migrated_teacher.out.json", scans / "t.json")
            run = collect(tmp, scans, report=[("r1", 0, 1, 0, ["migrated"])], teachers=["migrated_teacher"])
            self.assertEqual(run.returncode, 0, run.stderr)


class StaticTest(unittest.TestCase):
    def test_ascii_strict_and_windows_powershell_compatible(self):
        raw = SCAN.read_bytes()
        # Izohlar o'zbekcha, lekin ASCII (5.1 BOM'siz faylni ANSI deb o'qiydi).
        self.assertTrue(raw.isascii())
        text = raw.decode("ascii")
        self.assertIn("Set-StrictMode -Version Latest", text)
        code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
        for pattern in (r"\?\?", r"\?\.", r"-Parallel\b", r"\$IsWindows\b", r"\$\w+\s+\?\s", r"&&", r"\|\|",
                        r"ExecutionPolicy"):
            self.assertIsNone(re.search(pattern, code), pattern)
        for pattern in (r"\.Delete\(", r"::Delete", r"::Move", r"::WriteAll", r"::Append", r"\.Kill\(", r"\.Save\(", r"\.SetValue\(",
                        r"\.Stop\(", r"\.Run\(", r"\.Exec\("):
            self.assertIsNone(re.search(pattern, code), pattern)


def scan(role, hostname, *, legacy=False, complete=True, processes=0, source="system", scanned=SCANNED):
    return {"schema": "netschool-legacy-scan/1", "role": role, "hostname": hostname, "source": source,
            "legacy": legacy, "complete": complete, "scannedAt": scanned,
            "found": {"electronProcesses": processes}, "legacyRecordings": {"dirs": 0, "bytes": 0}}


def collect(tmp, scans, report, teachers, environment="lab", rooms=None, devices=None, since=SINCE, generated=SCANNED):
    (tmp / "legacy.csv").write_text("room_id,legacy_found,legacy_none,unreported,hostnames,generated_at\n" + "".join(
        f'{room},{found},{none},{unreported},"{json.dumps(hosts).replace(chr(34), chr(34) * 2)}",{generated}\n'
        for room, found, none, unreported, hosts in report))
    (tmp / "teachers.txt").write_text("\n".join(teachers) + "\n")
    rooms = [row[0] for row in report if row[0]] if rooms is None else rooms
    devices = max(sum(sum(row[1:4]) for row in report), 1) if devices is None else devices
    (tmp / "rooms.txt").write_text("# xonalar\n" + "".join(f"{room}\n" for room in rooms))
    lab = tmp / "lab"
    return subprocess.run(
        ["python3", str(COLLECT), "--report", str(tmp / "legacy.csv"), "--scans", str(scans),
         "--teacher-hosts", str(tmp / "teachers.txt"), "--environment", environment,
         "--rooms-file", str(tmp / "rooms.txt"), "--expect-devices", str(devices), "--since", since,
         "--protocol", "results/2026-12-22-h01-manual.md", "--out", str(lab / "h01.json"),
         "--hub", "1.0.0", "--student", "1.0.0", "--teacher", "1.0.0"],
        capture_output=True, text=True, env={**os.environ, "NETSCHOOL_LAB_EVIDENCE": str(lab)})


class CollectTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.tmp = Path(scratch.name).resolve()
        (self.tmp / "scans").mkdir()

    def run_cli(self, scans, report=None, teachers=("T-1",), environment="lab", **options):
        for index, item in enumerate(scans):
            (self.tmp / "scans" / f"{index}.json").write_text(json.dumps(item))
        report = [("r1", 0, 2, 0, ["S-1", "S-2"])] if report is None else report
        return collect(self.tmp, self.tmp / "scans", report, list(teachers), environment, **options)

    def steps(self):
        doc = json.loads((self.tmp / "lab/h01.json").read_text())
        return {s["id"]: s for s in doc["steps"]}

    def test_full_coverage_and_no_traces_is_zero_but_only_partial_in_lab(self):
        run = self.run_cli([scan("Student", "s-1"), scan("Teacher", "T-1")])
        self.assertEqual(run.returncode, 0, run.stderr)
        steps = self.steps()
        for step in steps.values():
            self.assertEqual((step["status"], step["value"], step["expected"], step["observed"]), ("partial", 0, 4, 4))
        self.assertEqual(set(steps), {"M13", "H01"})

    def test_gaps_are_never_zero(self):
        cases = {
            "room without a scan": ([scan("Teacher", "T-1")], None, 1, 3, 4),
            "missing teacher": ([scan("Student", "S-1")], None, 1, 3, 4),
            "unreported device": ([scan("Student", "S-1"), scan("Teacher", "T-1")], [("r1", 0, 1, 1, ["S-1"])], 1, 3, 4),
            # To'liq bo'lmagan skan o'zi ham kutilgan o'lchov: xona yo'qligiga qo'shimcha.
            "incomplete scan": ([scan("Student", "S-1", complete=False), scan("Teacher", "T-1")], None, 2, 3, 5),
        }
        for name, (scans, report, value, observed, expected) in cases.items():
            with self.subTest(name):
                shutil.rmtree(self.tmp)
                (self.tmp / "scans").mkdir(parents=True)
                run = self.run_cli(scans, report)
                self.assertEqual(run.returncode, 1, run.stderr)
                step = self.steps()["H01"]
                self.assertEqual((step["value"], step["observed"], step["expected"]), (value, observed, expected))
                self.assertFalse(step["details"]["withinLimit"])

    def test_a_name_used_in_two_rooms_covers_neither(self):
        run = self.run_cli([scan("Student", "PC-01"), scan("Teacher", "T-1")],
                           [("r1", 0, 1, 0, ["PC-01"]), ("r2", 0, 1, 0, ["pc-01"])])
        self.assertEqual(run.returncode, 1, run.stderr)
        details = self.steps()["H01"]["details"]
        self.assertEqual((details["roomsWithoutScan"], details["ambiguousHostnames"]), (["r1", "r2"], ["pc-01"]))

    def test_scans_and_report_older_than_the_cutoff_are_rejected(self):
        old = "2020-01-01T00:00:00Z"
        cases = {
            "old scans and report": ([scan("Student", "S-1", scanned=old), scan("Teacher", "T-1", scanned=old)], old),
            "one old scan": ([scan("Student", "S-1"), scan("Teacher", "T-1", scanned=old)], SCANNED),
            "old report": ([scan("Student", "S-1"), scan("Teacher", "T-1")], old),
            # Soati oldinga surilgan PC'ning eski fayli chegaradan o'tib ketmasin.
            "future scan": ([scan("Student", "S-1", scanned="2099-01-01T00:00:00Z"), scan("Teacher", "T-1")], SCANNED),
        }
        for name, (scans, generated) in cases.items():
            with self.subTest(name):
                shutil.rmtree(self.tmp)
                (self.tmp / "scans").mkdir(parents=True)
                run = self.run_cli(scans, generated=generated)
                self.assertEqual(run.returncode, 2, run.stdout + run.stderr)
                self.assertFalse((self.tmp / "lab/h01.json").exists())
        shutil.rmtree(self.tmp)
        (self.tmp / "scans").mkdir(parents=True)
        run = self.run_cli([scan("Student", "S-1"), scan("Teacher", "T-1")], since="2026-12-01T00:00:00")
        self.assertEqual(run.returncode, 2, run.stdout)
        self.assertIn("without a zone", run.stderr)

    def test_expected_devices_and_rooms_file_are_the_denominator(self):
        scans = [scan("Student", "S-1"), scan("Teacher", "T-1")]
        run = self.run_cli(scans, devices=30)  # CSV da 2 qurilma
        self.assertEqual(run.returncode, 1, run.stderr)
        step = self.steps()["M13"]
        self.assertEqual((step["expected"] - step["observed"], step["details"]["withinLimit"]), (28, False))
        self.assertEqual(self.steps()["H01"]["details"]["devicesMissing"], 28)
        (self.tmp / "lab/h01.json").unlink()
        run = self.run_cli([], rooms=["r1", "r2"])  # r2 CSV da umuman yo'q: faol qurilmasi yo'q xona
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertEqual(self.steps()["H01"]["details"]["roomsWithoutScan"], ["r2"])

    def test_an_incomplete_extra_scan_fails_m13_too(self):
        run = self.run_cli([scan("Student", "S-1"), scan("Student", "S-2", complete=False), scan("Teacher", "T-1")])
        self.assertEqual(run.returncode, 1, run.stderr)
        for step in self.steps().values():
            self.assertFalse(step["details"]["withinLimit"], step["id"])

    def test_traces_count(self):
        run = self.run_cli([scan("Student", "S-1", legacy=True, processes=2), scan("Teacher", "T-1")],
                           [("r1", 1, 1, 0, ["S-1", "S-2"])])
        self.assertEqual(run.returncode, 1, run.stderr)
        steps = self.steps()
        self.assertEqual((steps["M13"]["value"], steps["H01"]["value"]), (3, 2))
        self.assertEqual(steps["H01"]["details"]["legacyPcs"], ["S-1"])

    def test_bad_input_writes_nothing(self):
        good = [scan("Student", "S-1"), scan("Teacher", "T-1")]
        cases = {
            "duplicate": [*good, scan("Student", "s-1", legacy=True)],
            "not a scan": [{"schema": "x"}],
            "none": [],
        }
        for name, scans in cases.items():
            with self.subTest(name):
                shutil.rmtree(self.tmp)
                (self.tmp / "scans").mkdir(parents=True)
                self.assertEqual(self.run_cli(scans).returncode, 2)
                self.assertFalse((self.tmp / "lab/h01.json").exists())
        self.assertEqual(self.run_cli(good, report=[]).returncode, 2)

    def test_campus_needs_the_whole_campus_and_real_scans(self):
        run = self.run_cli([scan("Student", "S-1"), scan("Teacher", "T-1")], environment="campus")
        self.assertEqual(run.returncode, 2)
        self.assertIn("100", run.stderr)
        rooms = [(f"r{i}", 0, 1, 0, [f"S-{i}"]) for i in range(100)]
        teachers = [f"T-{i}" for i in range(100)]
        scans = [scan("Student", f"S-{i}") for i in range(100)] + [scan("Teacher", t) for t in teachers]
        scans[0] = scan("Student", "S-0", source="fixture")
        run = self.run_cli(scans, rooms, teachers, "campus")
        self.assertEqual(run.returncode, 2)
        self.assertIn("fixture", run.stderr)
        scans[0] = scan("Student", "S-0")
        run = self.run_cli(scans, rooms, teachers, "campus")
        self.assertEqual(run.returncode, 0, run.stderr)


if __name__ == "__main__":
    unittest.main()
