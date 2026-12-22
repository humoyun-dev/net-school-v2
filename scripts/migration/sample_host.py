#!/usr/bin/env python3
"""F02/F06/G04: server va baza yuki namunalari (K08 CPU p95, K09 RAM maks, outbox, band yadrolar, NIC baytlari, F06 trendi).

  sample_host.py record --source proc|ps:<pid>|docker:<nom>|pg --interval 1 --out <csv> [--host <yorliq>]
  sample_host.py summarize <csv>... --server <host> [--server <host2>] --central --environment ... --out <json> ...
  sample_host.py trend <csv> --column rss|outbox_depth --bucket 1h --from <ISO> --to <ISO>

`record` har intervalda bir namuna yozadi: `at,source,metric,value`. Muvaffaqiyatsiz so'rov (jarayon yo'q, psql yiqildi)
namuna yozmaydi, ya'ni uzilish bo'ladi, hech qachon 0 emas. `#start` (host, interval, yadrolar, MemTotal) va `#end` qatorlari
bilan yoziladi. `proc` butun Linux xostini o'lchaydi (/proc/stat, /proc/meminfo, /proc/net/dev); `ps:` va `docker:` bitta
jarayon yoki konteynerni o'lchaydi (K08/K09 da faqat `lab`: server o'lchovi emas; `ps:` F06 RSS trendida har muhitda); `pg` `pg-sampler.sql` ni faqat o'qish sessiyasida yuritadi
(ulanish PG* o'zgaruvchilari, PGSSLMODE o'zgartirilmaydi).

`summarize` K08 va K09 qadamlarini beradi. `--server` (takrorlanadi) o'lchangan server hostlari (`#start` dagi host nomi); boshqa
hostlar (LiveKit tuguni, yuk mashinasi) `details.servers[]` da alohida, `central: false` bilan turadi va K08/K09 ga kirmaydi.
Bir nechta server bo'lsa K08/K09 eng yomonidan olinadi. `--central` markaziy hub serveri ekanini bildiradi:
`conditions.server` (mantiqiy yadrolar (giperpoto'k) va MemTotal ning butun GiB ga yuqoriga yaxlitlangani) yozuvdagi o'lchovdan olinadi (eng kichik
server bo'yicha), bayroqdan emas. `--central` siz dalilda server sharti yo'q, qo'lda yozilgan `conditions.server` rad etiladi.
`--stage <yorliq>` (F02: 300 va 1 000 mijoz) qadamlarni `partial` qoldiradi: bosqich K08/K09 ni yopmaydi, faqat to'liq kampus (G05).
Uzilish (3 interval yoki 5 s dan katta), `#end` yo'q, oynani qoplamaydigan fayl, bo'sh fayl yoki maskalangan baza sessiyalari
(`pg_read_all_stats` yo'q) 2 kodi bilan tugaydi. `lab` dan tashqarida faqat `proc` (butun xost) namunalari qabul qilinadi.

`trend` (F06) da'vo qilingan `--from`/`--to` oynasini `--bucket` bo'laklariga bo'lib, har bo'lak medianasini oladi (to'liq
bo'lmagan qoldiq oxirgi bo'lakka qo'shiladi). Medianalar ketma-ket 6 va undan ko'p bo'lakda qat'iy o'ssa va oxirgisi birinchisidan
1,10 martadan katta bo'lsa (o'sgan qismning o'zida yoki butun yurishda), `failed` (kod 1), aks holda `passed` (kod 0). `rss` faqat
`ps:<pid>`, `outbox_depth` faqat `pg` jurnalidan. O'lchanmagan yurish 2 kodi bilan tugaydi va hech narsa chiqarmaydi: 6 tadan kam
to'liq bo'lak, namunalarda uzilish (yo'qolgan yoki qayta ishga tushgan jarayon), `#end` yo'q, oynani qoplamaydigan jurnal, RSS 0.
`ps:` jurnalining `#start` qatorida `pid` va `command` bor va `trend` ularni chiqaradi. `passed` faqat berilgan oyna va bo'lak
haqida: F06 o'tishi uchun `--bucket 1h` va kamida 8 soat shartini runbook qo'yadi.
"""
import argparse
import csv
import json
import math
import os
import re
import shlex
import signal
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))  # `python3 -I` (wave-day.sh) skript katalogini qo'shmaydi
import evidence  # noqa: E402

COLUMNS = ("at", "source", "metric", "value")
LIMITS = {"K08": 70, "K09": 75}
MIN_GAP_SECONDS = 5
SQL = Path(__file__).resolve().parent / "pg-sampler.sql"
SOURCE = re.compile(r"^(proc|pg|ps:\d+|docker:[\w.-]+)$")
TREND = {"rss": ("ps", "proc_rss_kib"), "outbox_depth": ("pg", "outbox_depth")}  # --column -> (manba, metrika)
MIN_RISE = 6  # E-H rejasi, Task 14: shuncha bo'lak ketma-ket o'ssa barqaror o'sish


class PollError(Exception):
    pass


def iso(seconds):
    value = seconds if isinstance(seconds, datetime) else datetime.fromtimestamp(seconds, timezone.utc)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond:06d}Z"


def moment(text, what):
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(f"{what}: vaqt yaroqsiz: {text!r}") from None
    if value.tzinfo is None:
        raise ValueError(f"{what}: vaqt zonasi yo'q: {text!r}")
    return value


# --- namuna o'qigichlari (sof funksiyalar: sintetik matn bilan sinaladi) ---
def parse_stat(text):
    """(/proc/stat umumiy qatori -> {idle, total}, mantiqiy yadrolar soni)."""
    lines = text.splitlines()
    try:
        fields = [int(x) for x in lines[0].split()[1:9]]
    except (IndexError, ValueError):
        raise PollError("/proc/stat tushunarsiz") from None
    cores = sum(bool(re.match(r"cpu\d+\s", line)) for line in lines)
    if len(fields) < 8 or not cores:
        raise PollError("/proc/stat tushunarsiz")
    return {"idle": fields[3] + fields[4], "total": sum(fields)}, cores


def cpu_percent(previous, current):
    total = current["total"] - previous["total"]
    if total <= 0:
        raise PollError("/proc/stat hisoblagichi o'zgarmadi")
    return 100 * (total - (current["idle"] - previous["idle"])) / total


def parse_meminfo(text):
    """(band RAM ulushi % = 100 * (1 - MemAvailable / MemTotal), MemTotal KiB)."""
    values = {m.group(1): int(m.group(2)) for m in re.finditer(r"^(\w+):\s+(\d+) kB$", text, re.MULTILINE)}
    if not values.get("MemTotal") or "MemAvailable" not in values:
        raise PollError("/proc/meminfo da MemTotal yoki MemAvailable yo'q")
    return 100 * (1 - values["MemAvailable"] / values["MemTotal"]), values["MemTotal"]


def parse_net(text):
    """(rx baytlar, tx baytlar): `lo` dan boshqa hamma interfeys yig'indisi."""
    rx = tx = 0
    for line in text.splitlines():
        name, _, rest = line.partition(":")
        fields = rest.split()
        if rest and len(fields) >= 9 and name.strip() != "lo" and fields[0].isdigit():
            rx, tx = rx + int(fields[0]), tx + int(fields[8])
    return rx, tx


def parse_cputime(text):
    """`ps -o time=` : [[d-]hh:]mm:ss[.ss] sekundlarda."""
    days, _, clock = text.strip().rpartition("-")
    try:
        parts = [float(x) for x in clock.split(":")]
        seconds = sum(value * 60 ** i for i, value in enumerate(reversed(parts)))
        return seconds + (int(days) * 86400 if days else 0)
    except ValueError:
        raise PollError(f"ps vaqti tushunarsiz: {text.strip()!r}") from None


def parse_pg(text):
    rows = []
    for line in text.splitlines():
        name, _, value = line.rpartition("|")
        try:
            rows.append((name, float(value)))
        except ValueError:
            raise PollError(f"pg-sampler.sql qatori tushunarsiz: {line[:60]!r}") from None
        if not name:
            raise PollError(f"pg-sampler.sql qatori tushunarsiz: {line[:60]!r}")
    if not rows:
        raise PollError("pg-sampler.sql hech narsa qaytarmadi")
    return rows


# --- manbalar: (poll, meta). poll() [(metrika, son)] qaytaradi yoki PollError ---
def read(path):
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError as error:
        raise PollError(f"{path} o'qilmadi: {error}") from None


def host_totals():
    return os.cpu_count() or 1, os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // 1024


def proc_source(root="/proc"):
    _, cores = parse_stat(read(f"{root}/stat"))
    meta = {"cores": cores, "memTotalKiB": parse_meminfo(read(f"{root}/meminfo"))[1]}
    previous = []

    def poll():
        current, _ = parse_stat(read(f"{root}/stat"))
        used, _ = parse_meminfo(read(f"{root}/meminfo"))
        rx, tx = parse_net(read(f"{root}/net/dev"))
        before, previous[:] = (previous[0] if previous else None), [current]
        if before is None:
            return []  # birinchi o'qish faqat boshlang'ich: CPU foizi ikki o'qish orasida
        busy = cpu_percent(before, current)
        return [("cpu_pct", busy), ("busy_cores", busy / 100 * cores), ("mem_used_pct", used),
                ("nic_rx_bytes", rx), ("nic_tx_bytes", tx)]
    return poll, meta


def run_text(command, timeout=15):
    try:
        run = subprocess.run(command, capture_output=True, encoding="utf-8", timeout=timeout)
    except (OSError, subprocess.SubprocessError) as error:
        raise PollError(f"{command[0]} ishga tushmadi: {error}") from None
    if run.returncode:
        raise PollError(f"{command[0]} {run.returncode} kodi bilan tugadi: {run.stderr.strip()[:120]}")
    return run.stdout


def ps_source(pid):
    cores, mem_kib = host_totals()
    # Qaysi jarayon o'lchangani jurnalda qoladi: o'rama pid i yoki bitta jarayonning ikki yozuvi ko'rinsin. Faqat fayl nomi:
    # to'liq yo'lda foydalanuvchi nomi bo'lishi mumkin. Jarayon yo'q bo'lsa yozuv boshlanmaydi (PollError).
    command = os.path.basename(run_text(["ps", "-o", "comm=", "-p", str(pid)]).strip())
    meta = {"cores": cores, "memTotalKiB": mem_kib, "pid": pid, "command": command}
    previous = []

    def cpu_seconds():
        proc = Path(f"/proc/{pid}/stat")
        if proc.exists():  # Linux: utime + stime (1/CLK_TCK s), `ps` ning 1 s aniqligidan yaxshi
            fields = read(proc).rpartition(")")[2].split()
            return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
        return parse_cputime(run_text(["ps", "-o", "time=", "-p", str(pid)]))

    def poll():
        try:
            rss = int(run_text(["ps", "-o", "rss=", "-p", str(pid)]).strip())
            cpu, now = cpu_seconds(), time.monotonic()
        except (ValueError, IndexError):
            raise PollError(f"jarayon {pid} yo'q yoki o'qilmadi") from None
        before, previous[:] = (previous[0] if previous else None), [(cpu, now)]
        if before is None:
            return []
        busy = (cpu - before[0]) / max(now - before[1], 1e-6)
        return [("proc_cpu_pct", 100 * busy / cores), ("proc_busy_cores", busy), ("proc_rss_kib", rss),
                ("proc_mem_pct", 100 * rss / mem_kib)]
    return poll, meta


def docker_source(name):
    cores, mem_kib = host_totals()
    units = {"B": 1 / 1024, "KiB": 1, "MiB": 1024, "GiB": 1024 ** 2, "kB": 1000 / 1024, "MB": 1e6 / 1024, "GB": 1e9 / 1024}

    def poll():
        text = run_text(["docker", "stats", "--no-stream", "--format", "{{.CPUPerc}}|{{.MemUsage}}", name], timeout=30).strip()
        match = re.fullmatch(r"([\d.]+)%\|([\d.]+)(\w+) / .*", text)
        if not match or match.group(3) not in units:
            raise PollError(f"docker stats chiqishi tushunarsiz: {text[:60]!r}")
        busy = float(match.group(1)) / 100  # docker: 100 % = bitta yadro
        rss = float(match.group(2)) * units[match.group(3)]
        return [("proc_cpu_pct", 100 * busy / cores), ("proc_busy_cores", busy), ("proc_rss_kib", rss),
                ("proc_mem_pct", 100 * rss / mem_kib)]
    return poll, {"cores": cores, "memTotalKiB": mem_kib}


def pg_source():
    env = {**os.environ, "PGOPTIONS": (os.environ.get("PGOPTIONS", "") + " -c default_transaction_read_only=on").strip()}

    def poll():
        try:
            run = subprocess.run(["psql", "-X", "-q", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-f", str(SQL)],
                                 capture_output=True, encoding="utf-8", timeout=30, env=env)
        except (OSError, subprocess.SubprocessError) as error:
            raise PollError(f"psql ishga tushmadi: {error}") from None
        if run.returncode:
            raise PollError(f"psql {run.returncode}: {run.stderr.strip()[:120]}")
        return parse_pg(run.stdout)
    return poll, {}


def make_source(spec):
    if not SOURCE.match(spec):
        raise ValueError(f"--source proc, pg, ps:<pid> yoki docker:<nom> bo'lishi kerak: {spec!r}")
    kind, _, arg = spec.partition(":")
    try:
        return {"proc": proc_source, "pg": pg_source, "ps": lambda: ps_source(int(arg)),
                "docker": lambda: docker_source(arg)}[kind]()
    except PollError as error:
        raise ValueError(str(error)) from None


def record(poll, out, *, source, interval, host, meta, clock=time.time, sleep=time.sleep, stop=lambda: False, max_polls=None):
    """`out` ga namuna yozadi (mavjud faylga yozilmaydi). Xato yoki to'xtatishda ham `#end` yoziladi."""
    polls = 0
    with open(out, "x", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(COLUMNS)
        writer.writerow([iso(clock()), source, "#start", json.dumps({"host": host, "interval": interval, **meta})])
        try:
            while True:
                now = clock()
                try:
                    rows = poll()
                except PollError as error:
                    print(f"sample_host: namuna olinmadi (uzilish): {error}", file=sys.stderr)
                    rows = []
                polls += 1
                for metric, value in rows:
                    writer.writerow([iso(now), source, metric, value])
                handle.flush()
                if stop() or (max_polls is not None and polls >= max_polls):
                    break
                sleep(interval)
        finally:
            writer.writerow([iso(clock()), source, "#end", ""])


# --- summarize ---
def load(path):
    with open(path, encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source, strict=True)
        if list(reader.fieldnames or []) != list(COLUMNS):
            raise ValueError(f"{path}: sarlavha {','.join(COLUMNS)} bo'lishi kerak")
        rows = list(reader)
    if any(None in row or None in row.values() for row in rows):
        raise ValueError(f"{path}: kataklar soni sarlavhaga mos emas (CSV kesilgan?)")
    starts = [r for r in rows if r["metric"] == "#start"]
    ends = [r for r in rows if r["metric"] == "#end"]
    if len(starts) != 1 or len(ends) != 1:
        raise ValueError(f"{path}: #start yoki #end yo'q (jurnal yakunlanmagan yoki buzilgan)")
    try:
        meta = json.loads(starts[0]["value"])
    except ValueError:
        meta = None
    if not (isinstance(meta, dict) and isinstance(meta.get("host"), str) and meta["host"]
            and isinstance(meta.get("interval"), (int, float)) and meta["interval"] > 0):
        raise ValueError(f"{path}: #start qatori yaroqsiz")
    sources = {r["source"] for r in rows}
    if len(sources) != 1:
        raise ValueError(f"{path}: bitta manba kerak, topildi {sorted(sources)}")
    series = {}
    for row in rows:
        if row["metric"].startswith("#"):
            continue
        try:
            value = float(row["value"])
        except ValueError:
            raise ValueError(f"{path}: {row['metric']} qiymati son emas: {row['value']!r}") from None
        if not math.isfinite(value):
            raise ValueError(f"{path}: {row['metric']} qiymati chekli emas")
        series.setdefault(row["metric"], []).append((moment(row["at"], row["metric"]), value))
    return dict(path=str(path), source=sources.pop(), meta=meta, host=meta["host"], start=moment(starts[0]["at"], "#start"),
                end=moment(ends[0]["at"], "#end"), series=series)


def sliced(file, metric, low, high):
    """Oynadagi (vaqt, qiymat) lar; oynani uzilishsiz qoplamasa ValueError."""
    points = sorted((t, v) for t, v in file["series"].get(metric, []) if low <= t <= high)
    if not points:
        raise ValueError(f"{file['path']}: {metric} uchun oynada namuna yo'q")
    allowed = max(3 * file["meta"]["interval"], MIN_GAP_SECONDS)
    edges = [low, *(t for t, _ in points), high]
    for left, right in zip(edges, edges[1:]):
        if (right - left).total_seconds() > allowed:
            raise ValueError(f"{file['path']}: {metric} namunalarida uzilish {(right - left).total_seconds():.0f} s "
                             f"({left:%H:%M:%S}-{right:%H:%M:%S}); uzilish hech qachon 0 % emas")
    return [v for _, v in points]


def window_of(file, begin, finish):
    if begin is not None and not (file["start"] <= begin and file["end"] >= finish):
        raise ValueError(f"{file['path']}: jurnal {file['start']:%H:%M:%S}-{file['end']:%H:%M:%S} bosqich oynasini "
                         f"{begin:%H:%M:%S}-{finish:%H:%M:%S} qoplamaydi")
    low, high = (file["start"], file["end"]) if begin is None else (begin, finish)
    if not low < high:
        raise ValueError(f"{file['path']}: bo'sh oyna")
    return low, high


def counter_delta(file, metric, low, high):
    values = sliced(file, metric, low, high)
    if any(b < a for a, b in zip(values, values[1:])):
        raise ValueError(f"{file['path']}: {metric} hisoblagichi kamaydi (qayta ishga tushish?)")
    return values[-1] - values[0]


def host_summary(file, low, high, central):
    proc = file["source"] == "proc"
    cpu = sliced(file, "cpu_pct" if proc else "proc_cpu_pct", low, high)
    mem = sliced(file, "mem_used_pct" if proc else "proc_mem_pct", low, high)
    busy = file["series"].get("busy_cores" if proc else "proc_busy_cores")
    busy = sliced(file, "busy_cores" if proc else "proc_busy_cores", low, high) if busy else None
    summary = dict(name=file["host"], central=central, source=file["source"], basis="machine" if proc else "process",
                   cores=file["meta"].get("cores"), ramGiB=math.ceil(file["meta"]["memTotalKiB"] / 1024 ** 2)
                   if file["meta"].get("memTotalKiB") else None, samples=len(cpu),
                   cpuP95=round(evidence.percentile(cpu, 0.95), 2), cpuMax=round(max(cpu), 2), memMax=round(max(mem), 2),
                   busyCoresMax=round(max(busy), 3) if busy else None,
                   busyCoresP95=round(evidence.percentile(busy, 0.95), 3) if busy else None,
                   window={"from": iso(low), "to": iso(high)})
    if proc:
        summary.update(nicRxBytes=int(counter_delta(file, "nic_rx_bytes", low, high)),
                       nicTxBytes=int(counter_delta(file, "nic_tx_bytes", low, high)))
    return summary


def pg_summary(file, low, high):
    sliced(file, "outbox_depth", low, high)  # uzilishsiz qoplash shu qator bo'yicha
    top = lambda metric: max((v for t, v in file["series"].get(metric, []) if low <= t <= high), default=0)  # noqa: E731
    masked = top("masked_sessions")
    if masked > 0:
        raise ValueError(f"{file['path']}: {masked:g} ta sessiya holati yashirin: bazaga pg_read_all_stats roli bering, "
                         "aks holda yuk bo'sh baza bo'lib ko'rinadi")
    prefixed = lambda prefix: {m[len(prefix):]: top(m) for m in sorted(file["series"]) if m.startswith(prefix)}  # noqa: E731
    return dict(host=file["host"], outboxDepthMax=top("outbox_depth"), outboxParkedMax=top("outbox_parked"),
                outboxOldestAgeMaxS=top("outbox_oldest_age_s"), connectionsMax=prefixed("conn."), waitsMax=prefixed("wait."),
                blockedMax=top("blocked"), maskedSessionsMax=masked, window={"from": iso(low), "to": iso(high)})


def summarize(args):
    lab = args.environment == "lab"
    files = [load(path) for path in args.csvs]
    begin = moment(args.window_from, "--from") if args.window_from else None
    finish = moment(args.window_to, "--to") if args.window_to else None
    if (begin is None) != (finish is None):
        raise ValueError("--from va --to birga beriladi")
    hosts = {}
    pg_files = [f for f in files if f["source"] == "pg"]
    for file in (f for f in files if f["source"] != "pg"):
        if file["host"] in hosts:
            raise ValueError(f"host {file['host']!r} uchun ikkita fayl: bitta host bitta fayl")
        hosts[file["host"]] = file
    if len(pg_files) > 1:
        raise ValueError("bitta pg namuna fayli kerak")
    missing = [name for name in args.server if name not in hosts]
    if missing or not hosts:
        raise ValueError(f"--server {missing or ''} namuna fayllarida yo'q; topilgan hostlar: {sorted(hosts)}")
    if not lab:
        bad = [name for name in args.server if hosts[name]["source"] != "proc"]
        if bad:
            raise ValueError(f"{bad}: lab dan tashqarida faqat `proc` (butun xost) namunalari qabul qilinadi")
    summaries = [host_summary(file, *window_of(file, begin, finish), name in args.server) for name, file in hosts.items()]
    pg = pg_summary(pg_files[0], *window_of(pg_files[0], begin, finish)) if pg_files else None
    chosen = [s for s in summaries if s["central"]]
    worst = max(chosen, key=lambda s: s["cpuP95"])
    conditions = json.loads(args.conditions)
    if not isinstance(conditions, dict):
        raise ValueError("--conditions JSON obyekt bo'lishi kerak")
    if args.central:
        if any(s["source"] != "proc" for s in chosen):
            raise ValueError("--central faqat `proc` (butun xost) namunalari bilan: jarayon namunasi 16 yadro / 32 GB ni isbotlamaydi")
        if any(s["cores"] is None or s["ramGiB"] is None for s in chosen):
            raise ValueError("--central: serverning yadro va RAM o'lchovi #start da yo'q")
        measured = {"cores": min(s["cores"] for s in chosen), "ramGiB": min(s["ramGiB"] for s in chosen)}
        if "server" in conditions and conditions["server"] != measured:
            raise ValueError(f"conditions.server {conditions['server']} o'lchovga ({measured}) teng emas: qo'lda yozilmaydi")
        conditions["server"] = measured
    elif "server" in conditions:
        raise ValueError("conditions.server faqat --central bilan, o'lchovdan olinadi (qo'lda yozilmaydi)")
    details = {"servers": summaries, "worstServer": worst["name"], "central": args.central,
               **({"stage": args.stage} if args.stage else {}), **({"pg": pg} if pg else {})}
    value = {"K08": max(s["cpuP95"] for s in chosen), "K09": max(s["memMax"] for s in chosen)}
    steps = [dict(id="K08", stat="p95", value=value["K08"], limit=LIMITS["K08"], unit="%", details=details),
             dict(id="K09", stat="max", value=value["K09"], limit=LIMITS["K09"], unit="%", details=details)]
    clock = json.loads(Path(args.clock).read_text(encoding="utf-8")) if args.clock else None
    path = evidence.write(args.out, environment=args.environment, release={k: getattr(args, k) for k in evidence.RELEASE_KEYS},
                          conditions=conditions, protocol=args.protocol, steps=steps, clock_sync=clock, date=args.date,
                          scale_only=bool(args.stage))
    print(path)


# --- trend (F06) ---
def bucket_seconds(text):
    match = re.fullmatch(r"([1-9]\d*)([smh])", text)
    if not match:
        raise ValueError(f"--bucket 90s, 10m yoki 1h ko'rinishida bo'lsin: {text!r}")
    return int(match.group(1)) * {"s": 1, "m": 60, "h": 3600}[match.group(2)]


def rising_runs(values):
    """Qat'iy o'suvchi maksimal ketma-ketliklar."""
    run = [values[0]]
    for value in values[1:]:
        if value <= run[-1]:
            yield run
            run = []
        run.append(value)
    yield run


def grew(first, last):
    return 10 * last > 11 * first  # 1,10 butun ko'paytmada: float xatosi aniq 10 % ni "katta" demasin


def trend(args):
    source, metric = TREND[args.column]
    file = load(args.csv)
    if file["source"] != source:
        # shortcut: `docker stats` konteyner qayta ishga tushganini ko'rsatmaydi (nom o'sha, RSS noldan: o'sish yashirinadi), shuning
        # uchun `rss` faqat `ps:`. Konteyner jarayoni ham xostdagi PID bilan `ps:<pid>` qilib yoziladi.
        raise ValueError(f"--column {args.column} faqat `{source}` jurnalidan olinadi, bu jurnal `{file['source']}`")
    low, high = window_of(file, moment(args.window_from, "--from"), moment(args.window_to, "--to"))
    sliced(file, metric, low, high)  # uzilish bo'lsa shu yerda to'xtaydi
    width = bucket_seconds(args.bucket)
    count = int((high - low).total_seconds() // width)
    if count < MIN_RISE:
        raise ValueError(f"oynada {count} ta to'liq {args.bucket} bo'lak: kamida {MIN_RISE} ta kerak (o'sishni ko'rib bo'lmaydi)")
    buckets = [[] for _ in range(count)]
    for at, value in file["series"][metric]:
        if low <= at <= high:
            if source == "ps" and value <= 0:
                raise ValueError(f"{file['path']}: RSS {value:g}: jarayon tugagan (zombi), o'lchov emas")
            buckets[min(int((at - low).total_seconds() // width), count - 1)].append(value)
    if not all(buckets):
        raise ValueError(f"bo'sh bo'lak bor: --bucket {args.bucket} namuna oralig'idan katta bo'lsin")
    medians = [statistics.median(b) for b in buckets]
    runs = list(rising_runs(medians))
    steady = [run for run in runs if len(run) >= MIN_RISE]
    failed = bool(steady) and (grew(medians[0], medians[-1]) or any(grew(run[0], run[-1]) for run in steady))
    process = {key: file["meta"].get(key) for key in ("pid", "command")} if source == "ps" else {}
    print(json.dumps({"result": "failed" if failed else "passed", "column": args.column, "host": file["host"], **process,
                      "from": iso(low), "to": iso(high), "hours": int((high - low).total_seconds() // 36) / 100,  # pastga: 7,996 soat "8" emas
                      "bucket": args.bucket, "longestRise": max(map(len, runs)), "medians": medians}))
    return 1 if failed else 0


def parser():
    cmd = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = cmd.add_subparsers(dest="mode", required=True)
    one = sub.add_parser("record", help="namuna jurnalini yozish (SIGINT/SIGTERM bilan tugaydi)")
    one.add_argument("--source", required=True, help="proc | ps:<pid> | docker:<nom> | pg")
    one.add_argument("--interval", type=float, default=1)
    one.add_argument("--out", required=True)
    one.add_argument("--host", help="host yorlig'i (standart: hostname; pg uchun PGHOST yoki pg)")
    two = sub.add_parser("summarize", help="K08 va K09 qadamlari")
    two.add_argument("csvs", nargs="+")
    two.add_argument("--server", action="append", required=True, help="o'lchangan server host nomi (takrorlanadi)")
    two.add_argument("--central", action="store_true", help="markaziy server: conditions.server o'lchovdan olinadi")
    two.add_argument("--from", dest="window_from", help="bosqich oynasi boshi (ISO, mintaqa bilan)")
    two.add_argument("--to", dest="window_to")
    two.add_argument("--environment", required=True)
    two.add_argument("--protocol", required=True)
    two.add_argument("--conditions", default="{}", help="JSON")
    two.add_argument("--clock", help='{"maxOffsetMs": ..., "hosts": [...]}')
    two.add_argument("--out", required=True)
    two.add_argument("--stage", help="bosqich yorlig'i (masalan F02-300): qadamlar `partial` qoladi, indeks qatorini yopmaydi")
    two.add_argument("--date")
    for key in sorted(evidence.RELEASE_KEYS):
        two.add_argument(f"--{key}", required=True, help=f"{key} versiyasi")
    three = sub.add_parser("trend", help="F06: RSS yoki outbox barqaror o'sayaptimi (0 passed, 1 failed, 2 o'lchanmagan)")
    three.add_argument("csv")
    three.add_argument("--column", required=True, choices=sorted(TREND))
    three.add_argument("--bucket", required=True, help="90s | 10m | 1h")
    three.add_argument("--from", dest="window_from", required=True, help="da'vo qilingan yurish boshi (ISO, mintaqa bilan)")
    three.add_argument("--to", dest="window_to", required=True)
    return cmd


def run(argv=None):
    args = parser().parse_args(argv)
    try:
        if args.mode == "summarize":
            summarize(args)
            return 0
        if args.mode == "trend":
            return trend(args)
        if not 0 < args.interval <= 60:
            raise ValueError("--interval 0 dan katta va 60 s dan oshmasligi kerak")
        poll, meta = make_source(args.source)
        host = args.host or (os.environ.get("PGHOST") or "pg" if args.source == "pg" else os.uname().nodename)
        stopped = []
        for name in (signal.SIGINT, signal.SIGTERM):
            signal.signal(name, lambda *_: stopped.append(True))
        record(poll, args.out, source=args.source.partition(":")[0], interval=args.interval, host=host, meta=meta,
               sleep=lambda seconds: stopped or time.sleep(seconds),  # shortcut: SIGTERM keyingi namunagacha (<= interval) kutadi
               stop=lambda: bool(stopped))
        return 0
    except (ValueError, OSError, csv.Error, json.JSONDecodeError, FileExistsError) as error:
        print(f"sample_host: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(run())
