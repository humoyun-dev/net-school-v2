#!/usr/bin/env python3
"""F01/F03: `campus-report.sql` natijasidan xona va kampus bo'yicha yetkazish hisoboti (K02, K03, K10, K11, K12).

Onlayn holat DB dagi `devices.last_heartbeat_at` dan emas, `reconnect_watch.py record` jurnalidan olinadi: hisobot
kun oxirida yurganda ham maxraj o'zgarmasin. Kvitansiyasi yo'q onlayn nishon yo'qotilgan hisoblanadi.
K02/K03 vaqti drayver (`fanout`) yuborgan paytdan `acknowledged_at` gacha; `--sends` bo'lmasa faqat `details` ga
`issued_at` asosidagi raqamlar yoziladi. Bo'sh oyna, yarim CSV yoki oynani qoplamaydigan jurnal 2 kodi bilan tugaydi.

`missing` qatori: buyruq berilgan paytda dars a'zosi bo'lgan, lekin buyruqda nishoni yo'q qurilma (masalan 30 dan 29 tasiga
yuborilgan). Onlayn bo'lsa yo'qotilgan hisoblanadi. `--sends` berilganda faqat shu jurnaldagi buyruqlarning `missing` qatorlari
hisobga olinadi (tanlangan qurilmalarga yuborilgan o'qituvchi buyrug'i boshqa a'zolarni yo'qotilgan qilmaydi). Qurilma xonasi (K12) heartbeat jurnalidagi xonadan olinadi; SQL dagi
hozirgi xona jurnaldagidan farq qilsa (qurilma ko'chirilgan) hisobot 2 kodi bilan tugaydi. K10-K12 `lab` dan tashqarida
`--sends` siz yozilmaydi: drayver jurnali yuborilgan buyruqlar to'liqligini tasdiqlaydi.

G to'lqini (`wave-day.sh`): `--wave G01..G05 --rooms-file <fayl>` (to'lqin xonalari, kumulyativ). Hisobot xonalari shu
ro'yxatga teng bo'lishi shart (yetishmaydigan yoki ortiqcha xona 2 kodi: o'lchanmagan xona «0 yo'qotish» emas). Qadamlar
`details.wave` da miqyosni yozadi va 100 xonali G05 dan boshqa hamma to'lqinda `partial` qoladi: to'lqin miqyosi indeks qatorini
yopmaydi. To'xtatish qoidasi (faqat `--wave` bilan): K12 > 0 (`wrong_room`), K11 > 0 (`duplicate_execution`), K10 > 0 yoki
`--files-lost` > 0 (`data_loss`, `file_loss`) bo'lsa dalil yoziladi (`stop: true`, `stopReasons`), kod 3 va stderr da
«TARQATISH TO'XTATILSIN». To'xtatish qarori dalil yozilishiga bog'liq emas: dalil yozilmasa (masalan yaroqsiz --clock) yoki
ro'yxatdagi xonada buyruq yo'q bo'lsa ham kod 3 qaytadi va `<out>-stop.json` (`netschool-stop/1`, dalil emas) yoziladi.
O'lchanmagan xona to'xtatish sababi bo'lmasa kod 2. `--interim` (kun davomidagi tezkor tekshiruv): o'lchanmagan xonalar ruxsat,
natija `netschool-interim/1` (K dalili emas, `results/` ga yozilmaydi), faqat to'xtatish baholanadi (0 yoki 3).
Kodlar: 0 toza, 2 kirish yoki izchillik xatosi (dalil yo'q), 3 to'xtatish.
"""
import argparse
import bisect
import csv
import json
import math
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))  # `python3 -I` (wave-day.sh) skript katalogini sys.path ga qo'shmaydi
import evidence  # noqa: E402
import reconnect_watch  # noqa: E402

ONLINE_WINDOW = timedelta(seconds=30)
TERMINAL = {"succeeded", "failed"}
LIMITS = {"K02": 50, "K03": 250}
FULL_CAMPUS_ROOMS = evidence.FULL_CAMPUS_ROOMS
BANNER = "TARQATISH TO'XTATILSIN"
COLUMNS = ("kind", "room_id", "lesson_id", "command_id", "type", "issued_at", "device_id", "sent_at", "acknowledged_at",
           "finished_at", "status", "r_acknowledged", "r_succeeded", "r_failed", "r_ack_after_final", "lesson_room_id",
           "device_room_id", "total", "window_from", "window_to")
ROOM_COLUMNS = ("room_id", "basis", "targets", "offlineAtIssue", "online", "n", "unanswered", "lost", "p95Ms", "p99Ms",
                "maxMs", "lastAckAt")


class ReportError(ValueError):
    pass


def moment(text, what):
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise ReportError(f"{what}: vaqt yaroqsiz: {text!r}") from None
    if value.tzinfo is None:
        raise ReportError(f"{what}: vaqt zonasi yo'q: {text!r}")
    return value


def whole(text, what):
    if not (text.isascii() and text.isdecimal()):
        raise ReportError(f"{what}: butun son kerak: {text!r}")
    return int(text)


def read_csv(path, header):
    with open(path, encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source, strict=True)
        missing = [c for c in header if c not in (reader.fieldnames or [])]
        if missing:
            raise ReportError(f"{path}: ustun yetishmaydi: {', '.join(missing)}")
        rows = []
        for row in reader:
            if None in row or None in row.values():
                raise ReportError(f"{path}, {reader.line_num}-qator: kataklar soni sarlavhaga mos emas (CSV kesilgan?)")
            rows.append(row)
    return rows


def read_report(path):
    rows = read_csv(path, COLUMNS)
    totals = [r for r in rows if r["kind"] == "total"]
    if len(totals) != 1 or rows[-1]["kind"] != "total":
        raise ReportError("oxirgi qatorda jami satrlar soni yo'q (CSV kesilgan yoki buzilgan)")
    total = totals[0]
    targets = []
    for row in rows[:-1]:
        if row["kind"] not in ("target", "missing"):
            raise ReportError(f"noma'lum qator turi: {row['kind']!r}")
        targets.append(dict(
            row, issued=moment(row["issued_at"], "issued_at"),
            ack=moment(row["acknowledged_at"], "acknowledged_at") if row["acknowledged_at"] else None,
            counts={k: whole(row[k], k) for k in ("r_succeeded", "r_failed", "r_ack_after_final")}))
    if whole(total["total"], "total") != len(targets):
        raise ReportError(f"jami {total['total']} satr e'lon qilingan, faylda {len(targets)} ta (CSV kesilgan)")
    if not targets:
        raise ReportError("oynada buyruq yo'q: o'lchangan narsa yo'q")
    return targets, moment(total["window_from"], "window_from"), moment(total["window_to"], "window_to")


def read_heartbeats(path, window, running=False):
    """(qurilma -> tartiblangan heartbeat vaqtlari, qurilma -> jurnaldagi xonalar). Jurnal oynani qoplamasa ReportError.
    `running` (faqat --interim): yozuvchi kun oxirigacha ishlaydi, tugash va uzilishlar so'rov vaqtlaridan olinadi."""
    rows = read_csv(path, ("device_id", "heartbeat_at", "polled_at", "room_id"))
    meta = {r["device_id"]: r for r in rows if r["device_id"].startswith("#")}
    if running and "#start" in meta and not {"#end", "#gaps"} & set(meta):
        polls = sorted({moment(r["polled_at"], "polled_at") for r in rows})
        end = polls[-1]
        gaps = [(a, b) for a, b in zip(polls, polls[1:]) if (b - a).total_seconds() > reconnect_watch.GAP_SECONDS]
    elif {"#start", "#end", "#gaps"} <= set(meta):
        end = moment(meta["#end"]["polled_at"], "#end")
        gaps = [tuple(moment(part, "#gaps") for part in gap.split("/"))
                for gap in filter(None, meta["#gaps"]["heartbeat_at"].split(";"))]
    else:
        raise ReportError(f"{path}: jurnal yakunlanmagan (#start, #end yoki #gaps yo'q)")
    start = moment(meta["#start"]["polled_at"], "#start")
    begin, finish = window
    if start > begin or end < finish:
        raise ReportError(f"heartbeat jurnali oynani qoplamaydi: jurnal {start:%H:%M:%S}–{end:%H:%M:%S}, "
                          f"oyna {begin:%H:%M:%S}–{finish:%H:%M:%S}")
    for left, right in gaps:
        if left < finish and right > begin:
            raise ReportError(f"heartbeat jurnalida oyna ichida uzilish bor: {left.isoformat()}/{right.isoformat()}")
    beats, rooms = {}, {}
    for row in rows:
        if not row["device_id"].startswith("#"):
            beats.setdefault(row["device_id"], []).append(moment(row["heartbeat_at"], "heartbeat_at"))
            rooms.setdefault(row["device_id"], set()).add(row["room_id"])
    return {device: sorted(times) for device, times in beats.items()}, rooms


def read_sends(path):
    sends = {}
    for row in read_csv(path, ("command_id", "room_id", "sent_at_ms", "http202_ms")):
        try:
            sent = datetime.fromtimestamp(float(row["sent_at_ms"]) / 1000, timezone.utc)
        except (ValueError, OverflowError, OSError):
            raise ReportError(f"sent_at_ms yaroqsiz: {row['sent_at_ms']!r}") from None
        if row["command_id"] in sends:
            raise ReportError(f"buyruq takrorlangan: {row['command_id']}")
        sends[row["command_id"]] = sent
    if not sends:
        raise ReportError(f"{path}: yuborilgan buyruq yo'q")
    return sends


def p95(values):
    return round(evidence.percentile(values, 0.95), 3) if values else None


def delivery_split(sends_path, frame_paths, targets, sends):
    """Yuborishdan HTTP 202, qurilmadagi WSS kadri va bazadagi ACK gacha p95 (B01 bo'linishi; faqat onlayn nishonlar)."""
    first = {}  # (buyruq, qurilma) -> eng erta kadr: qayta ulanishdan keyingi takroriy yetkazish hisoblanmaydi
    for path in frame_paths:
        for row in read_csv(path, ("command_id", "device_id", "received_at_ms")):
            key, at = (row["command_id"], row["device_id"]), float(row["received_at_ms"])
            first[key] = min(at, first.get(key, at))
    live = [t for t in targets if t["online"] and t["command_id"] in sends]
    frames = [first[key] - sends[key[0]].timestamp() * 1000 for t in live
              if (key := (t["command_id"], t["device_id"])) in first]
    if any(ms < -0.5 for ms in frames):  # sent_at_ms va kadr 1 ms aniqligida
        raise ReportError("kadr yuborishdan oldin kelgan: drayver va yuk mashinasi soatlari mos emas?")
    acked = [t for t in live if t["ack"] is not None]
    return {"http202P95Ms": p95([float(r["http202_ms"]) for r in read_csv(sends_path, ("http202_ms",))]),
            "frameP95Ms": p95(frames),
            "ackP95Ms": p95([milliseconds(t["ack"] - sends[t["command_id"]]) for t in acked]),
            "frames": len(frames), "framesMissing": len(live) - len(frames),
            # sample_host summarize --from/--to uchun: birinchi yuborishdan oxirgi ACK gacha.
            "window": {"from": min(sends.values()).isoformat(),
                       "to": max(t["ack"] for t in acked).isoformat() if acked else None}}


def online(beats, device, issued):
    times = beats.get(device, [])
    index = bisect.bisect_left(times, issued - ONLINE_WINDOW)
    return index < len(times) and times[index] <= issued


def milliseconds(delta):
    return delta / timedelta(milliseconds=1)


def room_summary(room, targets, start):
    """start(target) — kechikish boshlanadigan payt. Javobsiz onlayn nishon `unanswered`, yakuniy kvitansiyasizi `lost`."""
    live = [t for t in targets if t["online"]]
    samples = []
    for t in live:
        if t["ack"] is not None:
            ms = milliseconds(t["ack"] - start(t))
            if ms < 0:
                raise ReportError(f"manfiy kechikish ({ms:.1f} ms): drayver va hub soatlari mos emas? {t['command_id']}")
            samples.append(ms)
    acks = [t["ack"] for t in live if t["ack"] is not None]
    pick = (lambda q: round(evidence.percentile(samples, q), 3)) if samples else (lambda q: None)
    return dict(room_id=room, targets=len(targets), offlineAtIssue=len(targets) - len(live), online=len(live),
                n=len(samples), unanswered=len(live) - len(samples),
                lost=sum(t["status"] not in TERMINAL for t in live), p95Ms=pick(0.95), p99Ms=pick(0.99),
                maxMs=pick(1.0), lastAckAt=max(acks).strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z" if acks else "",
                samples=samples)


def summarize(targets, start, basis):
    rooms = {}
    for t in targets:
        rooms.setdefault(t["room_id"], []).append(t)
    table = {room: room_summary(room, items, start) for room, items in sorted(rooms.items())}
    return {room: {**row, "basis": basis} for room, row in table.items()}


def detail(table):
    return {room: {k: v for k, v in row.items() if k not in ("samples", "room_id")} for room, row in table.items()}


def stop_reasons(steps, files_lost):
    """To'xtatish sabablari (K12 xato xona, K11 takror, K10 yo'qolgan nishon, yo'qolgan fayl)."""
    value = {s["id"]: s["value"] for s in steps}
    found = [("wrong_room", "K12", value["K12"]), ("duplicate_execution", "K11", value["K11"]),
             ("data_loss", "K10", value["K10"]), ("file_loss", "files", files_lost)]
    return [dict(code=code, step=step, value=count) for code, step, count in found if count > 0]


def analyse(report, heartbeats, sends, scope, split_inputs=None, running=False):
    targets, begin, finish = report
    if sends is not None:
        # `missing` faqat fanout buyrug'i uchun ma'noli: tanlangan qurilmalarga yuborilgan buyruq boshqa a'zolarni «yo'qotilgan» qilmasin.
        targets = [t for t in targets if t["kind"] == "target" or t["command_id"] in sends]
    beats, logged = read_heartbeats(heartbeats, (begin, finish), running)
    for t in targets:
        t["online"] = online(beats, t["device_id"], t["issued"])
        seen = logged.get(t["device_id"])
        if seen and seen != {t["device_room_id"]}:
            raise ReportError(f"qurilma {t['device_id']} xonasi jurnal va DB da mos emas (ko'chirilgan?): "
                              f"jurnal {sorted(seen)}, DB {t['device_room_id']!r}; K12 ni hisoblab bo'lmaydi")
    live = [t for t in targets if t["online"]]
    if not live:
        raise ReportError("onlayn nishon yo'q: maxraj 0 (barcha qurilmalar buyruq paytida oflayn edi)")
    answered_offline = sorted({t["device_id"] for t in targets if not t["online"] and t["ack"] is not None})
    steps, notes = [], {"offlineAtIssue": len(targets) - len(live), "onlineTargets": len(live),
                        "devices": len({t["device_id"] for t in targets}),
                        "missingTargets": sum(t["kind"] == "missing" for t in targets),
                        "offlineButAnswered": answered_offline[:20]}
    issued = summarize(targets, lambda t: t["issued"], "issued_at")
    if sends is None:
        notes["issuedAtBased"] = {"rooms": detail(issued)}
        table = issued
    else:
        unknown = sorted(c for c in sends if c not in {t["command_id"] for t in targets})
        if unknown:
            raise ReportError(f"fanout buyrug'i hisobotda yo'q ({len(unknown)} ta, masalan {unknown[0]})")
        sent = [t for t in targets if t["command_id"] in sends]
        table = summarize(sent, lambda t: sends[t["command_id"]], "driver_send")
        samples = [s for row in table.values() for s in row["samples"]]
        expected = sum(row["online"] for row in table.values())
        step = "K02" if scope == "room" else "K03"
        if scope == "room":
            # Xona mezoni: eng yomon xonaning p95 si. Javobsiz qurilma expected != observed orqali yiqitadi.
            worst = [row["p95Ms"] for row in table.values() if row["p95Ms"] is not None]
            value = max(worst) if worst else None
        else:
            value = round(evidence.percentile(samples, 0.95), 3) if samples else None
        steps.append(dict(id=step, stat="p95", value=value, limit=LIMITS[step], unit="ms", expected=expected,
                          observed=len(samples), details={"basis": "driver_send", "rooms": detail(table),
                                                          "issuedAtBased": {"rooms": detail(issued)}, **notes}))
        if split_inputs:
            steps[-1]["details"]["split"] = delivery_split(*split_inputs, targets, sends)
    lost = [t for t in live if t["status"] not in TERMINAL]
    duplicates = [t for t in targets if t["counts"]["r_succeeded"] + t["counts"]["r_failed"] > 1
                  or t["counts"]["r_ack_after_final"] > 0]
    foreign = [t for t in targets if not t["lesson_room_id"] or t["lesson_room_id"] != t["device_room_id"]]
    ids = lambda items: sorted(t["device_id"] for t in items)[:20]  # noqa: E731 - qurilma ID lari, 20 tagacha
    steps += [
        dict(id="K10", stat="count", value=len(lost), limit=0, unit="ta", expected=len(live), observed=len(live) - len(lost),
             details={**notes, "lostDevices": ids(lost)}),
        dict(id="K11", stat="count", value=len(duplicates), limit=0, unit="ta", expected=len(targets),
             observed=len(targets), details={"duplicateDevices": ids(duplicates)}),
        dict(id="K12", stat="count", value=len(foreign), limit=0, unit="ta", expected=len(targets),
             observed=len(targets), details={"foreignDevices": ids(foreign)}),
    ]
    return steps, table


def require_complete(step, expected):
    """Yuk sinovi: qisman yurish (kam nishon, oflayn qurilma, kelmagan kadr) to'liq yurish bilan solishtirilmasin."""
    got = {"expected": step["expected"], "offlineAtIssue": step["details"]["offlineAtIssue"],
           "framesMissing": step["details"]["split"]["framesMissing"]}
    want = {"expected": expected, "offlineAtIssue": 0, "framesMissing": 0}
    if got != want:
        raise ReportError("yurish to'liq emas, dalil yozilmadi: " +
                          ", ".join(f"{key} {got[key]} (kerak {want[key]})" for key in want if got[key] != want[key]))


def write_rooms(path, table):
    with open(path, "x", encoding="utf-8", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=ROOM_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(table.values())


def whole_arg(text):
    if not (text.isascii() and text.isdecimal()):
        raise argparse.ArgumentTypeError(f"manfiy bo'lmagan butun son kerak: {text!r}")
    return int(text)


def wave_rooms(args, report):
    """(--wave, --rooms-file) juftligini tekshiradi: (xonalar ro'yxati, o'lchanmagan xonalar) yoki (None, [])."""
    if bool(args.wave) != bool(args.rooms_file):
        raise ReportError("--wave va --rooms-file birga beriladi")
    if args.files_lost and not args.wave:
        raise ReportError("--files-lost faqat --wave bilan")
    if args.interim and not args.wave:
        raise ReportError("--interim faqat --wave bilan")
    if not args.wave:
        return None, []
    rooms = reconnect_watch.read_rooms(args.rooms_file)
    if len(set(rooms)) != len(rooms):
        raise ReportError(f"{args.rooms_file}: takroriy xona")
    seen = {t["room_id"] for t in report[0]}
    if seen - set(rooms):
        raise ReportError(f"hisobotda to'lqin ro'yxatida yo'q xona bor: {sorted(seen - set(rooms))[:3]}")
    return rooms, sorted(set(rooms) - seen)


def write_json(path, body):
    """Dalil emas: to'xtatish yozuvi yoki oraliq natija (`netschool-evidence/1` sxemasi yo'q, ustidan yozilmaydi)."""
    if evidence._inside(Path(path).resolve(), evidence.ROOT / "docs/poc/results"):
        raise ReportError("to'xtatish yozuvi va oraliq natija docs/poc/results/ ga yozilmaydi")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "x", encoding="utf-8") as out:
        json.dump(body, out, indent=2, ensure_ascii=False)
        out.write("\n")
    return path


def banner(reasons):
    return f"{BANNER}: " + "; ".join(f"{r['code']} ({r['step']} = {r['value']})" for r in reasons)


def stop_record(args, reasons, unmeasured, error=None):
    """To'xtatish qarori dalil yozilishiga bog'liq emas: dalil yozilmasa ham shu yozuv va banner qoladi."""
    print(banner(reasons), file=sys.stderr)
    if error:
        print(f"campus_report: dalil yozilmadi: {error}", file=sys.stderr)
    if unmeasured:
        print(f"campus_report: o'lchanmagan xonalar: {', '.join(unmeasured)}", file=sys.stderr)
    stem = Path(args.out)
    try:
        print(write_json(stem.with_name(stem.stem + "-stop.json"),
                         {"schema": "netschool-stop/1", "wave": args.wave, "stop": True, "stopReasons": reasons,
                          "unmeasuredRooms": unmeasured, **({"evidenceError": str(error)} if error else {})}))
    except (OSError, ReportError) as failure:
        print(f"campus_report: to'xtatish yozuvi yozilmadi: {failure}", file=sys.stderr)
    return 3


def parser():
    cmd = argparse.ArgumentParser(description=__doc__)
    cmd.add_argument("report_csv", help="psql --csv -f campus-report.sql natijasi")
    cmd.add_argument("--heartbeats", required=True, help="reconnect_watch.py record jurnali")
    cmd.add_argument("--sends", help="classroom_probe fanout CSV (K02/K03 uchun)")
    cmd.add_argument("--frames", action="append", metavar="CSV",
                     help="load-agents.mjs kadr jurnali (--sends bilan; takrorlanadi): details.split ga HTTP 202 / kadr / ACK p95")
    cmd.add_argument("--expect-targets", type=whole_arg, metavar="N",
                     help="--frames bilan majburiy: K02/K03 onlayn nishon soni; mos kelmasa, oflayn yoki kadrsiz nishon bo'lsa dalil yo'q")
    cmd.add_argument("--scope", choices=("room", "campus"), required=True)
    cmd.add_argument("--clock", required=True, help='{"maxOffsetMs": ..., "hosts": [...]} (chrony)')
    cmd.add_argument("--environment", required=True)
    cmd.add_argument("--protocol", required=True)
    cmd.add_argument("--conditions", default="{}", help="JSON")
    cmd.add_argument("--out", required=True)
    cmd.add_argument("--wave", choices=("G01", "G02", "G03", "G04", "G05"),
                     help="G to'lqini: miqyosni yozadi, to'xtatish qoidasini yoqadi (--rooms-file bilan)")
    cmd.add_argument("--rooms-file", help="to'lqin xonalari (har qatorda bitta UUID); hisobot xonalari shunga teng bo'lishi shart")
    cmd.add_argument("--files-lost", type=whole_arg, default=0,
                     help="--wave bilan: fayl solishtiruvida yo'qolgan fayllar soni (> 0 bo'lsa to'xtatish)")
    cmd.add_argument("--interim", action="store_true",
                     help="oraliq tekshiruv (--wave bilan): o'lchanmagan xonalar ruxsat, K dalili yozilmaydi, faqat to'xtatish baholanadi")
    cmd.add_argument("--rooms-out", help="xonalar bo'yicha CSV (standart: <out>-rooms.csv)")
    cmd.add_argument("--date")
    for key in sorted(evidence.RELEASE_KEYS):
        cmd.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    return cmd


def run(argv=None):
    args = parser().parse_args(argv)
    reasons, unmeasured = [], []
    try:
        if args.environment != "lab" and not args.sends:
            raise ReportError("lab dan tashqarida --sends (fanout jurnali) majburiy: yuborilgan buyruqlar to'liqligi shundan tekshiriladi")
        if args.frames and not args.sends:
            raise ReportError("--frames faqat --sends bilan")
        if bool(args.frames) != (args.expect_targets is not None):
            raise ReportError("--frames va --expect-targets faqat birga beriladi")
        rooms_out = Path(args.rooms_out or Path(args.out).with_name(Path(args.out).stem + "-rooms.csv"))
        for target_path in (Path(args.out), rooms_out):
            if target_path.exists():
                raise FileExistsError(f"{target_path} mavjud: ustidan yozilmaydi")
        report = read_report(args.report_csv)
        rooms, unmeasured = wave_rooms(args, report)
        sends = read_sends(args.sends) if args.sends else None
        steps, table = analyse(report, args.heartbeats, sends, args.scope,
                               (args.sends, args.frames) if args.frames else None, running=args.interim)
        if args.frames:
            require_complete(steps[0], args.expect_targets)
        full = bool(rooms) and args.wave == "G05" and len(rooms) >= FULL_CAMPUS_ROOMS and not unmeasured
        reasons = stop_reasons(steps, args.files_lost) if rooms else []
        if args.interim:
            # Oraliq natija: faqat to'xtatish baholanadi. K dalili emas (boshqa sxema), `results/` ga yozilmaydi.
            path = write_json(args.out, {"schema": "netschool-interim/1", "wave": args.wave, "stop": bool(reasons),
                                         "stopReasons": reasons, "unmeasuredRooms": unmeasured,
                                         "steps": [{k: s[k] for k in ("id", "value", "expected", "observed")} for s in steps]})
            print(path)
            if unmeasured:
                print(f"campus_report: o'lchanmagan xonalar: {', '.join(unmeasured)}", file=sys.stderr)
            if reasons:
                print(banner(reasons), file=sys.stderr)
                return 3
            return 0
        if unmeasured and not reasons:
            raise ReportError(f"to'lqin ro'yxatidagi {len(unmeasured)} xonada buyruq yo'q (o'lchanmagan, masalan {unmeasured[0]}): "
                              "bo'shliq «0 yo'qotish» emas. Oraliq tekshiruv uchun --interim")
        if unmeasured:  # to'xtatish bor, lekin qamrov to'liq emas: K dalili yozilmaydi
            return stop_record(args, reasons, unmeasured)
        if rooms:
            for step in steps:
                step["details"] = {**step.get("details", {}), "wave": {"id": args.wave, "rooms": len(rooms), "fullCampus": full}}
        try:
            path = evidence.write(args.out, environment=args.environment,
                                  release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
                                  conditions=json.loads(args.conditions), protocol=args.protocol, steps=steps,
                                  clock_sync=json.loads(Path(args.clock).read_text(encoding="utf-8")), date=args.date,
                                  scale_only=bool(rooms) and not full,
                                  extra={"wave": args.wave, "stop": True, "stopReasons": reasons} if reasons
                                  else {"wave": args.wave} if rooms else None)
            write_rooms(rooms_out, table)
        except (ValueError, OSError, json.JSONDecodeError) as error:
            if reasons:  # dalil yozilmadi, lekin to'xtatish qarori yo'qolmasin
                return stop_record(args, reasons, unmeasured, error)
            raise
    except (ValueError, OSError, json.JSONDecodeError, FileExistsError) as error:
        print(f"campus_report: {error}", file=sys.stderr)
        return 2
    print(path)
    print(rooms_out)
    if reasons:
        print(banner(reasons), file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(run())
