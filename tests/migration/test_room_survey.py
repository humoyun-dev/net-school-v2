import csv
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from uuid import UUID


SCRIPT = Path(__file__).resolve().parents[2] / "scripts/migration/room-survey.py"
ORG, SITE, FIRST, SECOND, THIRD = [str(UUID(int=n)) for n in range(1, 6)]


class RoomSurveyTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.inventory = Path(scratch.name) / "inventory.csv"
        self.survey = Path(scratch.name) / "survey.csv"
        self.room = dict(tashkilot_id=ORG, bino_id=SITE, xona_id=FIRST, bino="+Shimol",
                         xona="A, 1", satr="xona_jami", royxatdagi_qurilmalar="2")

    @staticmethod
    def write(path, rows, encoding="utf-8"):
        with path.open("w", encoding=encoding, newline="") as out:
            csv_out = csv.DictWriter(out, fieldnames=rows[0])
            csv_out.writeheader()
            csv_out.writerows(rows)

    def run_cli(self, *inputs, success=True):
        run = subprocess.run([sys.executable, SCRIPT, *inputs], capture_output=True,
                             encoding="utf-8", timeout=10)
        if success:
            self.assertEqual(run.returncode, 0, run.stderr)
            return list(csv.DictReader(io.StringIO(run.stdout, newline="")))
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual(run.stdout, "")

    def test_template_and_fresh_counts(self):
        empty = dict(self.room, xona_id=SECOND, xona="B", royxatdagi_qurilmalar="0")
        self.write(self.inventory, [self.room, empty, dict(self.room, satr="os_kesimi"),
                                    dict(self.room, satr="xonasiz_jami", xona_id="")])
        sheet = self.run_cli(self.inventory)
        self.assertEqual(len(sheet), 2)
        by_id = {row["xona_id"]: row for row in sheet}
        self.assertTrue(all(row["holat"] == "tekshirilmagan" for row in sheet))
        self.assertTrue(all(row["fizik_talaba_pc"] == "" for row in sheet))
        self.assertFalse(by_id[FIRST]["bino"].startswith("+"))
        first = dict(by_id[FIRST], fizik_talaba_pc="2", fizik_oqituvchi_pc="1",
                     tarmoq_yoli="Laboratoriya, 1\nKommutator A")
        second = dict(by_id[SECOND], fizik_talaba_pc="0", fizik_oqituvchi_pc="0",
                      tarmoq_yoli="Kommutator B")
        self.write(self.survey, [second, first])
        self.write(self.inventory, [dict(self.room, xona="A yangi", royxatdagi_qurilmalar="3"),
                                    empty, dict(self.room, xona_id=THIRD, xona="C")])
        result = {row["xona_id"]: row for row in self.run_cli(self.inventory, self.survey)}
        self.assertEqual(result[FIRST]["xona"], "A yangi")
        self.assertEqual(result[FIRST]["tarmoq_yoli"], first["tarmoq_yoli"])
        self.assertEqual((result[FIRST]["holat"], result[FIRST]["farq_talaba_pc"]), ("tafovut", "-1"))
        self.assertEqual((result[SECOND]["holat"], result[SECOND]["farq_talaba_pc"]), ("son_mos", "0"))
        self.assertEqual(result[THIRD]["holat"], "tekshirilmagan")

    def test_partially_counted_room_round_trip(self):
        self.write(self.inventory, [self.room])
        row, = self.run_cli(self.inventory)
        row.update(fizik_talaba_pc="3", tarmoq_yoli="+A → B")
        self.write(self.survey, [row], encoding="utf-8-sig")
        partial, = self.run_cli(self.inventory, self.survey)
        self.assertEqual((partial["holat"], partial["farq_talaba_pc"]), ("tekshirilmagan", "1"))
        self.assertFalse(partial["tarmoq_yoli"].startswith("+"))
        self.write(self.survey, [partial], encoding="utf-8-sig")
        self.assertEqual(self.run_cli(self.inventory, self.survey), [partial])

    def test_unmapped_and_stale_rooms(self):
        self.write(self.inventory, [self.room])
        row, = self.run_cli(self.inventory)
        self.write(self.survey, [dict(row, xona_id=SECOND), dict(row, xona_id="")])
        result = {r["xona_id"]: r for r in self.run_cli(self.inventory, self.survey)}
        self.assertEqual(result[FIRST]["holat"], "tekshirilmagan")
        for absent in (SECOND, ""):
            self.assertEqual(result[absent]["holat"], "hubda_yoq")
            self.assertEqual(result[absent]["hub_talaba_pc"], "")

    def test_invalid_input_produces_no_partial_report(self):
        self.write(self.inventory, [self.room])
        row, = self.run_cli(self.inventory)
        for rows in ([row, row], [dict(row, xona_id=""), dict(row, xona_id="")],
                     [dict(row, fizik_oqituvchi_pc="-1")], [{"xona": "A"}]):
            with self.subTest(rows=rows):
                self.write(self.survey, rows)
                self.run_cli(self.inventory, self.survey, success=False)
        self.write(self.inventory, [self.room, self.room])
        self.run_cli(self.inventory, success=False)


if __name__ == "__main__":
    unittest.main()
