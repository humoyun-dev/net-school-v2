import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import e01_audit  # noqa: E402
import evidence  # noqa: E402

MAPPING = e01_audit.load_mapping()
ALL_CASES = [t for b in MAPPING["bands"] for t in b["cases"]]


def vitest(passed=(), other=()):
    results = [{"title": t, "status": "passed"} for t in passed] + [{"title": t, "status": s} for t, s in other]
    return {"testResults": [{"assertionResults": results}]}


class ClassifyTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab")})
        patch.start()
        self.addCleanup(patch.stop)

    def states(self, report):
        return {r["band"]: r for r in e01_audit.classify(MAPPING, report, ROOT)}

    def test_mapping_is_complete(self):
        self.assertEqual(len(MAPPING["bands"]), 24)
        self.assertEqual(sum(b["priority"] == "P1" for b in MAPPING["bands"]), 11)
        self.assertEqual(e01_audit.check.__name__, "check")

    def test_nothing_passed_means_every_band_is_open(self):
        rows = self.states(vitest())
        self.assertEqual({r["status"] for r in rows.values()}, {"ochiq"})

    def test_skipped_failed_and_missing_cases_are_not_passed(self):
        case = MAPPING["bands"][6]["cases"][0]  # band 07
        for status in ("skipped", "todo", "failed", "pending"):
            self.assertEqual(self.states(vitest(other=[(case, status)]))["07"]["status"], "ochiq", status)
        self.assertEqual(self.states(vitest())["07"]["status"], "ochiq")

    def test_passed_case_is_lab_never_closed(self):
        rows = self.states(vitest(passed=ALL_CASES))
        self.assertEqual(rows["07"]["status"], "lab (dalil)")
        self.assertEqual((rows["07"]["expected"], rows["07"]["observed"]), (1, 1))
        # Lokal holati yo'q band hech qachon lab bo'lmaydi; hech bir band `yopiq` bo'lmaydi.
        self.assertEqual(rows["01"]["status"], "ochiq")
        self.assertNotIn("yopiq (dalil)", {r["status"] for r in rows.values()})

    def test_script_case_needs_a_fresh_passing_lab_file_for_the_current_script(self):
        band12 = next(b for b in MAPPING["bands"] if b["band"] == "12")
        self.assertFalse(e01_audit.script_case(band12))
        def write(name, sha, value):
            evidence.write(evidence.lab_dir() / name, environment="lab",
                           release={"hub": "0.0.0+abc1234", "student": "0.0.0+none", "teacher": "0.0.0+none"},
                           conditions={}, protocol="results/e01-band12-lab-manual.md",
                           steps=[{"id": "E01.12", "stat": "count", "unit": "ta", "value": value, "limit": 0,
                                   "details": {"scriptSha256": sha}}])
        script_sha = e01_audit.sha256(ROOT / band12["scriptCase"]["script"])
        write("e01-band12-1.json", "stale", 0)
        self.assertFalse(e01_audit.script_case(band12), "eski skript")
        write("e01-band12-2.json", script_sha, 1)
        self.assertFalse(e01_audit.script_case(band12), "qadam chegaradan oshgan")
        write("e01-band12-3.json", script_sha, 0)
        self.assertTrue(e01_audit.script_case(band12))

    def test_lab_evidence_is_partial_and_lands_outside_results(self):
        rows = e01_audit.classify(MAPPING, vitest(passed=ALL_CASES), ROOT)
        path = e01_audit.write_lab(rows, ROOT)
        self.assertTrue(path.resolve().is_relative_to((self.dir / "lab").resolve()))
        doc = json.loads(path.read_text())
        self.assertEqual(doc["environment"], "lab")
        steps = {s["id"]: s for s in doc["steps"]}
        self.assertEqual(len(steps), 24)
        self.assertEqual({s["status"] for s in steps.values()}, {"partial"})
        self.assertFalse(steps["E01.01"]["details"]["withinLimit"], "lokal holatsiz band chegarada emas")
        self.assertTrue(steps["E01.07"]["details"]["withinLimit"])


class CheckTest(unittest.TestCase):
    def check_with(self, edit):
        with tempfile.TemporaryDirectory() as scratch:
            doc = Path(scratch) / "audit.md"
            doc.write_text(edit(e01_audit.AUDIT.read_text(encoding="utf-8")), encoding="utf-8")
            err = io.StringIO()
            with unittest.mock.patch.object(e01_audit, "AUDIT", doc), contextlib.redirect_stderr(err):
                return e01_audit.check(), err.getvalue()

    def test_committed_audit_table_matches_the_mapping(self):
        self.assertEqual(e01_audit.check(), 0)

    def test_closed_p1_without_s1_evidence_is_rejected(self):
        code, err = self.check_with(lambda t: t.replace("| ochiq |", "| yopiq (dalil) |", 1))
        self.assertEqual(code, 1)
        self.assertIn("yopiq (dalil)", err)

    def test_lab_status_without_a_local_case_is_rejected(self):
        # Band 01 qatorining holati.
        def edit(text):
            lines = text.splitlines()
            i = next(n for n, l in enumerate(lines) if l.startswith("| 01 |"))
            lines[i] = lines[i].rsplit("|", 2)[0] + "| lab (dalil) |"
            return "\n".join(lines)
        code, err = self.check_with(edit)
        self.assertEqual(code, 1)
        self.assertIn("lokal holatsiz `lab (dalil)`", err)

    def test_restricted_p1_is_rejected(self):
        def edit(text):
            lines = text.splitlines()
            i = next(n for n, l in enumerate(lines) if l.startswith("| 02 |"))
            lines[i] = lines[i].rsplit("|", 2)[0] + "| cheklangan (qaror) |"
            return "\n".join(lines)
        code, err = self.check_with(edit)
        self.assertEqual(code, 1)
        self.assertIn("faqat P2 uchun", err)


class ClosedEvidenceTest(unittest.TestCase):
    """`yopiq (dalil)` faqat windows-pc dalili bilan; apply S1 va egasi qarorlarini ezmaydi."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        (self.root / "docs/poc/results").mkdir(parents=True)

    def evidence(self, name, environment="windows-pc", status="passed", step="E01.02"):
        doc = {"environment": environment, "steps": [{"id": step, "status": status}]}
        (self.root / "docs/poc/results" / name).write_text(json.dumps(doc))

    def problems(self, text, band="02"):
        with unittest.mock.patch.object(e01_audit, "ROOT", self.root):
            return e01_audit.closed_problems(band, text)

    def test_closed_needs_a_cited_passing_windows_pc_step(self):
        self.assertTrue(self.problems("Yopiq"))
        self.assertTrue(self.problems("results/x.json#E01.02"), "fayl yo'q")
        self.evidence("x.json", environment="lab")
        self.assertTrue(self.problems("results/x.json#E01.02"))
        self.evidence("y.json", status="partial")
        self.assertTrue(self.problems("results/y.json#E01.02"))
        self.evidence("z.json")
        self.assertEqual(self.problems("results/z.json#E01.02"), [])
        self.assertTrue(self.problems("results/z.json#E01.02", band="04"), "boshqa band qadami")

    def test_apply_keeps_closed_and_restricted_rows(self):
        text = e01_audit.AUDIT.read_text(encoding="utf-8")
        lines = text.splitlines()
        for number, status in (("02", "yopiq (dalil)"), ("03", "cheklangan (qaror)")):
            i = next(n for n, l in enumerate(lines) if l.startswith(f"| {number} |"))
            lines[i] = lines[i].rsplit("|", 2)[0] + f"| {status} |"
        with tempfile.TemporaryDirectory() as scratch:
            doc = Path(scratch) / "audit.md"
            doc.write_text("\n".join(lines), encoding="utf-8")
            rows = e01_audit.classify(MAPPING, vitest(), ROOT)
            with unittest.mock.patch.object(e01_audit, "AUDIT", doc):
                e01_audit.apply_doc(MAPPING, rows, "note")
            kept = {l.split("|")[1].strip(): l.rsplit("|", 2)[1].strip() for l in doc.read_text().splitlines() if l.startswith("| 0")}
        self.assertEqual((kept["02"], kept["03"], kept["01"]), ("yopiq (dalil)", "cheklangan (qaror)", "ochiq"))


if __name__ == "__main__":
    unittest.main()
