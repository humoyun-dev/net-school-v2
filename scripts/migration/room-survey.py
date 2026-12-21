"""Xonalardagi fizik sanovni joriy hub inventari bilan solishtirish."""

import csv
import re
import sys
from itertools import chain
from uuid import UUID


IDS = ("tashkilot_id", "bino_id", "xona_id")
LABELS = ("bino", "xona")
SURVEY = ("fizik_talaba_pc", "fizik_oqituvchi_pc", "tarmoq_yoli")
COLUMNS = (*IDS, *LABELS, "hub_talaba_pc", *SURVEY, "farq_talaba_pc", "holat")
HELP = """Foydalanish: python3 scripts/migration/room-survey.py inventory.csv [survey.csv]

inventory.csv — psql -Xq --csv bilan olingan inventar. Faqat xona_jami satrlari ishlatiladi.
Ikkinchi faylsiz bo‘sh sanov varag‘i chiqadi. Unda fizik talaba va o‘qituvchi PC sonini
hamda tarmoq yo‘lini to‘ldiring. Nol haqiqiy sanov, bo‘sh maydon hali tekshirilmagan.
Hubga kiritilmagan xona uchun tashkilot_id, bino_id va xona nomini yozib, xona_id ni bo‘sh qoldiring.
To‘ldirilgan varaqni ikkinchi fayl sifatida bersangiz, natija joriy inventar bilan solishtiriladi.
Farq fizik talaba PC sonidan hub sonini ayirib hisoblanadi. son_mos shu ikki son tengligini bildiradi.
Natija UTF-8 CSV shaklida standart chiqishga yoziladi."""

# Jadval dasturi matnni formula deb o‘qimasin. Oldin himoyalangan katakka yana belgi qo‘shilmaydi.
FORMULA = re.compile(r"^[\s\ufeff\x00-\x1f]*[=+@\-＝＋＠－\t\r\n]")


def sheet_text(text):
    return "'" + text if FORMULA.match(text) else text


def count(value, column, optional):
    value = value.strip()
    if optional and not value:
        return None
    if not (value.isascii() and value.isdecimal()):
        raise ValueError(f"{column} uchun manfiy bo‘lmagan butun son kerak")
    return int(value)


def read_rooms(path, *, worksheet=False):
    required = IDS + LABELS + (SURVEY if worksheet else ("satr", "royxatdagi_qurilmalar"))
    rooms = {}
    with open(path, encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source, strict=True)
        headers = reader.fieldnames or []
        missing = [field for field in required if field not in headers]
        if missing:
            raise ValueError(f"{path}: ustun yetishmaydi: {', '.join(missing)}")
        if len(headers) != len(set(headers)):
            raise ValueError(f"{path}: ustun nomi takrorlangan")
        for row in reader:
            try:
                if None in row or None in row.values():
                    raise ValueError("kataklar soni sarlavhaga mos emas")
                if not worksheet and row["satr"] != "xona_jami":
                    continue
                manual = worksheet and row["xona_id"] == ""
                if manual and not row["xona"].strip():
                    raise ValueError("xona_id yo‘q bo‘lsa, xona nomi kerak")
                record = {field: sheet_text(row[field]) for field in LABELS}
                for field in IDS:
                    if manual and field == "xona_id":
                        record[field] = ""
                        continue
                    try:
                        record[field] = str(UUID(row[field]))
                    except ValueError:
                        raise ValueError(f"{field} UUID emas") from None
                    if record[field] != row[field].lower():
                        raise ValueError(f"{field} UUID shakliga mos emas")
                key = (record["tashkilot_id"], record["bino_id"], record["xona_id"], record["xona"] if manual else "")
                if key in rooms:
                    raise ValueError("xona kaliti takrorlangan")
                if worksheet:
                    for field in SURVEY[:2]:
                        record[field] = count(row[field], field, optional=True)
                    route = row["tarmoq_yoli"]
                    record["tarmoq_yoli"] = sheet_text(route) if route.strip() else ""
                else:
                    record["hub_talaba_pc"] = count(row["royxatdagi_qurilmalar"], "royxatdagi_qurilmalar", optional=False)
                rooms[key] = record
            except ValueError as error:
                raise ValueError(f"{path}, {reader.line_num}-qator: {error}") from None
    return rooms


def compare(inventory, survey):
    for key in chain(inventory, (k for k in survey if k not in inventory)):
        # Nom va hub soni joriy hisobotdan; eski varaqdan faqat joyidagi sanov olinadi.
        row = {**survey.get(key, {}), **inventory.get(key, {})}
        enrolled = row.get("hub_talaba_pc")
        students = row.get("fizik_talaba_pc")
        if enrolled is None:
            row["holat"] = "hubda_yoq"
        else:
            if students is not None:
                row["farq_talaba_pc"] = students - enrolled
            if students is None or row.get("fizik_oqituvchi_pc") is None or not row.get("tarmoq_yoli"):
                row["holat"] = "tekshirilmagan"
            else:
                row["holat"] = "son_mos" if students == enrolled else "tafovut"
        yield row


def main(args):
    if args in (["-h"], ["--help"]):
        print(HELP)
        return 0
    if len(args) not in (1, 2):
        print(HELP, file=sys.stderr)
        return 2
    inventory = read_rooms(args[0])
    survey = read_rooms(args[1], worksheet=True) if len(args) == 2 else {}
    sys.stdout.reconfigure(encoding="utf-8", newline="")
    writer = csv.DictWriter(sys.stdout, fieldnames=COLUMNS)
    writer.writeheader()
    writer.writerows(compare(inventory, survey))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (ValueError, OSError, csv.Error) as error:
        sys.exit(f"Xato: {error}")
