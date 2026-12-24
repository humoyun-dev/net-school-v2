#!/usr/bin/env bash
# G01-G05: to'lqin kuni oxirida hisobot va to'xtatish qoidasi (runbook: docs/poc/migration-g-rollout.md §4.4, §6).
#
#   wave-day.sh <G01..G05> <sana YYYY-MM-DD> <rooms-file> --environment lab|campus --dir <katalog> \
#       --from <ISO vaqt, mintaqa bilan> --to <ISO vaqt> --clock <chrony.json> --hub V --student V --teacher V \
#       --files-lost <N> --file-check-ref <fayl> [--conditions <JSON>] [--expect-rooms <N>] [--min-span-hours <H>] \
#       [--heartbeats <csv>] [--sends <csv>] [--watch <reconnect_watch json> ...] \
#       [--server <nom> [--host-csv <csv> ...]] [--skip-file-check (faqat lab)]
#
# Kirishlar (aniq, standart qiymatsiz; yo'q bo'lsa kod 2 va hech narsa yozilmaydi):
#   --environment  MAJBURIY, standarti YO'Q va muhit o'zgaruvchisidan olinmaydi. `campus`: natija docs/poc/results/ ga.
#                  `lab`: mashq; natija, bayonnoma skeleti va to'xtatish yozuvi faqat repodan tashqari lab katalogiga
#                  ($NETSCHOOL_LAB_EVIDENCE yoki ~/.netschool/migration-lab/evidence), docs/poc/results/ ga hech qachon.
#   <rooms-file>   har qatorda bitta xona UUID (# izoh mumkin), kumulyativ ro'yxat. Bo'sh ro'yxat rad etiladi. Hisobotda
#                  har xona onlayn nishon soni > 0 bilan chiqishi shart (o'lchanmagan xona «0 yo'qotish» emas).
#   --expect-rooms xonalar soni. G05 da MAJBURIY va rooms-file dagi songa teng; campus G05 da 100. Boshqa to'lqinlarda berilsa
#                  tekshiriladi (adashgan ro'yxatni ushlaydi). 100 xonali campus G05 dan boshqa hamma yurishda K qadamlari
#                  `partial` bo'lishi shart: `passed` bo'lsa kod 2 (to'lqin miqyosi indeks qatorini yopmaydi).
#   --files-lost   MAJBURIY: fayl solishtiruvi (file-check.sql / data-check.sh, runbook §4.4) topgan yo'qolgan fayllar soni.
#                  Berilmasa «FILE CHECK NOT RUN», kod 2. > 0 bo'lsa to'xtatish. `--skip-file-check` faqat `lab` da;
#                  u chiqishda baland ovozda yoziladi va dalil `conditions.fileCheck` da qayd etiladi.
#   --file-check-ref  campus da --files-lost bilan MAJBURIY: operator keltirgan saqlangan file-check/data-check chiqishi. Bu
#                  AUDIT IZI, tekshirilgan dalil EMAS: wave-day mazmunini o'qimaydi va `--files-lost` ning to'g'riligini isbotlamaydi.
#                  Faqat shu bog'lanadi: fayl mavjud, kamida 1 bayt, o'zgargan vaqti `--to` dan keyin (tekshiruv jurnal to'xtagach
#                  yuradi) va kelajakda emas. Sha256 va yo'li dalilda `conditions.fileCheck = {source: "operator", filesLost,
#                  ref, sha256}` bo'lib qoladi («run: true» deb yozilmaydi).
#                  TODO (Task 22 / E03): file-check.sql chiqish formati (sarlavha, sanoq) paydo bo'lgach, shu yerda mazmun tekshiruvi
#                  qo'shiladi. Keyingi mezon tekshiruvchisi `source: "operator"` ni TEKSHIRILMAGAN deb olishi va har to'lqin+kun uchun
#                  ref sha256 ning noyobligini talab qilishi kerak (bir fayl ikki kunga ko'rsatilmasin).
#   --dir          jurnallar katalogi (repodan tashqarida, docs/poc/results/ ichida emas; runbook §4.2). Undan olinadi:
#                    <G0n>-heartbeat-<sana>.csv   (reconnect_watch.py record; bo'lmasa skript to'xtaydi)
#                    <G0n>-fanout-<sana>.csv      (classroom_probe fanout)
#                    <G0n>-host.csv, <G0n>-pg.csv (G04/G05: sample_host.py record; <G0n>-host.csv majburiy, -pg.csv bo'lsa)
#                  va xom hisobot CSV <G0n>-report-<sana>.csv yoziladi (xato bilan tugasa olib tashlanadi).
#   --from/--to    hisobot oynasi (mintaqa bilan). Ikkala vaqtning sanasi <sana> bo'lishi shart. Oyna kamida
#                  --min-span-hours (standart 6; 6 dan kamini faqat lab ruxsat etadi). Jurnal oynani qoplashi shart.
#   --clock        {"maxOffsetMs": ..., "hosts": [...]} (chrony, barcha hostlar bo'yicha).
#   --conditions   JSON obyekt (campus da devices yoki hosts shart; mac/wine/nsmig/lab belgilari rad etiladi, evidence.py
#                  qoidasi). Unga `wave`, `roomCount`, `window`, `fileCheck` qo'shiladi.
#   --watch        reconnect_watch.py watch natijasi (takrorlanishi mumkin): tekshiriladi va nusxalanadi, muhiti
#                  --environment bilan, `date` va `conditions.wave` esa <sana> va <G0n> bilan bir xil bo'lishi shart
#                  (watch ni `--date <sana> --conditions '{"wave":"G0n",...}'` bilan yozing). campus da G01 K05 ni, G05 K05 va K06 ni shunday talab qiladi.
#   --server       G04/G05: sample_host.py summarize --server <nom> --central (K08, K09). To'liq campus G05 (100 xona) dan boshqa
#                  hamma yurishda `--stage <G0n>` beriladi: K08/K09 `partial` qoladi. <nom> `#start` dagi host nomi;
#                  --conditions da `server` kaliti bo'lmasligi shart (u o'lchovdan olinadi). campus da G04/G05 uchun majburiy.
#
# Ketma-ketlik: campus-report.sql (psql, faqat o'qish) -> campus_report.py -> sample_host.py summarize -> legacy-report.sql.
# Legacy qoidasi (lab va campus): rooms-file dagi har xona legacy hisobotida bo'lishi va legacy_found = 0, unreported = 0
# bo'lishi shart, aks holda kod 2 (to'xtatish emas, yozuv yozilmaydi). Belgini .NET talaba xizmati yuboradi (Go helper
# yubormaydi) va u 90 soniya yashaydi: skript to'lqin xonalarining PC'lari yoniq paytda yurgiziladi.
# Natijalar avval vaqtinchalik `.stage-*` nomlarga yoziladi va faqat hamma tekshiruv o'tgach joyiga ko'chiriladi: kod 2 da
# katalogda hech narsa qolmaydi. Natijalar <katalog>/<sana>-<g0n>-{campus,reconnect-N,host}.json, -campus-rooms.csv,
# -legacy.csv, bayonnoma skeleti <sana>-<g0n>-manual.md (g-wave-day.md nusxasi; mavjud fayl ustidan yozilmaydi).
# Skript hech qachon `G0n` darvoza qadamini yozmaydi va «Reliz» hamda «Imzo» qatorlarini to'ldirmaydi: bu odamning ishi (§5).
#
# To'xtatish qoidasi (spec G): K10, K11 yoki K12 > 0, observed != expected, `stop: true`, yo'qolgan fayl (--files-lost > 0) yoki
# campus_report.py kod 3. Birinchi qatorda «TARQATISH TO'XTATILSIN», kod 3, boshqa yig'uvchilar yurmaydi. Vakolatli to'xtatish
# yozuvi repodan tashqarida, hamma checkout uchun bitta: ${NETSCHOOL_STOP_DIR:-~/.netschool/rollout-stop}/<G0n>-<sana>-stop.json
# (lab mashqida `lab-` old qo'shimchasi bilan: mashq campus kunini to'smaydi). Nusxasi dalil yonida <sana>-<g0n>-stop.json.
# Shu to'lqin va sana uchun keyingi yurishlar avval vakolatli katalogni tekshiradi va yozuvni olib tashlamaguncha kod 3 bilan
# rad etadi: uni faqat qaror egasi (runbook §6) qo'lda o'chiradi. Yozuvni yozib bo'lmasa «STOP RECORD NOT WRITTEN» chiqadi, kod baribir 3.
# Kill -9 dan qolgan `.stage-<pid>-*` fayllar keyingi yurish boshida (pid tirik bo'lmasa) o'chiriladi.
# umask 077: dalil, hisobot va xom CSV (--dir) fayllari 0600 bo'ladi, ularni faqat shu skriptni yurgizgan hisob (operator) o'qiydi;
# QA va qaror egasi ularni operatordan nazorat ostida oladi (egasi chmod g+r qilsa ham bo'ladi). Vakolatli to'xtatish katalogi
# bitta hisob yoki umumiy mount bo'lishi shart (hamma checkout shuni ko'radi). campus da NETSCHOOL_STOP_DIR /tmp, repo yoki
# mktemp ko'rinishidagi katalogga ko'rsatsa rad etiladi; katalog yaratiladi (0700) va yozish sinaladi; yo'li har yurishda chiqadi
# va dalilda `conditions.stopRecord`. Yozuvni o'chirish qaror egasining ishi (runbook §6).
# Chiqish kodi: 0 toza (o'tkazib yuborilgan qadam bo'lsa chiqishda ro'yxati), 2 kirish yoki vosita xatosi, to'liqsiz o'lchov
# (jurnal yo'q, yig'uvchi yiqildi, expected 0, majburiy qadam o'tkazib yuborilgan, legacy qoidasi buzilgan), 3 to'xtatish
# (2 dan ustun).
# psql faqat o'qish (default_transaction_read_only=on). PGSSLMODE=verify-full tashqaridan berilishi shart (campus va lab);
# PGDATABASE/PGSERVICE/PGOPTIONS dagi sslmode=disable|allow|prefer|require|verify-ca rad etiladi. Skript sslmode ni o'zgartirmaydi.
# psql stderr dan faqat xato sarlavhalari ko'rsatiladi (DETAIL va qator mazmuni emas). Parol chiqarilmaydi.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
BANNER="TARQATISH TO'XTATILSIN"

fail() { echo "wave-day: $1" >&2; exit 2; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

wave="" date="" rooms_file="" environment="" dir="" from="" to="" clock="" hub="" student="" teacher=""
conditions="{}" heartbeats="" sends="" server="" files_lost="" file_ref="" expect_rooms="" min_span="6" skip_file_check=0
umask 077
host_csvs=() watches=() pos=() bad_args=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --skip-file-check) skip_file_check=1; shift ;;
    --environment|--dir|--from|--to|--clock|--hub|--student|--teacher|--conditions|--heartbeats|--sends|--watch|--server|--host-csv|--files-lost|--file-check-ref|--expect-rooms|--min-span-hours)
      if [ "$#" -lt 2 ]; then bad_args="$bad_args $1(qiymat yo'q)"; shift; continue; fi
      case "$1" in
        --environment) environment=$2 ;; --dir) dir=$2 ;; --from) from=$2 ;; --to) to=$2 ;; --clock) clock=$2 ;;
        --hub) hub=$2 ;; --student) student=$2 ;; --teacher) teacher=$2 ;; --conditions) conditions=$2 ;;
        --heartbeats) heartbeats=$2 ;; --sends) sends=$2 ;; --server) server=$2 ;; --files-lost) files_lost=$2 ;; --file-check-ref) file_ref=$2 ;;
        --expect-rooms) expect_rooms=$2 ;; --min-span-hours) min_span=$2 ;;
        --watch) watches+=("$2") ;; --host-csv) host_csvs+=("$2") ;;
      esac
      shift 2 ;;
    -*) bad_args="$bad_args $1(noma'lum)"; shift ;;
    *) pos+=("$1"); shift ;;
  esac
done
# Noto'g'ri argumentlar to'xtatish yozuvi tekshirilgandan KEYIN rad etiladi: to'xtatilgan to'lqinning xato qayta yurishi ham kod 3 oladi.
[ "${#pos[@]}" -ge 2 ] || fail "ishlatilishi: wave-day.sh <G0n> <sana> <rooms-file> --environment lab|campus ... (--help)"
wave=${pos[0]} date=${pos[1]} rooms_file=${pos[2]:-}

PYCODE=$(cat <<'PY'
import csv, json, os, re, sys
from datetime import datetime, date as Date, timezone

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
KEYS = ("K10", "K11", "K12")


def bail(message, code=2):
    print(message, file=sys.stderr)
    sys.exit(code)


def num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == value and abs(value) != float("inf")


def load(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        bail(f"{path} o'qilmadi yoki JSON emas")


def stamp(text):
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        bail(f"vaqt ISO emas: {text!r}")
    if value.tzinfo is None:
        bail(f"vaqt mintaqasiz: {text!r} (Z yoki +05:00 kerak)")
    return value


def evidence_module():
    sys.path.insert(0, os.environ["WD_HERE"])
    import evidence  # LAB_MARKER, _strings, _names: Task 1 qoidasi qayta yozilmaydi
    return evidence


def roomlist(path):
    try:
        lines = [l.strip() for l in open(path, encoding="utf-8").read().splitlines()]
    except OSError:
        bail(f"{path} o'qilmadi")
    rooms = [l for l in lines if l and not l.startswith("#")]
    if [r for r in rooms if not UUID.match(r)] or not rooms:
        bail("rooms-file: har qatorda bitta xona UUID kerak, ro'yxat bo'sh bo'lmasligi shart")
    if len(set(rooms)) != len(rooms):
        bail("rooms-file: takroriy xona")
    return rooms


cmd, args = sys.argv[1], sys.argv[2:]
if cmd == "date":
    try:
        ok = re.fullmatch(r"\d{4}-\d{2}-\d{2}", args[0]) and Date.fromisoformat(args[0])
    except ValueError:
        ok = False
    if not ok:
        bail(f"sana YYYY-MM-DD va kalendar sanasi bo'lishi kerak: {args[0]!r}")
elif cmd == "window":  # from to sana minSpanHours -> soat
    start, end = stamp(args[0]), stamp(args[1])
    try:
        minimum = float(args[3])
    except ValueError:
        bail(f"--min-span-hours son bo'lishi kerak: {args[3]!r}")
    if not start < end:
        bail("--from --to dan oldin bo'lishi kerak")
    for label, value in (("--from", start), ("--to", end)):
        if value.date().isoformat() != args[2]:
            bail(f"{label} sanasi {value.date()} to'lqin sanasi {args[2]} bilan mos emas")
    span = (end - start).total_seconds() / 3600
    if span < minimum:
        bail(f"oyna {span:.1f} soat, kamida {minimum:g} soat kerak (to'liq dars kuni)")
    print(f"{span:.2f}")
elif cmd == "rooms":
    print(",".join(roomlist(args[0])))
elif cmd == "clock":
    clock = load(args[0])
    hosts = clock.get("hosts") if isinstance(clock, dict) else None
    if not (isinstance(clock, dict) and num(clock.get("maxOffsetMs")) and clock["maxOffsetMs"] >= 0
            and isinstance(hosts, list) and hosts and all(isinstance(h, str) and h.strip() for h in hosts)):
        bail("--clock: maxOffsetMs >= 0 va bo'sh bo'lmagan hosts ro'yxati kerak")
elif cmd == "campus-check":  # conditions JSON, clock fayli
    ev = evidence_module()
    try:
        cond = json.loads(args[0])
    except ValueError:
        cond = None
    if not isinstance(cond, dict):
        bail("--conditions JSON obyekt bo'lishi kerak")
    if not (ev._names(cond.get("devices")) or ev._names(cond.get("hosts"))):
        bail("campus: --conditions da devices yoki hosts (qurilma ID yoki hostname) kerak")
    for text in [*ev._strings(cond), *ev._strings(load(args[1]).get("hosts"))]:
        if ev.LAB_MARKER.search(text):
            bail(f"campus: {text!r} mac/wine/lab mashqiga o'xshaydi; campus dalilida bo'lmaydi")
elif cmd == "conditions":  # conditions wave roomCount from to span fileCheck
    try:
        value = json.loads(args[0])
    except ValueError:
        value = None
    if not isinstance(value, dict):
        bail("--conditions JSON obyekt bo'lishi kerak")
    print(json.dumps({**value, "wave": args[1], "roomCount": int(args[2]),
                      "window": {"from": args[3], "to": args[4], "spanHours": float(args[5])},
                      "fileCheck": json.loads(args[6]), "stopRecord": args[7]}, ensure_ascii=False))
elif cmd == "outdir":  # root yo'l...: hech biri docs/poc/results/ ichida emas
    root = os.path.realpath(args[0])
    results = os.path.join(root, "docs", "poc", "results")
    for path in args[1:]:
        real = os.path.realpath(path)  # symlink ham ochiladi
        if real == results or real.startswith(results + os.sep):
            bail(f"{path} docs/poc/results/ ichida: lab mashqi va xom jurnallar u yerga yozilmaydi")
elif cmd == "fcjson":  # filesLost ref sha256
    print(json.dumps({"source": "operator", "filesLost": int(args[0]), "ref": args[1] or None, "sha256": args[2] or None},
                     ensure_ascii=False))
elif cmd == "sha256":  # fayl, --to -> hash; mavjud, bo'sh emas, --to dan keyin yozilgan va kelajakda emas
    import hashlib
    import time
    try:
        data = open(args[0], "rb").read()
        modified = os.stat(args[0]).st_mtime
    except OSError:
        bail(f"{args[0]} o'qilmadi")
    if not data.strip():
        bail(f"{args[0]} bo'sh: fayl solishtiruvi chiqishi emas")
    if modified < stamp(args[1]).timestamp():
        bail(f"{args[0]} --to ({args[1]}) dan oldin o'zgargan: fayl solishtiruvi jurnal to'xtagach yurishi kerak")
    if modified > time.time() + 5:
        bail(f"{args[0]} o'zgargan vaqti kelajakda")
    print(hashlib.sha256(data).hexdigest())
elif cmd == "stopdir":  # katalog, override(1|""), TMPDIR: campus da override /tmp, mktemp ko'rinishidagi katalogga ko'rsatmasin
    if args[1]:
        real = os.path.realpath(args[0])
        roots = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"]
        if args[2]:
            roots.append(os.path.realpath(args[2]))
        for base in roots:
            if real == base or real.startswith(base.rstrip(os.sep) + os.sep):
                bail(f"campus: NETSCHOOL_STOP_DIR vaqtinchalik katalogda ({base}): vakolatli yozuv yo'qolishi mumkin")
        for part in real.split(os.sep):
            if re.match(r"^(tmp|temp)[._-]?[A-Za-z0-9_]{4,}$", part) or re.match(r"^[^.].*\.[A-Za-z0-9]{6}$", part):
                bail(f"campus: NETSCHOOL_STOP_DIR mktemp ko'rinishida ({part}): doimiy umumiy katalog kerak")
elif cmd == "outside":  # root yo'l: yo'l repo ichida emas
    root = os.path.realpath(args[0])
    real = os.path.realpath(args[1])
    if real == root or real.startswith(root + os.sep):
        bail(f"{args[1]} repo ichida: vakolatli to'xtatish yozuvi repodan tashqarida turishi shart")
elif cmd == "watch":  # fayl muhit to'liq(0/1) wave sana -> qadam IDlari
    doc = load(args[0])
    if not (isinstance(doc, dict) and doc.get("schema") == "netschool-evidence/1" and isinstance(doc.get("steps"), list)):
        bail("--watch: netschool-evidence/1 dalili emas")
    if doc.get("environment") != args[1]:
        bail(f"--watch muhiti {doc.get('environment')!r}, --environment {args[1]!r}: lab va campus aralashtirilmaydi")
    if doc.get("date") != args[4] or (doc.get("conditions") or {}).get("wave") != args[3]:
        bail(f"--watch {args[3]} / {args[4]} to'lqin kuniga tegishli emas (dalil: wave {(doc.get('conditions') or {}).get('wave')!r}, "
             f"date {doc.get('date')!r})")
    steps = [s for s in doc["steps"] if isinstance(s, dict)]
    ids = [s.get("id") for s in steps if s.get("id") in ("K05", "K06")]
    if not ids:
        bail("--watch: K05 yoki K06 qadami yo'q")
    if args[1] == "campus" and args[2] != "1" and any(s.get("status") == "passed" for s in steps):
        bail("--watch: to'lqin miqyosidagi qadam `passed` yozilgan; indeks qatorini yopmasligi uchun `partial` bo'lishi kerak")
    print(" ".join(ids))
elif cmd == "scale":  # fayl muhit to'liq(0/1)
    doc = load(args[0])
    steps = doc.get("steps", []) if isinstance(doc, dict) else []
    if doc.get("environment") != args[1]:
        bail(f"{args[0]}: muhit {doc.get('environment')!r}, --environment {args[1]!r}")
    if args[1] == "campus" and args[2] != "1" and any(isinstance(s, dict) and s.get("status") == "passed" for s in steps):
        bail(f"{args[0]}: to'lqin miqyosidagi qadam `passed` yozilgan (faqat 100 xonali campus G05 yopa oladi)")
elif cmd == "evidence":  # fayl muhit to'liq(0/1) fileCheckJSON -> 0 toza, 3 to'xtatish, 2 xato
    doc = load(args[0])
    reasons, errors = [], []
    if not isinstance(doc, dict):
        bail("dalil obyekt emas")
    steps = [s for s in doc.get("steps", []) if isinstance(s, dict)]
    if doc.get("environment") != args[1]:
        errors.append(f"dalil muhiti {doc.get('environment')!r}, --environment {args[1]!r}")
    if (doc.get("conditions") or {}).get("fileCheck") != json.loads(args[3]):
        errors.append("dalil fayl solishtiruvi qaydini (conditions.fileCheck) yozmagan: tekshiruv yurmagan deb olinadi")
    for key in KEYS:
        found = [s for s in steps if s.get("id") == key]
        if len(found) != 1:
            errors.append(f"{key}: dalilda {len(found)} ta qadam (aniq bitta kerak)")
            continue
        step = found[0]
        if not all(num(step.get(k)) for k in ("value", "expected", "observed")):
            errors.append(f"{key}: value/expected/observed son emas (bo'shliq «0 yo'qotish» emas)")
            continue
        if step["value"] > 0:
            reasons.append(f"{key} = {step['value']:g} (> 0)")
        if step["observed"] != step["expected"]:
            reasons.append(f"{key}: observed {step['observed']:g} != expected {step['expected']:g}")
        if step["expected"] <= 0:
            errors.append(f"{key}: expected {step['expected']:g} <= 0: onlayn nishon o'lchanmagan, bo'sh o'lchov «0 yo'qotish» emas")
    if doc.get("stop") is True:
        reasons.append("campus_report.py: stop = true")
    if args[1] == "campus" and args[2] != "1":
        for step in steps:
            if step.get("status") == "passed":
                errors.append(f"{step.get('id')}: to'lqin miqyosida `passed` yozilgan (faqat 100 xonali campus G05 yopa oladi)")
    for line in reasons:
        print(line)
    for line in errors:
        print("XATO: " + line)
    sys.exit(3 if reasons else 2 if errors else 0)
elif cmd == "roomscsv":  # rooms-file, csv: har xonada onlayn nishon > 0
    rooms = roomlist(args[0])
    try:
        with open(args[1], encoding="utf-8", newline="") as handle:
            rows = {r.get("room_id"): r for r in csv.DictReader(handle)}
    except OSError:
        bail(f"{args[1]} o'qilmadi")
    if set(rows) != set(rooms):
        bail(f"xonalar CSV si rooms-file ga teng emas: yo'q {sorted(set(rooms) - set(rows))[:3]}, ortiqcha {sorted(set(rows) - set(rooms))[:3]}")
    for room in rooms:
        try:
            online = float(rows[room].get("online", ""))
        except ValueError:
            bail(f"xona {room}: online soni son emas")
        if not online > 0:
            bail(f"xona {room}: onlayn nishon {online:g}: o'lchanmagan xona «0 yo'qotish» emas")
elif cmd == "legacy":  # rooms-file, legacy-report.sql csv: to'lqin xonalarida iz ham, hisobotsiz qurilma ham yo'q
    try:
        with open(args[1], encoding="utf-8", newline="") as handle:
            rows = {r["room_id"]: (int(r["legacy_found"]), int(r["unreported"])) for r in csv.DictReader(handle)}
    except (OSError, KeyError, TypeError, ValueError):
        bail(f"{args[1]}: legacy hisoboti o'qilmadi (room_id, legacy_found, unreported kerak)")
    bad = []
    for room in roomlist(args[0]):
        if room not in rows:
            bad.append(f"xona {room}: legacy hisobotida yo'q (o'lchanmagan xona toza emas)")
        elif any(rows[room]):
            bad.append("xona %s: legacy_found = %d, unreported = %d" % (room, *rows[room]))
    if bad:
        bail("\n".join([*bad, "to'lqin kuni o'tmadi (kod 2, to'xtatish emas). Qurilma nomlari: legacy-report.sql. "
                                "Belgi 90 soniya yashaydi: PC'lar yoniq paytda qayta yurgizing."]))
elif cmd == "stopfile":  # yo'l wave sana muhit sabablar... (katalog yaratiladi; mavjud yozuv ustidan yozilmaydi)
    os.makedirs(os.path.dirname(args[0]), exist_ok=True)
    body = {"wave": args[1], "date": args[2], "environment": args[3], "reasons": args[4:],
            "recordedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "note": "Tarqatish to'xtatilgan. Faqat qaror egasi (runbook §6) bu faylni qo'lda o'chiradi."}
    with open(args[0], "x", encoding="utf-8") as out:
        json.dump(body, out, indent=2, ensure_ascii=False)
        out.write("\n")
elif cmd == "summary":
    doc = load(args[0])
    for step in doc.get("steps", []) if isinstance(doc, dict) else []:
        if isinstance(step, dict):
            parts = [f"{k}={step[k]}" for k in ("value", "limit", "expected", "observed") if num(step.get(k))]
            print(f"  {step.get('id')}: {' '.join(parts)} [{step.get('status')}]")
PY
)
py() { WD_HERE="$here" python3 -I -c "$PYCODE" "$@"; }

# --- argumentlar ---
case "$wave" in G0[1-5]) ;; *) fail "to'lqin G01..G05 bo'lishi kerak: $wave" ;; esac
py date "$date" || exit 2
[ -n "$environment" ] || fail "--environment majburiy (lab yoki campus), standart qiymati yo'q"
case "$environment" in lab|campus) ;; *) fail "--environment faqat lab yoki campus: $environment" ;; esac
# --- to'xtatish yozuvi: to'lqin, sana va muhit ma'lum bo'lishi bilan, boshqa argumentlar tekshirilishidan oldin ---
# (to'xtatilgan to'lqinning noto'g'ri qayta yurishi ham kod 3 va banner oladi; kod 2 faqat to'lqin/sana/muhit yaroqsiz bo'lsa)
lower=$(printf '%s' "$wave" | tr 'A-Z' 'a-z')
prefix="$date-$lower"
if [ "$environment" = lab ]; then
  out=${NETSCHOOL_LAB_EVIDENCE:-}
  if [ -z "$out" ]; then
    [ -n "${HOME:-}" ] || fail "HOME o'rnatilmagan va NETSCHOOL_LAB_EVIDENCE berilmagan: lab katalogi aniq emas"
    out="$HOME/.netschool/migration-lab/evidence"
  fi
  py outdir "$root" "$out" || exit 2  # katalog yaratilishidan oldin
  mkdir -p "$out" 2>/dev/null || true
else
  out="$root/docs/poc/results"
fi
[ -d "$out" ] || fail "chiqish katalogi yo'q: $out"
out=$(cd "$out" && pwd -P)
stop_json="$out/$prefix-stop.json"
stop_dir=${NETSCHOOL_STOP_DIR:-}
if [ -z "$stop_dir" ]; then
  [ -n "${HOME:-}" ] || fail "HOME o'rnatilmagan va NETSCHOOL_STOP_DIR berilmagan: vakolatli to'xtatish katalogi aniq emas"
  stop_dir="$HOME/.netschool/rollout-stop"
fi
py outside "$root" "$stop_dir" || exit 2
stop_name="$wave-$date-stop.json"
[ "$environment" != lab ] || stop_name="lab-$stop_name"
stop_auth="$stop_dir/$stop_name"
for record in "$stop_auth" "$stop_json"; do
  if [ -e "$record" ]; then
    echo "$BANNER"
    echo "to'lqin $wave, $date: oldingi to'xtatish yozuvi bor: $record"
    echo "Qaror egasi (runbook §6) uni qo'lda o'chirmaguncha shu to'lqin va sana uchun hisobot yurmaydi."
    exit 3
  fi
done

[ -z "$bad_args" ] || fail "argument xatosi:$bad_args (--help)"
[ "${#pos[@]}" -eq 3 ] || fail "ishlatilishi: wave-day.sh <G0n> <sana> <rooms-file> --environment lab|campus ... (--help)"
for need in dir from to clock hub student teacher; do
  [ -n "${!need}" ] || fail "--$need majburiy"
done
if [ "$environment" = campus ]; then
  awk -v s="$min_span" 'BEGIN { exit !(s + 0 >= 6) }' || fail "--min-span-hours 6 dan kam faqat lab da ruxsat etiladi"
fi
span=$(py window "$from" "$to" "$date" "$min_span") || exit 2
[ -f "$clock" ] || fail "--clock fayli yo'q: $clock"
py clock "$clock" || exit 2
room_csv=$(py rooms "$rooms_file") || exit 2
room_count=$(printf '%s\n' "$room_csv" | tr ',' '\n' | wc -l | tr -d ' ')

# fayl solishtiruvi: tekshiruv yurmagan bo'lsa to'xtatish qoidasi to'liq emas
skipped=()
if [ "$skip_file_check" -eq 1 ]; then
  [ "$environment" = lab ] || fail "FILE CHECK NOT RUN: --skip-file-check faqat --environment lab bilan"
  [ -z "$files_lost" ] && [ -z "$file_ref" ] || fail "--files-lost/--file-check-ref va --skip-file-check birga berilmaydi"
  file_check='{"run": false, "skipped": "lab"}'
  skipped+=("fayl solishtiruvi (--skip-file-check)")
else
  [ -n "$files_lost" ] || fail "FILE CHECK NOT RUN: --files-lost <N> majburiy (file-check natijasi, runbook §4.4)"
  case "$files_lost" in *[!0-9]*|"") fail "--files-lost butun son bo'lishi kerak: $files_lost" ;; esac
  files_lost=$((10#$files_lost))
  if [ -n "$file_ref" ]; then
    ref_hash=$(py sha256 "$file_ref" "$to") || exit 2
    file_check=$(py fcjson "$files_lost" "$file_ref" "$ref_hash")
  else
    [ "$environment" = lab ] || fail "FILE CHECK NOT RUN: campus da --files-lost bilan --file-check-ref <saqlangan file-check chiqishi> majburiy (operator keltirgan audit izi)"
    file_check=$(py fcjson "$files_lost" "" "")
  fi
fi

# xonalar soni
case "$expect_rooms" in ""|*[!0-9]*) [ -z "$expect_rooms" ] || fail "--expect-rooms butun son bo'lishi kerak" ;; esac
[ "$wave" != G05 ] || [ -n "$expect_rooms" ] || fail "G05: --expect-rooms majburiy (100 xona)"
[ -z "$expect_rooms" ] || [ "$((10#$expect_rooms))" -eq "$room_count" ] \
  || fail "--expect-rooms $expect_rooms, rooms-file da $room_count xona: ro'yxat to'liq emas yoki adashgan"
[ "$environment" != campus ] || [ "$wave" != G05 ] || [ "$room_count" -eq 100 ] \
  || fail "campus G05 100 xonani talab qiladi, rooms-file da $room_count xona"
full=0
[ "$environment" = campus ] && [ "$wave" = G05 ] && [ "$room_count" -eq 100 ] && full=1
case "$wave" in G04|G05) ;; *) [ -z "$server" ] && [ "${#host_csvs[@]}" -eq 0 ] || fail "--server va --host-csv faqat G04/G05 da" ;; esac

# muhitga xos tekshiruvlar
if [ "$environment" = campus ]; then
  py campus-check "$conditions" "$clock" || exit 2
fi
[ "${PGSSLMODE:-}" = verify-full ] || fail "PGSSLMODE=verify-full (va PGSSLROOTCERT) tashqaridan berilishi shart (campus ham, lab ham)"
for var in PGDATABASE PGSERVICE PGOPTIONS; do
  if printf '%s' "${!var:-}" | grep -Eq 'sslmode=(disable|allow|prefer|require|verify-ca)'; then
    fail "$var da sslmode=verify-full dan boshqa qiymat bor: TLS tekshiruvi o'chirilmaydi"
  fi
done
conditions=$(py conditions "$conditions" "$wave" "$room_count" "$from" "$to" "$span" "$file_check" "$stop_auth") || exit 2

# --- yo'llar ---
py outdir "$root" "$dir" || exit 2
[ -d "$dir" ] || fail "--dir katalogi yo'q: $dir"
# campus: vakolatli to'xtatish katalogi o'lchovdan OLDIN yaratiladi (0700) va yozish sinaladi; yo'li har yurishda chiqadi.
if [ "$environment" = campus ]; then
  py stopdir "$stop_dir" "${NETSCHOOL_STOP_DIR:+1}" "${TMPDIR:-}" || exit 2
  mkdir -p "$stop_dir" 2>/dev/null || fail "to'xtatish katalogini yaratib bo'lmadi: $stop_dir"
  probe="$stop_dir/.probe-$$"
  { : >"$probe"; } 2>/dev/null && rm -f "$probe" || fail "to'xtatish katalogiga yozib bo'lmaydi: $stop_dir (to'xtatish yozuvi yozilmasa to'lqin yurmaydi)"
fi
# kill -9 dan qolgan `.stage-<pid>-*` (pid tirik bo'lmasa) olib tashlanadi. kill -0 boshqa hisobning tirik jarayoni uchun
# ham EPERM beradi: u TIRIK hisoblanadi (aks holda boshqa operatorning staging fayli o'chib ketadi).
pid_alive() {
  local err
  err=$(kill -0 "$1" 2>&1) && return 0
  case "$err" in *[Nn]ot\ permitted*|*EPERM*|*[Pp]ermission*) return 0 ;; esac
  [ ! -d "/proc/$1" ] || return 0
  ps -p "$1" >/dev/null 2>&1
}
for stale in "$out"/.stage-*; do
  [ -e "$stale" ] || continue
  stale_pid=${stale##*/.stage-}
  stale_pid=${stale_pid%%-*}
  case "$stale_pid" in ""|*[!0-9]*) continue ;; esac
  if ! pid_alive "$stale_pid"; then rm -f "$stale"; echo "wave-day: eski qoldiq olib tashlandi: ${stale##*/}" >&2; fi
done

[ -n "$heartbeats" ] || heartbeats="$dir/$wave-heartbeat-$date.csv"
[ -n "$sends" ] || sends="$dir/$wave-fanout-$date.csv"
[ -f "$heartbeats" ] || fail "heartbeat jurnali yo'q: $heartbeats (reconnect_watch.py record --all, runbook §4.2). Jurnalsiz hisobot yurmaydi"
[ -f "$sends" ] || fail "fanout CSV yo'q: $sends (classroom_probe fanout)"

# majburiy qadamlar: campus da o'tkazib yuborilsa kod 2, lab da ro'yxatga yoziladi
need_ids=""
case "$wave" in G01) need_ids="K05" ;; G05) need_ids="K05 K06" ;; esac
have_ids=""
for file in ${watches[@]+"${watches[@]}"}; do
  [ -f "$file" ] || fail "--watch fayli yo'q: $file"
  have_ids="$have_ids $(py watch "$file" "$environment" "$full" "$wave" "$date")" || exit 2
done
for id in $need_ids; do
  case " $have_ids " in *" $id "*) ;; *)
    [ "$environment" = lab ] || fail "$wave: majburiy $id qadami yo'q (--watch <reconnect_watch.py watch natijasi>)"
    skipped+=("$id (--watch)") ;;
  esac
done
case "$wave" in G04|G05)
  if [ -z "$server" ]; then
    [ "$environment" = lab ] || fail "$wave: majburiy K08/K09 xost namunalari yo'q (--server <nom>, sample_host.py summarize)"
    skipped+=("K08/K09 (--server)")
  else
    if [ "${#host_csvs[@]}" -eq 0 ]; then
      host_csvs=("$dir/$wave-host.csv")
      [ ! -f "$dir/$wave-pg.csv" ] || host_csvs+=("$dir/$wave-pg.csv")
    fi
    for csv in "${host_csvs[@]}"; do [ -f "$csv" ] || fail "xost namunalari yo'q: $csv (sample_host.py record, runbook §4.2)"; done
  fi ;;
esac

# --- vositalar va ularning --help shartnomasi ---
command -v psql >/dev/null || fail "psql topilmadi"
command -v python3 >/dev/null || fail "python3 topilmadi"
for file in "$here/campus_report.py" "$here/campus-report.sql" "$here/legacy-report.sql" "$here/evidence.py" \
  "$root/docs/poc/templates/g-wave-day.md"; do
  [ -f "$file" ] || fail "kerakli fayl yo'q: ${file#"$root"/}"
done
contract() { # contract <nom> <help matni> <bayroqlar...>: so'z bo'yicha moslik (--out, --out-dir emas)
  local name=$1 text=$2 flag
  shift 2
  for flag in "$@"; do
    # Quvur emas: `grep -q` erta chiqsa pipefail bilan mos bayroq ham "yo'q" bo'lib qolardi (yuklama ostida).
    grep -Eq "(^|[^[:alnum:]-])$flag([^[:alnum:]-]|\$)" <<<"$text" \
      || fail "$name --help da $flag yo'q: yig'uvchi bu skript va runbook bilan mos emas"
  done
}
help_text=$(python3 -I "$here/campus_report.py" --help 2>/dev/null) || fail "campus_report.py --help ishlamadi"
contract campus_report.py "$help_text" --wave --rooms-file --files-lost --heartbeats --sends --scope --clock --environment \
  --protocol --conditions --out --rooms-out --date --hub --student --teacher
if [ -n "$server" ]; then
  [ -f "$here/sample_host.py" ] || fail "kerakli fayl yo'q: scripts/migration/sample_host.py"
  help_text=$(python3 -I "$here/sample_host.py" summarize --help 2>/dev/null) || fail "sample_host.py summarize --help ishlamadi"
  contract sample_host.py "$help_text" --server --central --stage --from --to --environment --protocol --conditions --clock --out --date \
    --hub --student --teacher
fi

# --- yo'llar: yarim natija qolmasin, shuning uchun hammasi oldindan tekshiriladi va avval .stage-* ga yoziladi ---
campus_json="$out/$prefix-campus.json"
rooms_csv="$out/$prefix-campus-rooms.csv"
host_json="$out/$prefix-host.json"
legacy_csv="$out/$prefix-legacy.csv"
skeleton="$out/$prefix-manual.md"
report_csv="$dir/$wave-report-$date.csv"
s_json="$out/.stage-$$-campus.json" s_rooms="$out/.stage-$$-rooms.csv" s_host="$out/.stage-$$-host.json" s_legacy="$out/.stage-$$-legacy.csv"
targets=("$campus_json" "$rooms_csv" "$legacy_csv" "$report_csv")
[ -z "$server" ] || targets+=("$host_json")
n=0
for file in ${watches[@]+"${watches[@]}"}; do n=$((n + 1)); targets+=("$out/$prefix-reconnect-$n.json"); done
for path in "${targets[@]}"; do
  [ ! -e "$path" ] || fail "$path mavjud: ustidan yozilmaydi (oldingi yurish qoldig'ini qo'lda olib tashlang)"
done

protocol="results/$prefix-manual.md"
case "$wave" in G05) scope=campus ;; *) scope=room ;; esac
log=$(mktemp "${TMPDIR:-/tmp}/wave-day.XXXXXX")
psql_err=$(mktemp "${TMPDIR:-/tmp}/wave-day-psql.XXXXXX")
made_report=0
cleanup() {
  local status=$?
  rm -f "$log" "$psql_err" "$s_json" "$s_rooms" "$s_host" "$s_legacy"
  if [ "$status" -eq 2 ] && [ "$made_report" -eq 1 ]; then rm -f "$report_csv"; fi
}
trap cleanup EXIT
say() { echo "$*" >>"$log"; }

# psql: faqat o'qish; stderr dan faqat xato sarlavhalari (DETAIL va qator mazmuni emas) ko'rsatiladi.
pg() {
  local errs=$psql_err status
  : >"$errs"
  set +e
  PGOPTIONS="${PGOPTIONS:-} -c default_transaction_read_only=on" psql -X -q --csv -v ON_ERROR_STOP=1 "$@" 2>"$errs"
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    grep -E '^(psql: error|psql: xato|ERROR:|FATAL:)' "$errs" | head -3 | cut -c1-200 >&2 || true
  fi
  : >"$errs"
  return "$status"
}

# 1. xom hisobot (nishon bo'yicha CSV; qurilma ID bor, kadr yo'q) va campus_report.py
made_report=1
pg -v "from=$from" -v "to=$to" -v "rooms=$room_csv" -f "$here/campus-report.sql" >"$report_csv" \
  || fail "campus-report.sql bajarilmadi (psql; ulanish PG* o'zgaruvchilari)"
grep -q '^target,' "$report_csv" || fail "campus-report.sql natijasida nishon qatori yo'q (bo'sh yoki sarlavha-gina): oyna, xonalar va ulanishni tekshiring"
say "oyna: $from .. $to ($span soat)"
say "xom hisobot: $report_csv"
[ "$skip_file_check" -eq 0 ] || say "DIQQAT: FILE CHECK O'TKAZIB YUBORILDI (--skip-file-check, faqat lab)"

stop_now() { # stop_now <sabablar>: avval banner, keyin yozuvlar (ular yozilmasa ham kod 3)
  local reasons=$1 reason
  local list=()
  while IFS= read -r reason; do [ -z "$reason" ] || list+=("$reason"); done <<EOF
$reasons
EOF
  echo "$BANNER"
  echo "to'lqin $wave, $date, muhit $environment"
  printf '%s\n' "${list[@]}"
  if [ -f "$s_json" ]; then mv "$s_json" "$campus_json" || echo "EVIDENCE NOT SAVED: $campus_json" >&2; fi
  if [ -f "$s_rooms" ]; then mv "$s_rooms" "$rooms_csv" || echo "EVIDENCE NOT SAVED: $rooms_csv" >&2; fi
  py stopfile "$stop_auth" "$wave" "$date" "$environment" "${list[@]}" || echo "STOP RECORD NOT WRITTEN: $stop_auth" >&2
  py stopfile "$stop_json" "$wave" "$date" "$environment" "${list[@]}" || echo "STOP RECORD NOT WRITTEN: $stop_json" >&2
  skeleton_made || echo "SKELETON NOT WRITTEN: $skeleton" >&2
  echo "To'xtatish yozuvi: $stop_auth (faqat qaror egasi o'chiradi)"
  cat "$log"
  echo "Keyingi qadam: runbook §6. Boshqa hech narsa qilinmaydi: qolgan yig'uvchilar yurmadi."
  exit 3
}
skeleton_made() {
  if [ -e "$skeleton" ]; then say "bayonnoma mavjud, tegilmadi: $skeleton"
  else cp "$root/docs/poc/templates/g-wave-day.md" "$skeleton"; say "bayonnoma skeleti: $skeleton (Reliz va Imzo qatorlarini odam to'ldiradi)"; fi
}

set +e
python3 -I "$here/campus_report.py" "$report_csv" --wave "$wave" --rooms-file "$rooms_file" --heartbeats "$heartbeats" \
  --sends "$sends" --scope "$scope" --clock "$clock" --environment "$environment" --protocol "$protocol" \
  --conditions "$conditions" --out "$s_json" --rooms-out "$s_rooms" --date "$date" --hub "$hub" --student "$student" \
  --teacher "$teacher" ${files_lost:+--files-lost "$files_lost"} >>"$log" 2>&1
rc=$?
set -e

reasons="" judged=0
if [ -f "$s_json" ]; then
  set +e; reasons=$(py evidence "$s_json" "$environment" "$full" "$file_check" 2>&1); judged=$?; set -e
  case "$judged" in 0|2|3) ;; *) judged=2 ;; esac
fi
if [ "${files_lost:-0}" -gt 0 ]; then
  reasons="${reasons:+$reasons
}yo'qolgan fayllar = $files_lost (> 0)"
  judged=3
fi
# Kod 3 kod 2 dan ustun: bolalar jarayoni yiqilgan bo'lsa ham dalildagi to'xtatish sababi yutilmaydi.
if [ "$rc" -eq 3 ] || [ "$judged" -eq 3 ]; then
  [ "$judged" -eq 3 ] || reasons="campus_report.py kod 3 (to'xtatish qoidasi)"
  stop_now "$reasons"
fi
if [ "$rc" -ne 0 ]; then cat "$log" >&2; fail "campus_report.py kod $rc bilan tugadi: to'lqin dalili yo'q (kod 2 xato, to'xtatish emas)"; fi
[ -f "$s_json" ] || { cat "$log" >&2; fail "campus_report.py kod 0 berdi, lekin dalil yozilmadi"; }
if [ "$judged" -ne 0 ]; then printf '%s\n' "$reasons" >&2; fail "dalil yaroqsiz (kod 2): to'lqin dalili sifatida qabul qilinmaydi"; fi
[ -f "$s_rooms" ] || fail "campus_report.py xonalar CSV sini yozmadi"
py roomscsv "$rooms_file" "$s_rooms" || exit 2

# 2. xost va baza (G04, G05)
if [ -n "$server" ]; then
  set +e
  # To'liq kampus (campus G05, 100 xona) bo'lmasa K08/K09 `partial` qolishi uchun --stage: bosqich indeks qatorini yopmaydi.
  stage_args=()
  [ "$full" -eq 1 ] || stage_args=(--stage "$wave")
  python3 -I "$here/sample_host.py" summarize "${host_csvs[@]}" --server "$server" --central ${stage_args[@]+"${stage_args[@]}"} --environment "$environment" \
    --from "$from" --to "$to" --protocol "$protocol" --conditions "$conditions" --clock "$clock" --out "$s_host" --date "$date" \
    --hub "$hub" --student "$student" --teacher "$teacher" >>"$log" 2>&1
  rc=$?
  set -e
  [ "$rc" -eq 0 ] || { cat "$log" >&2; fail "sample_host.py summarize kod $rc bilan tugadi"; }
  [ -f "$s_host" ] || fail "sample_host.py summarize dalil yozmadi"
  py scale "$s_host" "$environment" "$full" || exit 2
fi

# 3. eski Electron izlari: to'lqin xonasida iz yoki hisobotsiz qurilma bo'lsa kod 2 (xom CSV; sonlarni odam ko'chiradi)
pg -f "$here/legacy-report.sql" >"$s_legacy" || fail "legacy-report.sql bajarilmadi (psql)"
py legacy "$rooms_file" "$s_legacy" || exit 2

# --- hammasi o'tdi: natijalar joyiga ko'chiriladi ---
mv "$s_json" "$campus_json"
mv "$s_rooms" "$rooms_csv"
[ ! -f "$s_host" ] || mv "$s_host" "$host_json"
mv "$s_legacy" "$legacy_csv"
n=0
for file in ${watches[@]+"${watches[@]}"}; do n=$((n + 1)); cp "$file" "$out/$prefix-reconnect-$n.json"; say "uzilish natijasi: $out/$prefix-reconnect-$n.json"; done
say "legacy hisobot: $legacy_csv"
skeleton_made

if [ "${#skipped[@]}" -gt 0 ]; then
  echo "wave-day: $wave $date muhit $environment: kod 0, LEKIN TO'LIQ EMAS. O'tkazib yuborilgan qadamlar:"
  printf '  - %s\n' "${skipped[@]}"
  [ "$skip_file_check" -eq 0 ] || echo "DIQQAT: FILE CHECK O'TKAZIB YUBORILDI: yo'qolgan fayl tekshirilmadi (faqat lab mashqi)."
else
  echo "wave-day: $wave $date muhit $environment: kod 0, to'xtatish qoidasi tekshirildi (fayllar yo'qolgan: $files_lost)"
fi
echo "oyna: $from .. $to ($span soat), $room_count xona"
echo "to'xtatish yozuvi (vakolatli): $stop_auth"
cat "$log"
for json in "$campus_json" "$host_json" "$out/$prefix-reconnect-"*.json; do
  [ ! -f "$json" ] || { echo "$json"; py summary "$json"; }
done
echo "Eslatma: K qadamlari to'lqin miqyosida, indeks qatori emas (runbook §3). G0n qadami va bayonnoma qo'lda (§5)."
[ "$environment" != lab ] || echo "lab mashqi: natija $out da, docs/poc/results/ ga yozilmadi, dalil bo'lmaydi."
