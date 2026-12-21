#!/usr/bin/env bash
# G01-G05: to'lqin kuni oxirida hisobot va to'xtatish qoidasi (runbook: docs/poc/migration-g-rollout.md §4.4, §6).
#
#   wave-day.sh <G01..G05> <sana YYYY-MM-DD> <rooms-file> --environment lab|campus --dir <katalog> \
#       --from <ISO vaqt, mintaqa bilan> --to <ISO vaqt> --clock <chrony.json> --hub V --student V --teacher V \
#       [--conditions <JSON>] [--heartbeats <csv>] [--sends <csv>] [--watch <reconnect_watch json>] \
#       [--server <nom> [--host-csv <csv> ...]] [-- <campus_report.py ga qo'shimcha argumentlar>]
#
# Kirishlar (aniq, standart qiymatsiz; yo'q bo'lsa kod 2 va hech narsa yozilmaydi):
#   --environment  MAJBURIY, standarti YO'Q va muhit o'zgaruvchisidan olinmaydi. `campus`: natija docs/poc/results/ ga.
#                  `lab`: mashq; natija va bayonnoma skeleti faqat repodan tashqari lab katalogiga
#                  ($NETSCHOOL_LAB_EVIDENCE yoki ~/.netschool/migration-lab/evidence), docs/poc/results/ ga hech qachon.
#   <rooms-file>   har qatorda bitta xona UUID (# izoh mumkin), kumulyativ ro'yxat. Bo'sh ro'yxat rad etiladi.
#   --dir          jurnallar katalogi (repodan tashqarida, runbook §4.2). Undan olinadi:
#                    <G0n>-heartbeat-<sana>.csv   (reconnect_watch.py record; bo'lmasa skript to'xtaydi)
#                    <G0n>-fanout-<sana>.csv      (classroom_probe fanout)
#                    <G0n>-host.csv, <G0n>-pg.csv (G04/G05: sample_host.py record; <G0n>-host.csv majburiy, -pg.csv bo'lsa)
#                  va xom hisobot CSV <G0n>-report-<sana>.csv yoziladi.
#   --from/--to    hisobot oynasi (kun boshi va oxiri). Jurnal shu oynani qoplashi kerak (campus_report.py tekshiradi).
#   --clock        {"maxOffsetMs": ..., "hosts": [...]} (chrony, barcha hostlar bo'yicha).
#   --conditions   JSON obyekt (devices yoki hosts, server). Unga `wave` va `roomCount` qo'shiladi (miqyos dalilda qoladi).
#   --watch        reconnect_watch.py watch natijasi (uzilish o'tkazilgan bo'lsa): faqat tekshiriladi va nusxalanadi,
#                  muhiti --environment bilan bir xil bo'lishi shart.
#   --server       G04/G05: sample_host.py summarize --server <nom> --central (K08, K09). LiveKit tugunlari alohida yuritiladi.
#
# Ketma-ketlik: campus-report.sql (psql, faqat o'qish) -> campus_report.py -> [--watch] -> [sample_host.py summarize] ->
# legacy-report.sql. Natijalar <katalog>/<sana>-<g0n>-{campus,reconnect,host}.json, -campus-rooms.csv, -legacy.csv,
# bayonnoma skeleti <sana>-<g0n>-manual.md (g-wave-day.md nusxasi; mavjud fayl ustidan yozilmaydi).
# Skript hech qachon `G0n` darvoza qadamini yozmaydi va «Reliz» hamda «Imzo» qatorlarini to'ldirmaydi: bu odamning ishi (§5).
#
# To'xtatish qoidasi (spec G): K10, K11 yoki K12 > 0, observed != expected, `stop: true` yoki yo'qolgan fayl
# (campus_report.py kod 3). Birinchi qatorda «TARQATISH TO'XTATILSIN», kod 3, boshqa yig'uvchilar yurmaydi.
# Chiqish kodi: 0 toza, 2 kirish yoki vosita xatosi (jurnal yo'q, yig'uvchi yiqildi, K qadami yo'q), 3 to'xtatish (2 dan ustun).
# psql faqat o'qish (default_transaction_read_only=on), stderr uzatilmaydi, PGSSLMODE o'zgartirilmaydi:
# campus da PGSSLMODE=verify-full tashqaridan berilgan bo'lishi shart. Parol chiqarilmaydi.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
BANNER="TARQATISH TO'XTATILSIN"

fail() { echo "wave-day: $1" >&2; exit 2; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

wave="" date="" rooms_file="" environment="" dir="" from="" to="" clock="" hub="" student="" teacher=""
conditions="{}" heartbeats="" sends="" watch="" server=""
host_csvs=() extra=() pos=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --) shift; extra=("$@"); break ;;
    --environment|--dir|--from|--to|--clock|--hub|--student|--teacher|--conditions|--heartbeats|--sends|--watch|--server|--host-csv)
      [ "$#" -ge 2 ] || fail "$1 uchun qiymat kerak"
      case "$1" in
        --environment) environment=$2 ;; --dir) dir=$2 ;; --from) from=$2 ;; --to) to=$2 ;; --clock) clock=$2 ;;
        --hub) hub=$2 ;; --student) student=$2 ;; --teacher) teacher=$2 ;; --conditions) conditions=$2 ;;
        --heartbeats) heartbeats=$2 ;; --sends) sends=$2 ;; --watch) watch=$2 ;; --server) server=$2 ;;
        --host-csv) host_csvs+=("$2") ;;
      esac
      shift 2 ;;
    -*) fail "noma'lum argument $1 (--help)" ;;
    *) pos+=("$1"); shift ;;
  esac
done
[ "${#pos[@]}" -eq 3 ] || fail "ishlatilishi: wave-day.sh <G0n> <sana> <rooms-file> --environment lab|campus ... (--help)"
wave=${pos[0]} date=${pos[1]} rooms_file=${pos[2]}

PYCODE=$(cat <<'PY'
import json, os, re, sys
from datetime import datetime, date as Date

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


cmd, args = sys.argv[1], sys.argv[2:]
if cmd == "date":
    try:
        ok = re.fullmatch(r"\d{4}-\d{2}-\d{2}", args[0]) and Date.fromisoformat(args[0])
    except ValueError:
        ok = False
    if not ok:
        bail(f"sana YYYY-MM-DD va kalendar sanasi bo'lishi kerak: {args[0]!r}")
elif cmd == "window":
    if not stamp(args[0]) < stamp(args[1]):
        bail("--from --to dan oldin bo'lishi kerak")
elif cmd == "rooms":
    try:
        lines = [l.strip() for l in open(args[0], encoding="utf-8").read().splitlines()]
    except OSError:
        bail(f"{args[0]} o'qilmadi")
    rooms = [l for l in lines if l and not l.startswith("#")]
    bad = [r for r in rooms if not UUID.match(r)]
    if bad or not rooms:
        bail("rooms-file: har qatorda bitta xona UUID kerak, ro'yxat bo'sh bo'lmasligi shart")
    if len(set(rooms)) != len(rooms):
        bail("rooms-file: takroriy xona")
    print(",".join(rooms))
elif cmd == "clock":
    clock = load(args[0])
    hosts = clock.get("hosts") if isinstance(clock, dict) else None
    if not (isinstance(clock, dict) and num(clock.get("maxOffsetMs")) and clock["maxOffsetMs"] >= 0
            and isinstance(hosts, list) and hosts and all(isinstance(h, str) and h.strip() for h in hosts)):
        bail("--clock: maxOffsetMs >= 0 va bo'sh bo'lmagan hosts ro'yxati kerak")
elif cmd == "conditions":
    try:
        value = json.loads(args[0])
    except ValueError:
        value = None
    if not isinstance(value, dict):
        bail("--conditions JSON obyekt bo'lishi kerak")
    print(json.dumps({**value, "wave": args[1], "roomCount": int(args[2])}, ensure_ascii=False))
elif cmd == "outdir":
    root, out = (os.path.realpath(a) for a in args[:2])  # symlink ham ochiladi
    results = os.path.join(root, "docs", "poc", "results")
    if out == results or out.startswith(results + os.sep):
        bail("lab mashqi docs/poc/results/ ga yozilmaydi")
elif cmd == "watch":
    doc = load(args[0])
    if not (isinstance(doc, dict) and doc.get("schema") == "netschool-evidence/1" and isinstance(doc.get("steps"), list)):
        bail("--watch: netschool-evidence/1 dalili emas")
    if doc.get("environment") != args[1]:
        bail(f"--watch muhiti {doc.get('environment')!r}, --environment {args[1]!r}: lab va campus aralashtirilmaydi")
    if not any(isinstance(s, dict) and s.get("id") in ("K05", "K06") for s in doc["steps"]):
        bail("--watch: K05 yoki K06 qadami yo'q")
elif cmd == "stop":
    doc = load(args[0])
    steps = {s.get("id"): s for s in doc.get("steps", []) if isinstance(s, dict)} if isinstance(doc, dict) else {}
    reasons = []
    for key in KEYS:
        step = steps.get(key)
        if not (step and num(step.get("value")) and num(step.get("expected")) and num(step.get("observed"))):
            bail(f"{key}: qadam yo'q yoki value/expected/observed son emas (bo'shliq «0 yo'qotish» emas)")
        if step["value"] > 0:
            reasons.append(f"{key} = {step['value']:g} (> 0)")
        if step["observed"] != step["expected"]:
            reasons.append(f"{key}: observed {step['observed']:g} != expected {step['expected']:g}")
    if doc.get("stop") is True:
        reasons.append("campus_report.py: stop = true (masalan yo'qolgan fayl)")
    for reason in reasons:
        print(reason)
    sys.exit(3 if reasons else 0)
elif cmd == "summary":
    doc = load(args[0])
    for step in doc.get("steps", []) if isinstance(doc, dict) else []:
        if isinstance(step, dict):
            parts = [f"{k}={step[k]}" for k in ("value", "limit", "expected", "observed") if num(step.get(k))]
            print(f"  {step.get('id')}: {' '.join(parts)} [{step.get('status')}]")
PY
)
py() { python3 -I -c "$PYCODE" "$@"; }

# --- argumentlar ---
case "$wave" in G0[1-5]) ;; *) fail "to'lqin G01..G05 bo'lishi kerak: $wave" ;; esac
py date "$date" || exit 2
[ -n "$environment" ] || fail "--environment majburiy (lab yoki campus), standart qiymati yo'q"
case "$environment" in lab|campus) ;; *) fail "--environment faqat lab yoki campus: $environment" ;; esac
for need in dir from to clock hub student teacher; do
  [ -n "${!need}" ] || fail "--$need majburiy"
done
py window "$from" "$to" || exit 2
[ -f "$clock" ] || fail "--clock fayli yo'q: $clock"
py clock "$clock" || exit 2
room_csv=$(py rooms "$rooms_file") || exit 2
room_count=$(printf '%s\n' "$room_csv" | tr ',' '\n' | wc -l | tr -d ' ')
conditions=$(py conditions "$conditions" "$wave" "$room_count") || exit 2
[ -d "$dir" ] || fail "--dir katalogi yo'q: $dir"

lower=$(printf '%s' "$wave" | tr 'A-Z' 'a-z')
prefix="$date-$lower"
[ -n "$heartbeats" ] || heartbeats="$dir/$wave-heartbeat-$date.csv"
[ -n "$sends" ] || sends="$dir/$wave-fanout-$date.csv"
[ -f "$heartbeats" ] || fail "heartbeat jurnali yo'q: $heartbeats (reconnect_watch.py record --all, runbook §4.2). Jurnalsiz hisobot yurmaydi"
[ -f "$sends" ] || fail "fanout CSV yo'q: $sends (classroom_probe fanout)"
case "$wave" in G04|G05)
  [ -n "$server" ] || fail "$wave: --server majburiy (K08, K09: sample_host.py summarize --server <nom> --central)"
  if [ "${#host_csvs[@]}" -eq 0 ]; then
    host_csvs=("$dir/$wave-host.csv")
    [ ! -f "$dir/$wave-pg.csv" ] || host_csvs+=("$dir/$wave-pg.csv")
  fi
  for csv in "${host_csvs[@]}"; do [ -f "$csv" ] || fail "xost namunalari yo'q: $csv (sample_host.py record, runbook §4.2)"; done ;;
esac

# --- chiqish katalogi: lab hech qachon docs/poc/results/ emas ---
if [ "$environment" = lab ]; then
  out=${NETSCHOOL_LAB_EVIDENCE:-$HOME/.netschool/migration-lab/evidence}
  py outdir "$root" "$out" || exit 2  # katalog yaratilishidan oldin
  mkdir -p "$out" 2>/dev/null || true
else
  out="$root/docs/poc/results"
  [ "${PGSSLMODE:-}" = verify-full ] || fail "campus: PGSSLMODE=verify-full (va PGSSLROOTCERT) tashqaridan berilishi shart"
fi
[ -d "$out" ] || fail "chiqish katalogi yo'q: $out"
out=$(cd "$out" && pwd -P)

# --- vositalar va ularning --help shartnomasi ---
command -v psql >/dev/null || fail "psql topilmadi"
command -v python3 >/dev/null || fail "python3 topilmadi"
for file in "$here/campus_report.py" "$here/campus-report.sql" "$here/legacy-report.sql" "$root/docs/poc/templates/g-wave-day.md"; do
  [ -f "$file" ] || fail "kerakli fayl yo'q: ${file#"$root"/}"
done
contract() { # contract <nom> <help matni> <bayroqlar...>: yig'uvchi runbook buyruqlariga mos kelmasa, hech narsa yurmaydi.
  local name=$1 text=$2 flag
  shift 2
  for flag in "$@"; do
    case "$text" in *"$flag"*) ;; *) fail "$name --help da $flag yo'q: yig'uvchi bu skript va runbook bilan mos emas" ;; esac
  done
}
help_text=$(python3 -I "$here/campus_report.py" --help 2>/dev/null) || fail "campus_report.py --help ishlamadi"
contract campus_report.py "$help_text" --wave --rooms-file --heartbeats --sends --scope --clock --environment --protocol \
  --conditions --out --date --hub --student --teacher
if [ -n "$server" ]; then
  [ -f "$here/sample_host.py" ] || fail "kerakli fayl yo'q: scripts/migration/sample_host.py"
  help_text=$(python3 -I "$here/sample_host.py" summarize --help 2>/dev/null) || fail "sample_host.py summarize --help ishlamadi"
  contract sample_host.py "$help_text" --server --central --environment --protocol --conditions --clock --out --date \
    --hub --student --teacher
fi

# --- yo'llar: yarim natija qolmasin, shuning uchun hammasi oldindan tekshiriladi ---
campus_json="$out/$prefix-campus.json"
host_json="$out/$prefix-host.json"
watch_json="$out/$prefix-reconnect.json"
legacy_csv="$out/$prefix-legacy.csv"
skeleton="$out/$prefix-manual.md"
report_csv="$dir/$wave-report-$date.csv"
targets=("$campus_json" "$out/$prefix-campus-rooms.csv" "$legacy_csv" "$report_csv")
[ -z "$server" ] || targets+=("$host_json")
if [ -n "$watch" ]; then
  [ -f "$watch" ] || fail "--watch fayli yo'q: $watch"
  py watch "$watch" "$environment" || exit 2
  targets+=("$watch_json")
fi
for path in "${targets[@]}"; do
  [ ! -e "$path" ] || fail "$path mavjud: ustidan yozilmaydi (oldingi yurish qoldig'ini qo'lda olib tashlang)"
done

protocol="results/$prefix-manual.md"
case "$wave" in G05) scope=campus ;; *) scope=room ;; esac
log=$(mktemp "${TMPDIR:-/tmp}/wave-day.XXXXXX")
trap 'rm -f "$log"' EXIT
say() { echo "$*" >>"$log"; }

pg() { PGOPTIONS="${PGOPTIONS:-} -c default_transaction_read_only=on" psql -X -q --csv -v ON_ERROR_STOP=1 "$@" 2>/dev/null; }

# 1. xom hisobot (nishon bo'yicha CSV; qurilma ID bor, kadr yo'q) va campus_report.py
pg -v "from=$from" -v "to=$to" -v "rooms=$room_csv" -f "$here/campus-report.sql" >"$report_csv" \
  || { rm -f "$report_csv"; fail "campus-report.sql bajarilmadi (psql; ulanish PG* o'zgaruvchilari, stderr uzatilmaydi)"; }
say "xom hisobot: $report_csv"

skeleton_made() {
  if [ -e "$skeleton" ]; then say "bayonnoma mavjud, tegilmadi: $skeleton"
  else cp "$root/docs/poc/templates/g-wave-day.md" "$skeleton"; say "bayonnoma skeleti: $skeleton (Reliz va Imzo qatorlarini odam to'ldiradi)"; fi
}

set +e
python3 -I "$here/campus_report.py" "$report_csv" --wave "$wave" --rooms-file "$rooms_file" --heartbeats "$heartbeats" \
  --sends "$sends" --scope "$scope" --clock "$clock" --environment "$environment" --protocol "$protocol" \
  --conditions "$conditions" --out "$campus_json" --date "$date" --hub "$hub" --student "$student" --teacher "$teacher" \
  ${extra[@]+"${extra[@]}"} >>"$log" 2>&1
rc=$?
set -e
stop_reasons=""
case "$rc" in
  0|3)
    if [ -f "$campus_json" ]; then
      set +e; stop_reasons=$(py stop "$campus_json" 2>&1); judged=$?; set -e
      # Kod 3 kod 2 dan ustun: dalil buzuq bo'lsa ham to'xtatish bekor bo'lmaydi.
      if [ "$judged" -eq 2 ]; then
        [ "$rc" -eq 3 ] || { cat "$log" >&2; fail "$stop_reasons"; }
        stop_reasons=""
      fi
    elif [ "$rc" -eq 0 ]; then
      cat "$log" >&2; fail "campus_report.py kod 0 berdi, lekin $campus_json yozilmadi"
    fi
    if [ "$rc" -eq 3 ] || [ -n "$stop_reasons" ]; then
      [ -n "$stop_reasons" ] || stop_reasons="campus_report.py kod 3 (to'xtatish qoidasi)"
      skeleton_made
      echo "$BANNER"
      echo "to'lqin $wave, $date, muhit $environment"
      echo "$stop_reasons"
      cat "$log"
      echo "Keyingi qadam: runbook §6. Boshqa hech narsa qilinmaydi: yig'uvchilar yurmadi."
      exit 3
    fi ;;
  *) cat "$log" >&2; fail "campus_report.py kod $rc bilan tugadi (kod 2 xato, to'xtatish emas, lekin to'lqin dalili yo'q)" ;;
esac

# 2. uzilish natijasi (faqat tekshiriladi va nusxalanadi)
if [ -n "$watch" ]; then cp "$watch" "$watch_json"; say "uzilish natijasi: $watch_json"; fi

# 3. xost va baza (G04, G05)
if [ -n "$server" ]; then
  set +e
  python3 -I "$here/sample_host.py" summarize "${host_csvs[@]}" --server "$server" --central --environment "$environment" \
    --protocol "$protocol" --conditions "$conditions" --clock "$clock" --out "$host_json" --date "$date" \
    --hub "$hub" --student "$student" --teacher "$teacher" >>"$log" 2>&1
  rc=$?
  set -e
  [ "$rc" -eq 0 ] || { cat "$log" >&2; fail "sample_host.py summarize kod $rc bilan tugadi"; }
fi

# 4. eski Electron izlari (M13 uchun xom CSV; sonlarni odam bayonnomaga ko'chiradi)
pg -f "$here/legacy-report.sql" >"$legacy_csv" || { rm -f "$legacy_csv"; fail "legacy-report.sql bajarilmadi (psql)"; }
say "legacy hisobot: $legacy_csv"

skeleton_made
echo "wave-day: $wave $date muhit $environment: kod 0, to'xtatish yo'q"
cat "$log"
for json in "$campus_json" "$watch_json" "$host_json"; do
  [ ! -f "$json" ] || { echo "$json"; py summary "$json"; }
done
echo "Eslatma: K qadamlari to'lqin miqyosida, indeks qatori emas (runbook §3). G0n qadami va bayonnoma qo'lda (§5)."
[ "$environment" != lab ] || echo "lab mashqi: natija $out da, docs/poc/results/ ga yozilmadi, dalil bo'lmaydi."
