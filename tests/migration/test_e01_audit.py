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
        binary = self.dir / "binary"
        binary.write_text("x")
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab"),
                                                       "MIGRATION_GO_HUB": str(binary), "MIGRATION_DEVICE_HOST": str(binary)})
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
        case = MAPPING["bands"][6]["cases"][0]  # band 07 birinchi holat
        for status in ("skipped", "todo", "failed", "pending"):
            self.assertEqual(self.states(vitest(other=[(case, status)]))["07"]["status"], "ochiq", status)
        self.assertEqual(self.states(vitest())["07"]["status"], "ochiq")

    def test_passed_case_is_lab_never_closed(self):
        rows = self.states(vitest(passed=ALL_CASES))
        self.assertEqual(rows["23"]["status"], "lab (dalil)")
        self.assertEqual((rows["23"]["expected"], rows["23"]["observed"]), (1, 1))
        # Audit so'zidagi «yuborilgan ≤3» holati ham o'tmaguncha band 07 ochiq (ikkinchi holat probe).
        self.assertEqual(self.states(vitest(passed=ALL_CASES[:0] + [MAPPING["bands"][6]["cases"][0]]))["07"]["status"], "ochiq")
        # Lokal holati yo'q band hech qachon lab bo'lmaydi; hech bir band `yopiq` bo'lmaydi.
        self.assertEqual(rows["01"]["status"], "ochiq")
        self.assertNotIn("yopiq (dalil)", {r["status"] for r in rows.values()})

    def test_missing_binary_is_reported_as_skipped_not_as_failed(self):
        with unittest.mock.patch.dict(os.environ, {"MIGRATION_GO_HUB": "", "MIGRATION_DEVICE_HOST": ""}):
            rows = self.states(vitest(passed=ALL_CASES))
        for band in ("07", "10", "18", "23", "24"):
            self.assertEqual(rows[band]["status"], "ochiq", band)
            self.assertIn("MIGRATION_GO_HUB", rows[band]["reason"])
            self.assertIn("o'tkazildi", rows[band]["reason"])
            self.assertNotIn("holat o'tmadi", rows[band]["reason"])
        self.assertEqual(rows["18"]["skippedEnv"], ["MIGRATION_GO_HUB", "MIGRATION_DEVICE_HOST"])

    def test_apply_refuses_to_downgrade_lab_rows_unless_allowed(self):
        rows = list(self.states(vitest()).values())
        text = e01_audit.AUDIT.read_text(encoding="utf-8")
        lines = text.splitlines()
        i = next(n for n, l in enumerate(lines) if l.startswith("| 23 |"))
        lines[i] = lines[i].rsplit("|", 2)[0] + "| lab (dalil) |"
        doc = self.dir / "audit.md"
        doc.write_text("\n".join(lines), encoding="utf-8")
        argv = ["apply", str(self.dir / "empty.json")]
        (self.dir / "empty.json").write_text('{"testResults": []}')
        err = io.StringIO()
        with unittest.mock.patch.object(e01_audit, "AUDIT", doc), contextlib.redirect_stderr(err):
            self.assertIn("23", [r["band"] for r in e01_audit.downgrades(rows)])
            with self.assertRaises(ValueError) as caught:
                e01_audit.main(argv + ["--no-write"])
            self.assertIn("allow-downgrade", str(caught.exception))
            self.assertEqual(e01_audit.main(argv + ["--no-write", "--allow-downgrade"]), 0)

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

    def test_lab_status_with_an_unwritten_case_is_rejected(self):
        def edit(text):
            lines = text.splitlines()
            i = next(n for n, l in enumerate(lines) if l.startswith("| 11 |"))
            lines[i] = lines[i].rsplit("|", 2)[0] + "| lab (dalil) |"
            return "\n".join(lines)
        code, err = self.check_with(edit)
        self.assertEqual(code, 1)
        self.assertIn("yozilmagan ssenariysi bor", err)

    def test_unwritten_names_must_be_real_cases(self):
        with unittest.mock.patch.object(e01_audit, "load_mapping", lambda: {**MAPPING, "unwritten": [*MAPPING["unwritten"], "nope"]}):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                self.assertEqual(e01_audit.check(), 1)
        self.assertIn("`unwritten` da noma'lum holat: nope", err.getvalue())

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
    """`yopiq (dalil)` faqat criteria.mjs ning haqiqiy tekshiruvidan o'tgan windows-pc dalili bilan; apply S1 qatorlarini ezmaydi."""

    RELEASE = {"hub": "1.0.0", "student": "1.0.0", "teacher": "1.0.0"}

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name) / "poc"
        (self.base / "results").mkdir(parents=True)

    def protocol(self, name="p-manual.md", filled=True):
        body = ("# Bayonnoma\n\n- Reliz: hub 1.0.0, talaba 1.0.0, o'qituvchi 1.0.0\n\nImzo yoki tasdiq (rol): IT muhandisi\n"
                if filled else "# Bayonnoma\n\n- Reliz: …\n\nImzo yoki tasdiq (rol): …\n")
        (self.base / "results" / name).write_text(body)
        return f"results/{name}"

    def evidence(self, name="ok.json", band="02", **extra):
        kwargs = dict(environment="windows-pc", release=self.RELEASE, conditions={"devices": ["PC-07"]},
                      protocol=self.protocol(), date="2026-12-20",
                      steps=[{"id": f"E01.{band}", "stat": "count", "unit": "ta", "value": 0, "limit": 0}])
        kwargs.update(extra)
        evidence.write(self.base / "results" / name, **kwargs)
        return name

    def problems(self, text, band="02"):
        return e01_audit.closed_problems(band, text, self.base)

    def test_fully_valid_evidence_is_accepted(self):
        self.assertEqual(self.problems(f"x results/{self.evidence()}#E01.02"), [])

    def test_hand_typed_stub_is_rejected(self):
        self.protocol()
        stub = {"environment": "windows-pc", "protocol": "results/p-manual.md", "steps": [{"id": "E01.02", "status": "passed"}]}
        (self.base / "results" / "stub.json").write_text(json.dumps(stub))
        self.assertTrue(self.problems("results/stub.json#E01.02"))

    def test_lab_unfilled_protocol_and_wrong_environment_are_rejected(self):
        self.assertTrue(self.problems("Yopiq"))
        self.assertTrue(self.problems("results/missing.json#E01.02"))
        with unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.base / "lab")}):
            evidence.write(self.base / "lab" / "lab.json", environment="lab", release=self.RELEASE, conditions={},
                           protocol="results/e-manual.md", steps=[{"id": "E01.02", "stat": "count", "unit": "ta", "value": 0, "limit": 0}])
        (self.base / "results" / "lab.json").write_text((self.base / "lab" / "lab.json").read_text())
        self.assertTrue(self.problems("results/lab.json#E01.02"), "lab dalili results/ ga ko'chirilsa ham yopmaydi")
        self.evidence("blank.json", protocol=self.protocol("b-manual.md", filled=False))
        self.assertTrue(self.problems("results/blank.json#E01.02"), "bo'sh shablon")
        self.evidence("staging.json", environment="staging")
        self.assertTrue(self.problems("results/staging.json#E01.02"), "muhit windows-pc emas")
        self.evidence("over.json", steps=[{"id": "E01.02", "stat": "count", "unit": "ta", "value": 1, "limit": 0}])
        self.assertTrue(self.problems("results/over.json#E01.02"), "qiymat chegaradan oshgan")
        self.evidence("other.json", band="04")
        self.assertTrue(self.problems("results/other.json#E01.02"), "boshqa band qadami")

    def test_traversal_and_symlink_escape_are_rejected(self):
        self.evidence("ok.json")
        self.assertTrue(self.problems("results/../results/ok.json#E01.02"))
        self.assertTrue(self.problems("results/sub/../ok.json#E01.02"))
        outside = self.base.parent / "outside"
        outside.mkdir()
        evidence.write(outside / "o.json", environment="windows-pc", release=self.RELEASE, conditions={"devices": ["PC-07"]},
                       protocol="results/p-manual.md", date="2026-12-20",
                       steps=[{"id": "E01.02", "stat": "count", "unit": "ta", "value": 0, "limit": 0}])
        (self.base / "results" / "link.json").symlink_to(outside / "o.json")
        self.assertTrue(self.problems("results/link.json#E01.02"), "symlink tashqariga chiqadi")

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


class RecordTest(unittest.TestCase):
    """`record`: odam o'lchagan qiymatlardan `check` qabul qiladigan dalil yozadi, rad etiladiganidan fayl qolmaydi."""

    ARGS = {"--date": "2026-12-20", "--environment": "windows-pc", "--hub": "1.0.0", "--student": "1.0.0",
            "--teacher": "1.0.0", "--device": "PC-07", "--expected": "5", "--observed": "5", "--value": "0"}
    REF = "results/2026-12-20-e01-02.json#E01.02"
    FILLED = "- Reliz: hub 1.0.0, talaba 1.0.0, o'qituvchi 1.0.0\n\nImzo yoki tasdiq (rol): IT muhandisi\n"

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        (self.base / "results").mkdir()
        self.protocol = self.base / "results/2026-12-20-e01-02-manual.md"
        self.protocol.write_text(self.FILLED)
        patched = unittest.mock.patch.object(e01_audit, "POC", self.base)
        patched.start()
        self.addCleanup(patched.stop)

    def record(self, changed=()):
        args = {**self.ARGS, **dict(changed)}
        argv = ["record", "02", *[part for name, value in args.items() if value is not None for part in (name, value)]]
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            try:
                return e01_audit.main(argv), out.getvalue()
            except SystemExit as stop:  # argparse
                return stop.code, out.getvalue()
            except (ValueError, OSError) as error:  # __main__ buni 2-kod bilan chiqaradi
                return 2, str(error)

    def written(self):
        return sorted(p.name for p in (self.base / "results").glob("*.json"))

    def test_recorded_evidence_closes_the_band_in_check(self):
        code, out = self.record()
        self.assertEqual(code, 0, out)
        self.assertIn(self.REF, out)
        lines = e01_audit.AUDIT.read_text(encoding="utf-8").splitlines()
        i = next(n for n, l in enumerate(lines) if l.startswith("| 02 |"))
        lines[i] = lines[i].rsplit("|", 3)[0] + f"| {self.REF} | yopiq (dalil) |"
        doc = self.base / "audit.md"
        doc.write_text("\n".join(lines), encoding="utf-8")
        with unittest.mock.patch.object(e01_audit, "AUDIT", doc):
            self.assertEqual(e01_audit.check(), 0)

    def test_every_measured_field_is_required(self):
        for name in self.ARGS:
            self.assertEqual(self.record({name: None})[0], 2, name)
        self.assertEqual(self.written(), [])

    def test_existing_evidence_is_not_overwritten(self):
        self.assertEqual(self.record()[0], 0)
        path = self.base / "results/2026-12-20-e01-02.json"
        first = path.read_bytes()
        self.assertEqual(self.record({"--expected": "6", "--observed": "6"})[0], 2)
        self.assertEqual(path.read_bytes(), first)

    def test_what_check_would_not_accept_leaves_no_file(self):
        for label, changed in {"nosozlik bor": {"--value": "1"}, "hammasi kuzatilmagan": {"--observed": "4"},
                               "bo'sh yurish": {"--expected": "0", "--observed": "0"}, "lab muhiti": {"--environment": "lab"},
                               "staging": {"--environment": "staging"}, "Mac qurilmasi": {"--device": "macbook-1"},
                               "Wine qurilmasi": {"--device": "nswine-pc"}, "boshqa reliz": {"--hub": "2.0.0"},
                               "bayonnoma yo'q": {"--date": "2026-12-19"}}.items():
            code, out = self.record(changed)
            self.assertEqual((code, self.written()), (2, []), f"{label}: {out}")
        self.protocol.write_text("- Reliz: …\n\nImzo yoki tasdiq (rol): …\n")
        self.assertEqual((self.record()[0], self.written()), (2, []), "bo'sh shablon")


if __name__ == "__main__":
    unittest.main()
