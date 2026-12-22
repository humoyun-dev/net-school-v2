#!/usr/bin/env python3
"""E01: auditning 24 bandi bo'yicha yig'uvchi. Holat vitest natijasidan hisoblanadi, qo'lda yozilmaydi.

  e01_audit.py run [--apply] [--no-write]  vitest'ni REPO da yurgizadi (e01-audit va e01-device) va hisobot chiqaradi
  e01_audit.py report VITEST_JSON     tayyor vitest JSON hisobotidan holatlar (+ lab dalili)
  e01_audit.py apply VITEST_JSON      audit hujjatidagi «.NET/Go dalili» va «Holat» ustunlarini qayta yozadi
  e01_audit.py check                  hujjat, e01-bands.json va test nomlari mos kelishini tekshiradi (CI)
  e01_audit.py record NN ...          S1 (windows-pc) da odam o'lchagan qiymatlardan E01.NN dalil JSON yozadi

Muhit: REPO (vitest va yopuvchi fayllar tekshiriladigan daraxt, standart shu repo), MIGRATION_GO_HUB (sinalayotgan Go binari),
MIGRATION_DEVICE_HOST (.NET DeviceHost). Mac yurishi lab (mashq): holat eng yaxshi holda `lab (dalil)`; `yopiq` faqat S1 da.
Tugash kodlari: 0 tayyor, 1 `check` mos emas, 2 vosita yoki kirish xatosi.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE))
import evidence  # noqa: E402

ROOT = evidence.ROOT
MAPPING = ROOT / "tests/migration/e01-bands.json"
POC = ROOT / "docs/poc"
AUDIT = ROOT / "docs/superpowers/plans/2026-12-21-migratsiya-audit-dalillari.md"
STATUSES = ("ochiq", "lab (dalil)", "yopiq (dalil)", "cheklangan (qaror)")
EVIDENCE_COLUMN, STATUS_COLUMN = ".NET/Go dalili", "Holat"
RUN_MARK = "<!-- e01-run -->"
TITLE = re.compile(r"""['"`](band \d\d › [^'"`]+)['"`]""")


def load_mapping():
    data = json.loads(MAPPING.read_text(encoding="utf-8"))
    if data.get("schema") != "netschool-e01-bands/1":
        raise ValueError("e01-bands.json schema noto'g'ri")
    return data


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def passed_titles(vitest):
    """Faqat `passed` holatidagi test nomlari (skip, todo, yiqilgan va yo'q nomlar o'tmagan hisoblanadi)."""
    if not isinstance(vitest, dict) or not isinstance(vitest.get("testResults"), list):
        raise ValueError("vitest JSON: testResults ro'yxati kerak")
    return {a.get("title") for r in vitest["testResults"] for a in r.get("assertionResults", []) if a.get("status") == "passed"}


def script_case(band):
    """Skript mashqi (band 12): eng yangi lab dalili, skript o'zgarmagan va qadam o'tgan bo'lsa True."""
    spec = band["scriptCase"]
    script = ROOT / spec["script"]
    for path in sorted(evidence.lab_dir().glob(spec["glob"]), reverse=True):
        try:
            step = next(s for s in json.loads(path.read_text(encoding="utf-8"))["steps"] if s["id"] == spec["step"])
        except (OSError, ValueError, StopIteration, KeyError):
            continue
        details = step.get("details") or {}
        return bool(script.exists() and details.get("withinLimit") is True and details.get("scriptSha256") == sha256(script))
    return False


def missing_env(band):
    """Band uchun kerakli, lekin berilmagan (yoki fayl emas) binar o'zgaruvchilari."""
    return [v for v in band.get("env", []) if not (os.environ.get(v) and Path(os.environ[v]).is_file())]


def classify(mapping, vitest, repo):
    """Har band uchun holat, o'tgan va e'lon qilingan holatlar soni va sabab."""
    passed = passed_titles(vitest)
    rows = []
    for band in mapping["bands"]:
        skipped = missing_env(band)
        if skipped:
            rows.append({"band": band["band"], "priority": band["priority"], "status": "ochiq", "expected": len(band["cases"]),
                         "observed": 0, "reason": f"o'tkazildi: {', '.join(skipped)} berilmagan (yurgizilmadi, o'tmadi degani emas)",
                         "skippedEnv": skipped, "closerPresent": [], "closerMissing": list(band["closerFiles"])})
            continue
        declared = len(band["cases"]) + (1 if band.get("scriptCase") else 0)
        ok = sum(title in passed for title in band["cases"]) + (1 if band.get("scriptCase") and script_case(band) else 0)
        state = "lab (dalil)" if declared and ok == declared else "ochiq"
        present = [f for f in band["closerFiles"] if (Path(repo) / f).exists()]
        if state == "lab (dalil)":
            reason = "lokal holatlar o'tdi"
        elif declared:
            unwritten = sum(t in set(mapping.get("unwritten", [])) for t in band["cases"])
            reason = (f"{declared - ok} / {declared} holat o'tmadi" + (f", shundan {unwritten} tasining ssenariysi hali yozilmagan (probe)" if unwritten else "")
                      + (f"; {band['needs']}" if band["needs"] else ""))
        else:
            reason = band["needs"] or "E01 lokal holati yo'q"
        rows.append({"band": band["band"], "priority": band["priority"], "status": state, "expected": declared,
                     "observed": ok, "reason": reason, "closerPresent": present, "closerMissing":
                     [f for f in band["closerFiles"] if f not in present]})
    return rows


def cell(band, row):
    """Hujjat uchun ikki katak (|, yangi qator yo'q)."""
    parts = []
    if row["status"] == "lab (dalil)":
        where = "e01-device.e2e.ts" if band["band"] == "18" else "scripts/migration/e01-band12.sh" if band["band"] == "12" else "e01-audit.e2e.ts"
        extra = ""
        if band["band"] == "18":
            host = os.environ.get("MIGRATION_DEVICE_HOST")
            extra = (f", .NET DeviceHost sha256 `{sha256(host)[:16]}`, manba commiti noma'lum" if host and Path(host).is_file()
                     else ", .NET DeviceHost binari berilmagan")
        if band["band"] == "12":
            extra = ", `scripts/auto-update/test/cycle.test.ts` (uzilgan nusxa) ham yurdi"
        parts.append(f"Lab (Mac): `{where}` holatlari o'tdi, Go hub binari bilan{extra}. Bu mashq, fizik dalil emas")
    else:
        parts.append(f"Ochiq: {row['reason']}")
    parts.append(f"Yopuvchi: {band['closer']}" + (f" (bu daraxtda yo'q: {', '.join(f'`{f}`' for f in row['closerMissing'])})" if row["closerMissing"] else ""))
    if band["rerun"]:
        parts.append(f"Qayta yurgizish: {band['rerun']}")
    if band.get("note"):
        parts.append(band["note"])
    if band["physical"] != "—":
        parts.append(f"Fizik (S1): {band['physical']}")
    if band["p2"] != "—":
        parts.append(f"P2 qarori (tavsiya, egasi tasdiqlamagan): {band['p2']}")
    return "; ".join(parts).replace("|", "/"), row["status"]


def hub_conditions(repo):
    out = {"rehearsal": "mac lab", "repo": str(repo)}
    hub = os.environ.get("MIGRATION_GO_HUB")
    if hub and Path(hub).is_file():
        out["goHub"] = {"path": Path(hub).name, "sha256": sha256(hub)}
    host = os.environ.get("MIGRATION_DEVICE_HOST")
    if host and Path(host).is_file():
        out["deviceHost"] = {"path": Path(host).name, "sha256": sha256(host), "sourceCommit": "noma'lum (lab binari)"}
    return out


def git_head(repo):
    return subprocess.run(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip() or "0000000"


def write_lab(rows, repo):
    """Har band uchun bitta qadam. Lab: holat har doim `partial`, fayl results/ dan tashqarida."""
    head = git_head(repo)
    conditions = {**hub_conditions(repo), "repoHead": head}
    steps = []
    for row in rows:
        value = row["expected"] - row["observed"] if row["expected"] else 1
        step = {"id": f"E01.{row['band']}", "stat": "count", "unit": "ta", "value": value, "limit": 0,
                "details": {"priority": row["priority"], "state": row["status"], "reason": row["reason"]}}
        if row["expected"]:
            step.update(expected=row["expected"], observed=row["observed"])
        steps.append(step)
    stamp = subprocess.run(["date", "+%Y%m%dT%H%M%S"], capture_output=True, text=True).stdout.strip()
    return evidence.write(evidence.lab_dir() / f"e01-audit-{stamp}-{head}.json", environment="lab",
                          release={"hub": f"0.0.0+{head}", "student": "0.0.0+none", "teacher": "0.0.0+none"},
                          conditions=conditions, protocol="results/e01-audit-lab-manual.md", steps=steps)


def print_table(mapping, rows):
    for band, row in zip(mapping["bands"], rows):
        print(f"{band['band']} {band['priority']} {row['status']:12} {row['observed']}/{row['expected']}  {row['reason']}")
    p1 = [r for r in rows if r["priority"] == "P1"]
    print(f"P1: {len(p1)}, lab (dalil): {sum(r['status'] == 'lab (dalil)' for r in p1)}, yopiq: 0 (faqat S1 da)")


def parse_audit(text):
    lines = text.splitlines()
    start = next(i for i, l in enumerate(lines) if l.startswith("| Band |"))
    end = start
    while end < len(lines) and lines[end].startswith("|"):
        end += 1
    return lines, start, end


def split_row(line):
    return [c.strip() for c in line.strip().strip("|").split("|")]


def downgrades(rows):
    """Hujjatda `lab (dalil)` bo'lib, endi `ochiq` bo'ladigan bandlar."""
    lines, start, end = parse_audit(AUDIT.read_text(encoding="utf-8"))
    head = split_row(lines[start])
    current = {c[0]: c[7] for c in map(split_row, lines[start + 2:end]) if len(c) == 8} if len(head) == 8 else {}
    return [r for r in rows if current.get(r["band"]) == "lab (dalil)" and r["status"] == "ochiq"]


def apply_doc(mapping, rows, vitest_note):
    text = AUDIT.read_text(encoding="utf-8")
    lines, start, end = parse_audit(text)
    head = split_row(lines[start])
    base = head[:6]
    if base[:2] != ["Band", "Ustuvorlik"]:
        raise ValueError("audit jadvali sarlavhasi kutilganidek emas")
    out = ["| " + " | ".join([*base, EVIDENCE_COLUMN, STATUS_COLUMN]) + " |", "| " + " | ".join(["---"] * 8) + " |"]
    for body in lines[start + 2:end]:
        cols = split_row(body)
        band = next(b for b in mapping["bands"] if b["band"] == cols[0])
        row = next(r for r in rows if r["band"] == cols[0])
        if cols[7:] and cols[7] in ("yopiq (dalil)", "cheklangan (qaror)"):
            out.append("| " + " | ".join(cols) + " |")  # S1 yoki egasi qarori: yig'uvchi ustidan yozmaydi
            continue
        evidence_cell, status = cell(band, row)
        out.append("| " + " | ".join([*cols[:6], evidence_cell, status]) + " |")
    note = [RUN_MARK, vitest_note]
    tail = [l for l in lines[end:] if not l.startswith(RUN_MARK) and not (l.startswith("Lab yurishi:") or l.startswith("Statuslar:"))]
    legend = ("Statuslar: `ochiq` | `lab (dalil)` | `yopiq (dalil)` | `cheklangan (qaror)`. `lab (dalil)` Mac mashqi, P1 faqat S1 da `yopiq` bo'ladi; "
              "`cheklangan (qaror)` faqat P2 uchun, tasdiqlangan egasi qarori bilan. 13, 16, 23 va 24 P1 bandlari uchun S1 qadamlari TAKLIF (egasi tasdiqlamagan). `ochiq` va `lab (dalil)` `scripts/migration/e01_audit.py` bilan vitest natijasidan yoziladi. `yopiq (dalil)` (katakda `results/<fayl>.json#E01.NN`) va `cheklangan (qaror)` (katakda `qaror: docs/...md`) S1 dalili yoki qaror fayli bilan qo'lda kiritiladi, `check` ularni tekshiradi va yig'uvchi ularga tegmaydi.")
    while tail and not tail[0].strip():
        tail.pop(0)
    new = [*lines[:start], *out, "", legend, "", *note, "", *tail]
    AUDIT.write_text("\n".join(new).rstrip("\n") + "\n", encoding="utf-8")


def titles_in_tests(files):  # e01-*.e2e.ts dagi `band NN › ...` nomlari
    found = set()
    for name in files:
        path = ROOT / name
        if path.exists():
            found.update(TITLE.findall(path.read_text(encoding="utf-8")))
    return found


def closed_problems(band, text, base=None):
    """`yopiq (dalil)`: katak `results/<fayl>.json#E01.<band>` ni keltiradi va fayl criteria.mjs ning haqiqiy tekshiruvidan
    o'tadi (sxema, sana, reliz, windows-pc muhiti, qurilma ID si, lab belgilari, chegara, to'ldirilgan bayonnoma).
    Yo'l realpath bilan docs/poc/results/ ichida bo'lishi shart (`..` va symlink bilan chiqib ketish rad etiladi)."""
    base = Path(base) if base else POC
    ref = re.search(r"(?<![\w./-])results/([\w-][\w.-]*\.json)#E01\.%s\b" % band, text)
    if not ref:
        return [f"`yopiq (dalil)` katagi `results/<fayl>.json#E01.{band}` dalilini keltirishi shart (faqat S1)"]
    results = (base / "results").resolve()
    path = (results / ref.group(1)).resolve()
    if path.parent != results or not path.is_file():
        return [f"dalil {ref.group(1)} docs/poc/results/ ichidagi mavjud oddiy fayl emas"]
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        protocol = (base / doc["protocol"]).resolve()
    except (OSError, ValueError, KeyError, TypeError):
        return [f"dalil {path.name} o'qilmadi yoki `protocol` yo'q"]
    if protocol.parent != results or not protocol.is_file() or protocol.stat().st_size == 0:
        return [f"bayonnoma {doc.get('protocol')!r} docs/poc/results/ ichida bo'sh bo'lmagan fayl emas"]
    run = subprocess.run(["node", str(ROOT / "scripts/poc/criteria.mjs"), "evidence", f"results/{path.name}", f"E01.{band}", str(base)],
                         capture_output=True, text=True)
    if run.returncode == 0:
        return []
    return [line for line in run.stderr.splitlines() if line.strip()] or ["criteria.mjs evidence ishlamadi"]


def record(band, day, environment, release, devices, value, expected, observed):
    """S1 dalili, to'ldirilgan bayonnomasi yonida. `check` qabul qilmaydigan natijadan fayl qolmaydi."""
    if expected <= 0:
        raise ValueError("--expected 0 dan katta bo'lishi shart: bo'sh yurish dalil emas")
    name = f"{day}-e01-{band}"
    path = evidence.write(POC / "results" / f"{name}.json", environment=environment, release=release,
                          conditions={"devices": devices}, protocol=f"results/{name}-manual.md", date=day,
                          steps=[{"id": f"E01.{band}", "stat": "count", "unit": "ta", "value": value, "limit": 0,
                                  "expected": expected, "observed": observed}])
    ref = f"results/{path.name}#E01.{band}"
    try:
        if problems := closed_problems(band, ref):
            raise ValueError("; ".join(problems) + " (dalil yozilmadi)")
    except BaseException:
        path.unlink()  # hozir o'zimiz yaratgan fayl
        raise
    return ref


def check():
    problems = []
    mapping = load_mapping()
    bands = mapping["bands"]
    if [b["band"] for b in bands] != [f"{n:02d}" for n in range(1, 25)]:
        problems.append("e01-bands.json: bandlar 01..24 tartibida emas")
    p1 = sum(b["priority"] == "P1" for b in bands)
    if (p1, len(bands) - p1) != (11, 13):
        problems.append(f"e01-bands.json: 11 P1 va 13 P2 kerak, {p1} va {len(bands) - p1} topildi")
    declared = {t for b in bands for t in b["cases"] if t.startswith("band ")}
    present = titles_in_tests(mapping["files"])
    for title in sorted(declared - present):
        problems.append(f"e01-bands.json holati testda yo'q: {title}")
    closer_text = {n: (ROOT / n).read_text(encoding="utf-8") for b in bands for n in b["closerFiles"] if (ROOT / n).is_file()}
    for b in bands:
        for title in b["cases"]:
            if not title.startswith("band ") and not any(title in t for t in closer_text.values()):
                problems.append(f"band {b['band']}: yopuvchi test nomi topilmadi: {title}")
    every = {t for b in bands for t in b["cases"]}
    for title in sorted(set(mapping.get("unwritten", [])) - every):
        problems.append(f"`unwritten` da noma'lum holat: {title}")
    for title in sorted(present - declared):
        problems.append(f"test e01-bands.json da e'lon qilinmagan: {title}")
    for b in bands:
        for title in b["cases"]:
            if title.startswith("band ") and not title.startswith(f"band {b['band']} › "):
                problems.append(f"band {b['band']}: '{title}' boshqa bandga tegishli")
    lines, start, end = parse_audit(AUDIT.read_text(encoding="utf-8"))
    head = split_row(lines[start])
    if head[-2:] != [EVIDENCE_COLUMN, STATUS_COLUMN]:
        problems.append(f"audit jadvalida «{EVIDENCE_COLUMN}» va «{STATUS_COLUMN}» ustunlari yo'q")
    else:
        rows = [split_row(l) for l in lines[start + 2:end]]
        if len(rows) != 24:
            problems.append(f"audit jadvalida 24 qator kerak, {len(rows)} topildi")
        for cols in rows:
            band = next((b for b in bands if b["band"] == cols[0]), None)
            if band is None or len(cols) != 8:
                problems.append(f"audit qatori {cols[0] if cols else '?'}: noto'g'ri qator")
                continue
            if cols[1] != band["priority"]:
                problems.append(f"band {cols[0]}: ustuvorlik {cols[1]} != {band['priority']}")
            status = cols[7]
            if status not in STATUSES:
                problems.append(f"band {cols[0]}: noma'lum holat {status!r}")
            if status == "lab (dalil)" and not (band["cases"] or band.get("scriptCase")):
                problems.append(f"band {cols[0]}: lokal holatsiz `lab (dalil)`")
            if status == "lab (dalil)" and set(band["cases"]) & set(mapping.get("unwritten", [])):
                problems.append(f"band {cols[0]}: yozilmagan ssenariysi bor band `lab (dalil)` bo'la olmaydi")
            if status == "yopiq (dalil)":
                problems.extend(f"band {cols[0]}: {p}" for p in closed_problems(cols[0], cols[6]))
            if status == "cheklangan (qaror)":
                if band["priority"] != "P2":
                    problems.append(f"band {cols[0]}: `cheklangan (qaror)` faqat P2 uchun")
                decision = re.search(r"qaror: (\S+\.md)", cols[6])
                if not (decision and (ROOT / decision.group(1)).is_file()):
                    problems.append(f"band {cols[0]}: `cheklangan (qaror)` mavjud qaror faylini keltirishi shart (`qaror: docs/...md`)")
    for problem in problems:
        print(f"e01_audit: {problem}", file=sys.stderr)
    print("e01_audit: mos" if not problems else f"e01_audit: {len(problems)} nomuvofiqlik")
    return 1 if problems else 0


def run_vitest(repo, out):
    mapping = load_mapping()
    files = mapping["files"]
    missing = [f for f in files if not (Path(repo) / f).exists()]
    if missing:
        raise ValueError(f"REPO={repo} da E01 test fayllari yo'q: {missing}; ularni shu daraxtga ko'chiring")
    # Yopuvchi unit testlar (band 12: cycle.test.ts) alohida `unit` loyihasida; natijalari bitta hisobotga qo'shiladi.
    unit = sorted({n for b in mapping["bands"] for n in b["closerFiles"] if n in mapping.get("unitCloserFiles", [])
                   and (Path(repo) / n).exists()})
    merged = []
    # E01_PROBE=1: hali yozilmagan ssenariylar ham ro'yxatga kiradi va yiqiladi (ochiq bandlar).
    for project, names in (("migration", files), ("unit", unit)):
        if not names:
            continue
        part = tempfile.mkstemp(suffix=".json", prefix="e01-vitest-part-")[1]
        os.unlink(part)
        cmd = ["pnpm", "exec", "vitest", "run", "--project", project, *names, "--reporter=json", f"--outputFile={part}"]
        # Yiqilgan holatlar kutiladi (ochiq bandlar): chiqish kodi emas, JSON hisobot muhim.
        subprocess.run(cmd, cwd=repo, env={**os.environ, "E01_PROBE": "1"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not Path(part).exists():
            raise ValueError(f"vitest ({project}) hisobot fayli yaratilmadi")
        merged += json.loads(Path(part).read_text(encoding="utf-8"))["testResults"]
        os.unlink(part)
    Path(out).write_text(json.dumps({"testResults": merged}), encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    runner = sub.add_parser("run")
    runner.add_argument("--no-write", action="store_true", help="lab dalili yozilmaydi")
    runner.add_argument("--apply", action="store_true", help="audit hujjatidagi ustunlarni ham yangilaydi")
    runner.add_argument("--allow-downgrade", action="store_true", help="`lab (dalil)` qatorlarini `ochiq` ga tushirishga ruxsat")
    for name in ("report", "apply"):
        cmd = sub.add_parser(name)
        cmd.add_argument("vitest_json")
        cmd.add_argument("--no-write", action="store_true")
        cmd.add_argument("--allow-downgrade", action="store_true")
    sub.add_parser("check")
    s1 = sub.add_parser("record", help="S1 dalili; bayonnoma: docs/poc/results/<sana>-e01-<NN>-manual.md")
    s1.add_argument("band", choices=[f"{n:02d}" for n in range(1, 25)])
    s1.add_argument("--date", required=True, help="sinov sanasi, YYYY-MM-DD")
    s1.add_argument("--environment", required=True, choices=["windows-pc"], help="lab yurishi dalil emas")
    for key in sorted(evidence.RELEASE_KEYS):
        s1.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    s1.add_argument("--device", required=True, action="append", help="qurilma ID si yoki hostname (takrorlanadi)")
    s1.add_argument("--expected", required=True, type=int, help="bayonnomadagi tekshiruvlar soni")
    s1.add_argument("--observed", required=True, type=int, help="shundan kutilgandek chiqqani")
    s1.add_argument("--value", required=True, type=int, help="ochiq nosozliklar soni")
    args = parser.parse_args(argv)
    if args.command == "check":
        return check()
    if args.command == "record":
        ref = record(args.band, args.date, args.environment, {k: getattr(args, k) for k in sorted(evidence.RELEASE_KEYS)},
                     args.device, args.value, args.expected, args.observed)
        print(f"audit qatori {args.band}: katakka `{ref}`, Holat `yopiq (dalil)`; so'ng `e01_audit.py check`")
        return 0
    repo = Path(os.environ.get("REPO") or ROOT).resolve()
    mapping = load_mapping()
    if args.command == "run":
        out = tempfile.mkstemp(suffix=".json", prefix="e01-vitest-")[1]
        os.unlink(out)
        run_vitest(repo, out)
        vitest_json = out
        print(f"vitest hisoboti: {out}")
    else:
        vitest_json = args.vitest_json
    rows = classify(mapping, json.loads(Path(vitest_json).read_text(encoding="utf-8")), repo)
    print_table(mapping, rows)
    skipped = [(r["band"], r["skippedEnv"]) for r in rows if r.get("skippedEnv")]
    if skipped:
        print("O'TKAZILDI (yurgizilmadi): " + "; ".join(f"band {b} ({', '.join(v)})" for b, v in skipped), file=sys.stderr)
    applying = args.command == "apply" or getattr(args, "apply", False)
    if applying and not getattr(args, "allow_downgrade", False) and (lost := downgrades(rows)):
        raise ValueError("`lab (dalil)` qatorlari `ochiq` ga tushar edi: " + ", ".join(r["band"] for r in lost)
                         + ". Binarlar berilmagan bo'lsa MIGRATION_GO_HUB/MIGRATION_DEVICE_HOST ni qo'ying; haqiqiy regressiya bo'lsa --allow-downgrade")
    if applying:
        hub = os.environ.get("MIGRATION_GO_HUB")
        apply_doc(mapping, rows, f"Lab yurishi: Go hub binari sha256 `{sha256(hub)[:16]}`; lab dalili `e01-audit-*.json` repodan tashqarida (`~/.netschool/migration-lab/evidence`)." if hub and Path(hub).is_file() else "Lab yurishi: Go hub binari berilmagan (MIGRATION_GO_HUB).")
    if not args.no_write:
        print(write_lab(rows, repo))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, json.JSONDecodeError, FileExistsError) as error:
        print(f"e01_audit: {error}", file=sys.stderr)
        sys.exit(2)
