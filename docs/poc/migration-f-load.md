# F bosqichi · yuk va resurs runbook’i

Bu hujjat qo‘shma fizik sessiya S2 uchun (maqsadli server 16 yadro / 32 GB, alohida yuk mashinasi, 30 PC’li xona). Mac’dagi har bir yurish mashq: `environment: "lab"`, fayl `docs/poc/results/` dan tashqarida, hech qachon `passed` emas. Mezonlar: [`migration-criteria.md`](migration-criteria.md). Shablonlar: [`templates/`](templates/).

## F01 · 30 ta haqiqiy PC bilan bitta dars

Maqsad: K10, K11, K12 (yo‘qolgan, takroriy, xona chegarasi) va K02 (bir xona xabari p95) uchun birinchi haqiqiy dalil, hamda talaba jarayonlarining CPU va RAM sarfi.

### Kerak

- Xonada 30 ta talaba PC (.NET reliz N), hammasi hubga ulangan. Server 16 yadro / 32 GB.
- O‘qituvchilar segmentidagi yuk mashinasi: Python 3, `psql`, `fanout` binari, `chrony`. Hubdagi PostgreSQL’ga `PGSSLMODE=verify-full` va `PGSSLROOTCERT` bilan ulaning. TLS tekshiruvini o‘chirmang.
- Hisobot uchun alohida faqat-o‘qish DB roli. Hub egasi bir marta yaratadi (parolni repoga yozmang):
  ```sql
  CREATE ROLE ns_report LOGIN PASSWORD '<parol>';
  GRANT CONNECT ON DATABASE <baza> TO ns_report;
  GRANT USAGE ON SCHEMA public TO ns_report;
  GRANT SELECT ON devices, lessons, lesson_devices, commands, command_targets, command_receipts TO ns_report;
  ```
  `campus-report.sql` va `reconnect_watch.py` bunda ham sessiyani `default_transaction_read_only=on` qiladi: yozuv rad etiladi.
- Hub, yuk mashinasi va PC’lar soati `chrony` bilan sinxron. Chegara: eng katta farq 1 ms.
- Talaba PC’larda Windows PowerShell 5.1 (Windows 10/11 da bor). PowerShell 7 o‘rnatish shart emas: `measure-lesson.ps1` 5.1 da ishlaydi va administrator sifatida yurishi kerak (xizmat SYSTEM hisobida).
- Xona UUID si va o‘qituvchi login/paroli. Parol faqat stdin orqali beriladi, faylga yozilmaydi.

### Tayyorlov

1. `fanout` binarini yig‘ing: `go build -o fanout tests/migration/classroom_probe.go`.
2. Xona UUID sini `rooms.txt` ga yozing (bitta qator).
3. Soatni o‘lchang. Raqam qo‘lda yozilmaydi. Har hostda (hub, yuk mashinasi, shlyuz, baza, o‘qituvchi PC) dars oldidan va dars oxirida, har safar alohida `--host` yorlig‘i bilan (`hub-1-start`, `hub-1-end`) va rol bilan (`hub`, `driver`, `gateway`, `db`, `pc`):
   ```sh
   python3 scripts/migration/clock_collect.py collect --host hub-1-start --role hub --out clock-hub-1-start.json
   python3 scripts/migration/clock_collect.py collect --host driver-1-start --role driver --out clock-driver-1-start.json
   ```
   Skript `chronyc tracking` ni o‘qiydi (`--format ntpq` bilan `ntpq -c rv`). Buyruq yo‘q, sinxronlanmagan yoki chiqish tushunarsiz bo‘lsa 2 kodi bilan tugaydi. Fayllarni bir joyga yig‘ib:
   ```sh
   python3 scripts/migration/clock_collect.py merge clock-*.json --out chrony.json
   ```
   `merge` hub va drayver (`fanout` mashinasi) rolidagi fayllarni talab qiladi, aks holda 2 kodi bilan tugaydi. `chrony.json` dagi `maxOffsetMs` 1 dan oshsa, K02 yopilmaydi: avval soatni tuzating.
4. Har PC’da IT o‘z vositasi bilan (GPO yoki qo‘lda, administrator) o‘lchovni ishga tushiradi. Faqat o‘qiydi, dars davomida ishlaydi:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\migration\measure-lesson.ps1 -OutputDirectory C:\f01 -LessonMinutes 60
   ```
   `-ExecutionPolicy Bypass` faqat shu jarayon uchun va faqat IT yurgizganda: skript faqat o‘qiydi (jarayon va xizmat hisoblagichlari), hech narsa o‘zgartirmaydi. Shu sababli NetSchool API uni bajarmaydi va tizim siyosati (`Set-ExecutionPolicy`) o‘zgartirilmaydi.
   U `NetSchoolStudent` (xizmat, SYSTEM) va `NetSchool.Student` (oyna) jarayonlarining CPU o‘rtachasi va p95 sini (butun mashina quvvatiga nisbatan foiz, B03 bilan bir xil), RAM maksimumini va `absentSamples` (jarayon yo‘q edi), `unreadableSamples` (o‘qib bo‘lmadi) sonlarini `lesson-<PC nomi>.json` ga yozadi. Fayl har daqiqada saqlanadi; to‘xtatilsa `complete: false`. Yo‘q yoki o‘qilmagan namuna hech qachon 0 % deb hisoblanmaydi.

### Dars (45–80 daqiqa)

1. Yuk mashinasida heartbeat jurnalini boshlang. Dars boshlanishidan oldin ishga tushiring, dars tugab 10 s o‘tgach to‘xtating:
   ```sh
   python3 scripts/migration/reconnect_watch.py record --rooms rooms.txt --interval 5 --out heartbeats.csv
   ```
2. Oyna boshini yozing: `FROM=$(date -u +%FT%TZ)`.
3. `fanout` darsni ochadi va butun dars davomida bir vaqtda xabar yuboradi. Kirish ma’lumotlari stdin orqali:
   ```sh
   ./fanout fanout < fanout-input.json > sends.csv || { echo "fanout yiqildi: sends.csv yaroqsiz"; rm -f sends.csv; }
   ```
   `set -e` ishlatmang (u interaktiv qobiqni yopib qo‘yadi). `fanout` xato bersa `sends.csv` o‘chiriladi; bo‘sh yoki yarim `sends.csv` bilan hisobotni yurgizmang.
   `fanout-input.json`: `origin`, `ca` (PEM matni), `messages`, `intervalMs`, `text`, `endLessons`, `rooms: [{roomId, username, password}]`. Dars o‘qituvchi oynasidan ochilgan bo‘lsa, xonaga `lessonId` ni ham yozing.
4. Darsda qo‘lda: fayl yuboring, namoyish ruxsatini bering, bitta PC’da yordam so‘rang va qaytaring. Darsni tugating.
5. Oyna oxirini yozing: `TO=$(date -u +%FT%TZ)`. Keyin `reconnect_watch.py` ni to‘xtating (`Ctrl+C`). U `#end` va `#gaps` qatorlarini yozib tugaydi.

### Hisobot

```sh
psql -X -q --csv -v from="$FROM" -v to="$TO" -v rooms="<xona UUID>" -f scripts/migration/campus-report.sql > report.csv
python3 scripts/migration/campus_report.py report.csv --heartbeats heartbeats.csv --sends sends.csv \
  --scope room --clock chrony.json --environment campus --protocol results/<sana>-f01-manual.md \
  --conditions '{"server":{"cores":16,"ramGiB":32},"devices":["PC-01","…","PC-30"]}' \
  --hub <versiya> --student <versiya> --teacher <versiya> --out docs/poc/results/<sana>-f01.json
```

- Natija: `<sana>-f01.json` (K02, K10, K11, K12) va `<sana>-f01-rooms.csv` (xona bo‘yicha n, p95, p99, maks, oxirgi javob, javobsiz va oflayn qurilmalar soni).
- K02 vaqti `fanout` yuborgan paytdan `acknowledged_at` gacha. `--sends` `lab` dan tashqarida majburiy: K10–K12 ham shu jurnal bilan yuborilgan buyruqlar to‘liqligini tasdiqlaydi.
- `campus-report.sql` buyruq berilganda dars a’zosi bo‘lgan, lekin nishoni yaratilmagan qurilmani `missing` qator qiladi (masalan 30 dan 29 tasiga yuborilgan). `campus_report.py` `--sends` bilan faqat `fanout` jurnalidagi buyruqlarning `missing` qatorlarini hisoblaydi: tanlangan qurilmalarga yuborilgan o‘qituvchi buyrug‘i boshqa a’zolarni yo‘qotilgan qilmaydi. Onlayn `missing` a’zo yo‘qotilgan (K10).
- K12 qurilma xonasini heartbeat jurnalidan oladi (`reconnect_watch.py` har qurilmaning xonasini yozadi). Oyna davomida qurilma boshqa xonaga ko‘chirilsa yoki jurnal bilan DB xonasi farq qilsa hisobot 2 kodi bilan tugaydi: ko‘chirishni oyna tashqarisida qiling va qayta yuriting.
- K11 qurilmada necha marta bajarilganini emas, hubga necha yakuniy kvitansiya kelganini (yoki yakundan keyin `acknowledged` kelganini) o‘lchaydi.
- Buyruq paytida oflayn hisoblangan, lekin keyin javob bergan qurilmalar `K10.details.offlineButAnswered` da ko‘rinadi. Ro‘yxat bo‘sh bo‘lmasa jurnal teshigini tekshiring.
- Chiqish fayllaridan biri (`--out` yoki `<out>-rooms.csv`) mavjud bo‘lsa, hech narsa yozilmay 2 kodi bilan tugaydi.
- Onlayn holat heartbeat jurnalidan olinadi, shuning uchun hisobotni dars tugagach istalgan vaqtda chiqarish mumkin.
- Kvitansiyasi yo‘q onlayn PC yo‘qolgan hisoblanadi. Dars boshida oflayn PC alohida (`offlineAtIssue`) sanaladi va maxrajga kirmaydi.

### 2 kodi bilan tugash

Quyidagilarda skript hech narsa yozmaydi va 2 bilan chiqadi: oynada buyruq yo‘q; CSV kesilgan (oxirgi `total` qator mos emas); jurnal oynani qoplamaydi yoki oyna ichida 15 s dan katta uzilish bor; barcha PC oflayn; manfiy kechikish (soat farqi). Sababni tuzatib qayta yuriting. Dalilni «yaxshilash» uchun oynani toraytirmang.

### G to‘lqini bayroqlari

`campus_report.py` `--wave G01..G05 --rooms-file <fayl> [--files-lost N]` ni ham qabul qiladi (G rejasi, `wave-day.sh` chaqiradi). Xonalar ro‘yxati hisobot xonalariga teng bo‘lishi shart, aks holda 2 kodi. Qadamlar `details.wave` da miqyosni yozadi va 100 xonali G05 dan boshqasida `partial` qoladi (to‘lqin miqyosi indeks qatorini yopmaydi). K12 > 0 (`wrong_room`), K11 > 0 (`duplicate_execution`), K10 > 0 (`data_loss`) yoki `--files-lost` > 0 (`file_loss`) bo‘lsa dalil `stop: true` va `stopReasons` bilan yoziladi, stderr da «TARQATISH TO‘XTATILSIN» chiqadi va kod 3 qaytadi. To‘xtatish qarori dalil yozilishiga bog‘liq emas: dalil yozilmasa (masalan yaroqsiz `--clock`) yoki ro‘yxatdagi xonada buyruq bo‘lmasa ham kod 3 qaytadi va `<out>-stop.json` (`netschool-stop/1`, dalil emas) yoziladi; o‘lchanmagan xona to‘xtatish sababi bo‘lmasa kod 2. `--interim` (kun davomidagi tezkor tekshiruv): o‘lchanmagan xonalar ruxsat, natija `netschool-interim/1` (K dalili emas, `results/` ga yozilmaydi), faqat to‘xtatish baholanadi (0 yoki 3). F01 bu bayroqlarsiz yuradi.

### Bayonnoma va yopish

1. [`templates/migration-protocol.md`](templates/migration-protocol.md) dan nusxa oling va `results/<sana>-f01-manual.md` ga to‘ldiring: reliz, qatnashchilar rolda, PC ro‘yxati, soat farqi, yo‘qolgan yoki takroriy amallar.
2. PC’lardan `lesson-*.json` fayllarini yig‘ing. Har PC bo‘yicha CPU o‘rtacha, p95 va RAM maksimumi bayonnomaga jadval bo‘lib kiradi. K08/K09 ni F02/F06 yopadi (`sample_host.py`).
3. Uchta PC va o‘qituvchi PC’sidan NetProbe RTT (yig‘ish va echo server: F04 bo‘limi, 1–2-qadam; mijoz: 4-qadam, `--seconds 60`, `--room` — xona raqami), chrony offsetlari bayonnomaga yoziladi.
4. Bayonnomada `Imzo yoki tasdiq (rol):` qatorini to‘ldiring. Bo‘sh shablon yoki Mac mashqi mezonni yopmaydi.

### D qarori 4 tekshiruvi

30 PC bilan ham xona p95 50 ms dan oshsa, F03 dan oldin barcha buyruq turlari WSS ga o‘tkaziladi (C8 asosida). Qarorni bayonnomaga yozing.

### Mashq (Mac, lab)

Lokal Go hub va 30 ta imzolangan WSS agenti bir to‘liq dars o‘tkazadi (heartbeat, 20 xabar `fanout` orqali, namoyish, yordam, tugatish), keyin hisobot yuradi. Haqiqiy `DeviceHost` D shoxida, shuning uchun agentlar sinov mijozlari. Fayl yuborish bu mashqda yo‘q.

```sh
source ~/.netschool/migration-lab/env.sh
go build -o "$TMPDIR/classroom-probe" tests/migration/classroom_probe.go   # yoki lab konteyneri
MIGRATION_CLASSROOM_PROBE="$TMPDIR/classroom-probe" pnpm vitest run --project migration apps/api/test/migration/f01-rehearsal.e2e.ts
python3 tests/migration/test_reconnect_watch.py && python3 tests/migration/test_campus_report.py
```

Natijaning hammasi `partial` bo‘lishi kerak. `campus-report-scale.e2e.ts` hisobot SQL ini 3 000 qurilma x 20 xabar (60 000 nishon, 120 000 kvitansiya) bazada 30 s ichida yurishini va yozuvni rad etishini tekshiradi (eski variant bu hajmda 60 s dan oshadi).

## F02 · 300 va 1 000 mijoz

Maqsad: hubning outbox navbati, band yadrolari, RAM va tarmoq baytlari mijozlar soni oshganda qanday o‘zgarishini ko‘rish. Ikki bosqich ketma-ket: 300, so‘ng 1 000 mijoz. Har birida 30 daqiqa barqaror yuk va 20 marta xabar. Bu bosqichlar mashq darajasida: ular K08/K09 ni va K10–K12 ni yopmaydi, buni faqat G05 (3 000 PC, 100 xona) yopadi. Hamma natija `--environment staging` va `--stage F02-300` / `F02-1000` bilan yoziladi. `--stage` K08/K09 qadamlarini `partial` da ushlab turadi, `staging` muhiti esa K02, K10–K12 qatorlarini yopolmaydi (ular faqat `campus`). Chegaradan oshgan qadam `failed` ko‘rinadi, `partial` bo‘lib yashirinmaydi.

### Kerak

- Maqsadli server (16 yadro / 32 GB, Linux) va alohida Linux x64 yuk mashinasi (agentlar). Agentlar serverda yurmaydi: yuk mashinasining o‘z CPU si o‘lchovga aralashmasin.
- 30 ta haqiqiy PC ham ulanadi (F01 xonasi). Qolgan qurilmalar yuk generatori agentlari (`scripts/migration/load-agents.mjs`, F03 bo‘limi).
- Hisobot DB roli (F01 dagi `ns_report`) endi `outbox` ni ham o‘qiydi va baza holatini ko‘rishi kerak. Hub egasi bir marta beradi:
  ```sql
  GRANT SELECT ON outbox TO ns_report;
  GRANT pg_read_all_stats TO ns_report;
  ```
  `pg_read_all_stats` siz boshqa sessiyalarning holati va kutish hodisalari yashirin chiqadi (bo‘sh baza bo‘lib ko‘rinadi). `sample_host.py summarize` bunday jurnalni 2 kodi bilan rad etadi.
- Server va yuk mashinasida `python3`, `psql`. Server va PostgreSQL xostida namunalar `sample_host.py record --source proc` bilan yoziladi. LiveKit tugunlari va yuk mashinasi alohida `--host` yorlig‘i bilan alohida yoziladi: ular markaziy serverga qo‘shilmaydi.

### Tayyorlov: `load-seed.mjs`

Bino, xonalar, o‘qituvchilar va enrollment tokenlari bir buyruq bilan **lab** hubga yaratiladi. Skript jonli hubga tushib qolmasligi uchun himoyalangan: `--origin` faqat buyruq qatorida (`NETSCHOOL_HUB_*` o‘qilmaydi), `--lab-hub` majburiy, origin loopback yoki ichki (RFC1918) manzil bo‘lmasa qo‘shimcha `--allow-nonlocal` va baland ogohlantirish kerak. Admin paroli faqat `NETSCHOOL_LOAD_ADMIN_PASSWORD` dan olinadi (egasining jonli `NETSCHOOL_PASSWORD` i ishlatilmaydi). Parollar muhit o‘zgaruvchisida, fayl va buyruq qatorida emas:

```sh
export NETSCHOOL_LOAD_ADMIN_PASSWORD='<lab admin paroli>' NETSCHOOL_TEACHER_PASSWORD='<kamida 12 belgi>'
node scripts/migration/load-seed.mjs --lab-hub --origin https://<lab hub> --ca hub-ca.pem --user <admin> \
  --out ~/seed-300.json --rooms 10 --pcs-per-room 30 --prefix f02
```

300 mijoz uchun 10 xona, 1 000 uchun 34 xona (1 020 agent). Qayta yurgizish xavfsiz: bino, xona va foydalanuvchi nomi bo‘yicha topiladi, tokenlar faqat yetishmagan joyga yaratiladi. Bilish kerak:

- `seed.json` da enrollment tokenlari bor (hubda faqat hash). Fayl `0600` va repodan tashqarida yoziladi (repo ichidagi yo‘l rad etiladi). Tokenlar 24 soatda tugaydi. Fayl yo‘qolsa, hubda kutilayotgan tokenlar qoladi va skript ularni «seed.json da yo‘q» deb to‘xtatadi: ularni panelda bekor qiling.
- O‘qituvchi paroli faylga yozilmaydi. Yangi o‘qituvchining boshlang‘ich paroli tasodifiy, skript uni darhol `NETSCHOOL_TEACHER_PASSWORD` ga almashtiradi (hub aks holda `mustChangePassword` bilan to‘sadi).
- **Hub bitta IP dan daqiqasiga 30 login va 30 claim qabul qiladi.** 34 o‘qituvchini yaratish va `fanout` ning 34 kirishi shu chegaradan oshadi: skript va `fanout` 429 da 61 s kutib qayta urinadi. Kirish xabarlardan oldin bo‘lgani uchun o‘lchovga tegmaydi, lekin tayyorlov bir necha daqiqa oladi.
- Claim ham daqiqasiga 30 ta: 1 000 token claim qilish bir IP dan 34 daqiqadan kam emas. `load-agents.mjs claim` daqiqasiga 28 tadan oshirmaydi; tezroq kerak bo‘lsa bir nechta yuk mashinasi (`--part k/n`) ishlatiladi. Agentlar tayyor bo‘lmaguncha bosqich boshlanmaydi.

**Yig‘ishtirish.** Sinovdan keyin:

```sh
node scripts/migration/load-seed.mjs --lab-hub --origin https://<lab hub> --ca hub-ca.pem --user <admin> --cleanup ~/seed-300.json
```

Bu API orqali faqat shu seed yaratganlarni olib tashlaydi: xonalardagi qurilmalar o‘chiriladi, kutilayotgan tokenlar bekor qilinadi, o‘qituvchilar xonadan olinadi va o‘chiriladi (`disabled`). Seed boshqa hub uchun bo‘lsa yoki nomlar prefiksga mos kelmasa to‘xtaydi. API da bino va xonani o‘chirish yo‘q: `f02` binosi va `f02-rNNN` xonalari bo‘sh qobiq bo‘lib qoladi (zararsiz, keyingi seed ularni qayta ishlatadi). To‘liq o‘chirish faqat **lab bazasida**: lab hubning bazasini tashlab qayta yarating (`DROP DATABASE <lab baza>; CREATE DATABASE <lab baza>;`, so‘ng hubni migratsiya bilan ishga tushiring). Jonli bazada hech qachon. `seed.json` ni ham o‘chiring (tokenlar).

`seed.json` shakli (`netschool-load-seed/1`) `load-agents.mjs claim` kirishi: `origin`, `site{id,name}`, `rooms[]{id, name, teacher{id,username}, claimed, enrollments[]{id, token, expiresAt}}`. Haqiqiy .NET mijozi (`DeviceHost`, D shoxi) bu shoxda yo‘q. D shoxida uning ko‘p agentli rejimi `run --agents N --profile <katalog> --state <katalog>`: oldindan enroll qilingan profillarni talab qiladi, `seed.json` dan claim qilmaydi va buyruqlarni long-poll bilan oladi (WSS emas). F02/F03 shuning uchun `load-agents.mjs` bilan o‘tkaziladi.

### Bosqich (har biri: 300, keyin 1 000)

1. Soat: F01 dagidek `clock_collect.py` (hub va drayver rollari bilan). Bosqich boshida va oxirida.
2. Serverda namunalarni boshlang (bosqichdan oldin, bosqich tugab 10 s o‘tgach to‘xtating):
   ```sh
   python3 scripts/migration/sample_host.py record --source proc --interval 1 --host hub-1 --out f02-300-host.csv
   python3 scripts/migration/sample_host.py record --source pg --interval 1 --host pg-1 --out f02-300-pg.csv
   python3 scripts/migration/reconnect_watch.py record --all --interval 5 --out f02-300-heartbeats.csv
   ```
   Har LiveKit tuguni va yuk mashinasida ham `--source proc --host <nom>` alohida. `proc` butun xostni o‘lchaydi (CPU, band yadro, RAM, NIC). `ps:<pid>` va `docker:<nom>` bitta jarayonni o‘lchaydi: ular faqat mashq (lab) uchun, `lab` dan tashqarida rad etiladi.
3. Agentlar ulangach, bosqich oynasini yozing (`FROM=$(date -u +%FT%TZ)`) va 30 daqiqa barqaror yuk bering. Shu vaqt ichida `fanout` bilan 20 marta xabar yuboring (F01 dagi kirish, barcha xonalar). Oyna oxiri `TO`.
4. Yig‘uvchilarni to‘xtating, hisobotlarni yurgizing:
   ```sh
   psql -X -q --csv -v from="$FROM" -v to="$TO" -f scripts/migration/campus-report.sql > f02-300-report.csv
   python3 scripts/migration/campus_report.py f02-300-report.csv --heartbeats f02-300-heartbeats.csv --sends sends.csv \
     --scope room --clock chrony.json --environment staging --protocol results/<sana>-f02-manual.md \
     --conditions '{"hosts":["hub-1","load-1"]}' --hub <v> --student <v> --teacher <v> --out <katalog>/<sana>-f02-300-campus.json
   python3 scripts/migration/sample_host.py summarize f02-300-host.csv f02-300-pg.csv --server hub-1 --central \
     --from "$FROM" --to "$TO" --stage F02-300 --environment staging --protocol results/<sana>-f02-manual.md \
     --conditions '{"hosts":["hub-1","load-1"]}' --clock chrony.json --hub <v> --student <v> --teacher <v> \
     --out <katalog>/<sana>-f02-300-host.json
   ```
5. Natijada bosqich uchun yoziladiganlar: outbox chuqurligi va eng eski yosh (`details.pg`), band yadrolar (`busyCoresMax`, `busyCoresP95`), RAM (`memMax`), NIC baytlari (`nicRxBytes`, `nicTxBytes` bosqich oynasida o‘sish), xabar p95 (K02 `details.rooms`), K10–K12. Har LiveKit tuguni `details.servers[]` da `central: false` bilan alohida turadi.

`--server` markaziy hub xostining `record --host` nomi. `--central` faqat `proc` (butun xost) namunalari bilan ishlaydi: yadro va RAM `#start` o‘lchovidan olinadi (MemTotal butun GiB ga yuqoriga yaxlitlanadi), qo‘lda yozilgan `conditions.server` rad etiladi. «16 yadro» sharti uchun yadro soni **mantiqiy CPU** (giperpoto‘k bilan, `nproc`) hisoblanadi: 8 fizik yadro / 16 oqim 16 deb yoziladi. Dalil bayonnomasida buni aytib o‘ting.

**`--stage` shartnomasi.** `summarize --stage <yorliq>` qadamlarni `partial` ushlaydi va yorliqni `details.stage` ga yozadi. `--stage` siz yozilgan K08/K09 to‘liq kampus (G05) deb o‘qiladi va chegaradan oshmasa `passed` bo‘ladi. Shuning uchun F02 bosqichlari va G01–G04 to‘lqinlari (to‘liq emas) `--stage` ni **majburan** berishi kerak (`wave-day.sh` G04 da `--stage <G0n>` ni uzatishi shart; faqat to‘liq 100 xonali G05 `--stage` siz yuradi).

### 2 kodi bilan tugash (`sample_host.py summarize`)

Hech narsa yozilmaydi: namunalar orasida 3 interval yoki 5 s dan katta uzilish (jarayon yo‘q, `psql` yiqildi: bu hech qachon 0 % emas); `#end` yo‘q (jurnal kesilgan); jurnal bosqich oynasini (`--from`/`--to`) qoplamaydi; bo‘sh yoki namunasiz fayl; ikki fayl bir xil host uchun; `--server` nomi fayllarda yo‘q; `lab` dan tashqarida `proc` bo‘lmagan manba; NIC hisoblagichi kamaygan; baza sessiyalari yashirin (`pg_read_all_stats` yo‘q); `--central` ni `proc` bo‘lmagan manba bilan berish; `--central` siz yoki o‘lchovga teng bo‘lmagan `conditions.server`. Sababni tuzatib qayta yurgizing, oynani toraytirmang.

### Mashq (Mac, lab)

Lokal Go hub, PostgreSQL 17 lab, `load-seed.mjs` (10 xona, 300 token, bitta haqiqiy claim), 300 imzolangan WSS agenti (qolgan qurilmalar bazaga yozilgan), `fanout` (har xonada 20 xabar) va `sample_host.py` (`ps:<hub pid>` va `pg`). `F02_ROOMS=34` bilan 1 020 agent (quyidagi holatga qarang: Mac’da tugamagan).

```sh
source ~/.netschool/migration-lab/env.sh
MIGRATION_CLASSROOM_PROBE="$TMPDIR/classroom-probe" \
  pnpm vitest run --project migration apps/api/test/migration/f02-rehearsal.e2e.ts
python3 tests/migration/test_sample_host.py
pnpm vitest run --project unit scripts/migration/test/load-seed.test.ts
```

Natija `lab`: hamma qadam `partial`, fayllar standart `~/.netschool/migration-lab/evidence/f02/f02-<n>-<vaqt>-{campus,host}.json` (`F02_EVIDENCE_DIR` bilan almashtiriladi), `docs/poc/results/` ga tushmaydi. Mashq hub, baza, agentlar va drayver bitta mashinada ishlaydi, hubda fon ishchilari yoqilmagan (shuning uchun outbox ishlanmaydi va chuqurligi o‘sadi), shuning uchun raqamlar maqsadli serverga ko‘chmaydi. Mashq faqat yig‘uvchilarning ishlashini va 2 kodi qoidalarini tekshiradi.

**1 000 mijoz Mac’da: tugamagan (ochiq).** 1 020 agent (`F02_ROOMS=34`) ikki marta yurgizildi, ikkalasida ham hamma kvitansiya kelmadi va dalil yozilmadi: 240 s da 18 915 / 20 400 (~79 kvitansiya/s), 375 s da (vaqt chegarasi 120 s + 0,25 s x agent) 16 303 / 20 400 (~43/s). Sabab isbotlanmagan: bitta Node jarayoni ~40 000 imzolangan so‘rovni yuboradi, shuning uchun bu agent mashinasining (harness) chegarasi bo‘lishi mumkin, hubning yo‘qotishi emas, lekin hub ham yetib bormagan bo‘lishi mumkin. Natijani muvaffaqiyat deb o‘qimang. 1 000 bosqichi alohida Linux x64 yuk mashinasida va `load-agents.mjs` agentlari bilan o‘tkaziladi (S2). Mac’da 300 bosqichi tugaydi (10 xona, 6 000 nishon, K10 = K11 = K12 = 0).

## F03 · 3 000 virtual mijoz, 1, 2 va 4 shlyuz

Maqsad: bir xil yukda 1, 2 va 4 Go shlyuzini solishtirish. Har topologiyada K02 (3 000 ulangan, 30 oluvchi), K03 (100 xona), server CPU va RAM, PostgreSQL navbati yoziladi va K03 tarmog‘i bo‘yicha qarorga dalil yig‘iladi. Muhit `staging`: F03 hech bir mezon qatorini yopmaydi (K02, K03, K08, K09 ni G05 yopadi).

### Asboblar

| Fayl | Vazifasi |
| --- | --- |
| `scripts/migration/gateways/run.sh N` | N ta Go shlyuzi va HAProxy (`haproxy.cfg.tmpl`): TLS ochib tekshirilgan TLS bilan qayta shifrlaydi, miniatura yo‘llari doim 1-shlyuzga (2-shlyuz sovuq zaxira), qolgani `leastconn`. `HUB_WORKERS_OWNER=go` (fon ishini qulf olgan bitta shlyuz bajaradi). Bitta jarayon o‘lsa hammasi to‘xtaydi |
| `scripts/migration/load-agents.mjs claim` / `run` | Yuk generatori: tokenlarni claim qiladi; har agent heartbeat, WSS xabar soketi va kvitansiyalar. Kadr vaqtini `--frames` ga yozadi |
| `tests/migration/classroom_probe.go fanout` | O‘qituvchilar: darsni ochadi, hamma xonada bir vaqtda xabar yuboradi, `sends.csv` |
| `scripts/migration/campus_report.py --frames --expect-targets` | K02/K03, K10–K12 va `details.split`: HTTP 202, qurilmadagi kadr va bazadagi ACK p95; nishon soni mos kelmasa, oflayn yoki kadrsiz nishon bo‘lsa dalil yozilmaydi |
| `scripts/migration/profile-capture.sh` | Har shlyuzdan CPU profili (Go pprof) va shu oynadagi `pg_stat_statements` o‘sishi |

Generator haqiqiy .NET mijozi emas: long-poll, miniatura, ekran uzatish va yozuv yuki yo‘q. Bayonnomada shuni yozing.

### Shu shoxdagi hub haqida (birlashgan shoxda qayta tekshiring)

Asbob C bosqichidan quyidagilarni kutadi: bir nechta shlyuzda WSS egaligi (`ns_message_sessions`), `HUB_WORKERS_OWNER`, ingress manziliga teng `PUBLIC_ORIGIN`, miniatura mahkamlash qoidasi, login, dars, buyruq va enrollment yo‘llari Go’da. Bu shoxda yetishmaydi: birinchi adminni yaratish faqat NestJS CLI’da; Go’da hali hamma fon ishi yo‘q (`apps/hub-go/README.md`); `HUB_PPROF_ADDR` shu shoxda qo‘shilgan, boshqa shoxdagi hub binarida birlashtirilguncha bo‘lmaydi.

### Kerak

- Server (16 yadro / 32 GB, Linux): hub binari (birlashgan shoxdan, linux/amd64), HAProxy (sinalgan versiya 3.5.0), `curl`, `psql`, `python3`, `chrony`.
- PostgreSQL 17 (faqat lab yoki staging bazasi):
  - `shared_preload_libraries=pg_stat_statements` (yoqish uchun PostgreSQL qayta ishga tushadi), bazada `CREATE EXTENSION pg_stat_statements;`, profil roliga `GRANT pg_read_all_stats`;
  - `max_connections` kamida 150: har shlyuz 16 tagacha pool va bitta `LISTEN` ulanishi ochadi (4 shlyuz ≈ 70), ustiga yig‘uvchilar.
- Yuk mashinasi (alohida, Linux x64, kerak bo‘lsa ikkita): repo, Node 24, `pnpm install`, `fanout` binari, `chrony`, `ulimit -n` kamida 20000 (agentga 2 ulanish).
- Sertifikat `PUBLIC_ORIGIN` dagi DNS nomiga. TLS tekshiruvi o‘chirilmaydi: hamma joyda CA fayl beriladi.

### Tayyorlov (bir marta)

1. Bazani migratsiya qiling (birinchi ishga tushirishda `HUB_MIGRATE=1 HUB_MIGRATIONS_DIR=apps/api/drizzle`) va adminni yarating: `node apps/api/dist/cli.mjs bootstrap --org <nom> --site <nom> --admin <login>`, so‘ng parolni almashtiring.
2. Serverda ingressni bitta shlyuz bilan ishga tushiring:
   ```sh
   export HUB_BINARY=/opt/netschool/hub DATABASE_URL='postgres://…?sslmode=verify-full' PGSSLROOTCERT=pg-ca.pem
   export TLS_CERT_FILE=hub.pem TLS_KEY_FILE=hub.key TLS_CA_FILE=hub-ca.pem
   export PUBLIC_ORIGIN=https://hub.lab:8443 GATEWAY_BIND=0.0.0.0:8443 GATEWAY_PPROF_BASE_PORT=6061
   scripts/migration/gateways/run.sh 1     # `tayyor: …` qatorini kuting
   ```
   Shlyuzlar `127.0.0.1:9443+` da, profil `127.0.0.1:6061+` da turadi; tashqariga faqat HAProxy porti.
3. 100 xona, 3 000 token. `load-seed.mjs` himoyalari va parol o‘zgaruvchilari (`NETSCHOOL_LOAD_ADMIN_PASSWORD`, `NETSCHOOL_TEACHER_PASSWORD`) F02 bo‘limida; DNS nomli manzilga `--allow-nonlocal` kerak:
   ```sh
   node scripts/migration/load-seed.mjs --lab-hub --allow-nonlocal --origin https://hub.lab:8443 --ca hub-ca.pem \
     --user <admin> --out ~/seed-3000.json --rooms 100 --pcs-per-room 30 --prefix f03
   ```
4. Claim (bir marta; shu `fleet` uchala topologiyada ishlatiladi):
   ```sh
   node scripts/migration/load-agents.mjs claim --lab-hub --allow-nonlocal --origin https://hub.lab:8443 --ca hub-ca.pem \
     --seed ~/seed-3000.json --fleet ~/fleet-3000.jsonl
   ```
   Bitta IP dan ≈ 107 daqiqa (28 ta/daqiqa). Ikki mashinada: ikkalasiga `seed-3000.json` ni xavfsiz nusxalang va `--part 1/2`, `--part 2/2` bilan yuriting (≈ 54 daqiqa). Tokenlar 24 soatda tugaydi. `fleet` faylida qurilma kalitlari bor: `0600`, repodan tashqarida, sinovdan keyin o‘chiriladi. Uzilsa qayta yurgizing: claim qilinganlari o‘tkazib yuboriladi.

### Har topologiya: 1, so‘ng 2, so‘ng 4

Har terminalda (server, drayver, yuk mashinasi) avval `export N=1` (keyingi topologiyalarda `2`, `4`): fayl nomlari shundan.

1. Ingressni qayta ishga tushiring (`Ctrl+C`, `run.sh N`). Baza va `fleet` o‘sha.
2. Soat: F01 dagidek `clock_collect.py` (hub, drayver, har yuk mashinasi), boshida va oxirida.
3. Namunalar (har biri o‘z terminalida; yuk mashinasi ham o‘lchanadi — u tiqilsa raqamlar hubniki emas):
   ```sh
   python3 scripts/migration/sample_host.py record --source proc --interval 1 --host hub-1 --out f03-${N}gw-host.csv    # server
   python3 scripts/migration/sample_host.py record --source pg --interval 1 --host pg-1 --out f03-${N}gw-pg.csv        # PostgreSQL xosti
   python3 scripts/migration/sample_host.py record --source proc --interval 1 --host load-1 --out f03-${N}gw-load.csv  # yuk mashinasi
   python3 scripts/migration/reconnect_watch.py record --all --interval 5 --out f03-${N}gw-heartbeats.csv
   ```
4. Agentlar (yuk mashinasida, butun topologiya davomida ishlaydi):
   ```sh
   ulimit -n 20000
   node scripts/migration/load-agents.mjs run --lab-hub --allow-nonlocal --origin https://hub.lab:8443 --ca hub-ca.pem \
     --fleet ~/fleet-3000.jsonl --frames f03-${N}gw-frames.csv; echo $? > f03-${N}gw-agents.exit
   ```
   Chiqish kodi faqat hamma agent to‘xtatish paytida onlayn bo‘lsa `0` (aks holda 8-qadam dalil yozmaydi). `echo` shu qatorda qolsin.
   `ready {"devices":3000}` qatorini kuting. Har 10 s stderr’da: onlayn soni, kadrlar, kvitansiya va heartbeat xatolari, qayta ulanishlar va xatolarning turi (`errors`, masalan `receipt:409 cancelled`). Bu sonlarni bayonnomaga yozing: yuk ostida soket mijoz tomonida xato chiqmasdan yopilishi mumkin (mijoz qayta ulanadi); sababi (hub yoki HAProxy) hali aniqlanmagan, yopilish kodlari `closes` da. Taqsimotni tekshiring (N qator, jami 3 000):
   ```sh
   psql -XAtc "select json_agg(n order by gateway_id) from (select gateway_id, count(*) as n from ns_message_sessions group by 1) s" | tee f03-${N}gw-sessions.json
   ```
   Shu fayl dalildagi `sessionsPerGateway` bo‘ladi (agentlar to‘xtagach jadval bo‘shaydi).
5. `fanout` kirishlari (bir marta, drayverda; `seed-3000.json` va `NETSCHOOL_TEACHER_PASSWORD` dan; fayllarda parol bor, sinovdan keyin o‘chiring):
   ```sh
   python3 - <<'PY'
   import json, os
   home = os.path.expanduser('~')
   seed = json.load(open(f'{home}/seed-3000.json'))
   rooms = [{'roomId': r['id'], 'username': r['teacher']['username'], 'password': os.environ['NETSCHOOL_TEACHER_PASSWORD']} for r in seed['rooms']]
   for name, selected in (('k02', rooms[:1]), ('k03', rooms)):
       data = {'origin': seed['origin'], 'ca': open('hub-ca.pem').read(), 'messages': 20, 'intervalMs': 1000,
               'text': f'F03 {name}', 'endLessons': True, 'rooms': selected}
       with open(os.open(f'{home}/fanout-{name}.json', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as out:
           json.dump(data, out)
   PY
   ```
   Har bosqich oldidan outbox bo‘sh bo‘lsin (bir bazada oldingi navbat natijani buzadi): `psql -Atc "select count(*) from outbox where processed_at is null and attempts < 10"` `0` qaytargunicha kuting; bosqichdan keyin necha soniyada bo‘shaganini bayonnomaga yozing.
6. **K02** (drayverda; bitta xona, 30 oluvchi):
   ```sh
   K02_FROM=$(date -u +%FT%TZ)
   ./fanout fanout < ~/fanout-k02.json > sends-k02.csv || { echo "fanout yiqildi: sends-k02.csv yaroqsiz"; rm -f sends-k02.csv; }
   K02_TO=$(date -u +%FT%TZ)
   ```
   Dars tugashi yakunlanmagan nishonlarni bekor qiladi, shuning uchun `fanout` darsni tugatishdan oldin har xonaning oxirgi buyrug‘i yakunlanishini o‘zi kutadi (ko‘pi bilan 90 s); binarni shu repodan qayta yig‘ing.
7. **K03** (drayverda; 100 xona). Profil `fanout` «yuborish boshlandi» deb yozgandagina boshlanadi: undan oldin 100 o‘qituvchi kirishi bor (bitta IP dan daqiqasiga 30 tadan, har shlyuzda — `fanout` 429 da o‘zi kutadi), 1, 2 va 4 shlyuzda bu kutish har xil. `HUB_REPO` — serverdagi repo katalogi. SSH sessiyasida `PG*` muhiti yo‘q: serverda `~/f03-pg.env` (0600) `profile-capture.sh` ulanadigan `export PGHOST=… PGUSER=… PGSSLMODE=verify-full …` qatorlarini tutadi.
   ```sh
   K03_FROM=$(date -u +%FT%TZ)
   ./fanout fanout < ~/fanout-k03.json > sends-k03.csv 2> fanout-k03.log &
   FANOUT=$!
   until grep -qs 'yuborish boshlandi' fanout-k03.log || ! kill -0 $FANOUT 2>/dev/null; do sleep 0.2; done
   URLS=$(seq -f 'http://127.0.0.1:%g' 6061 $((6060 + N)) | paste -sd' ' -)
   grep -qs 'yuborish boshlandi' fanout-k03.log && ssh -n hub-1 "cd ${HUB_REPO:-net-school} && . ~/f03-pg.env && PROFILE_SECONDS=20 scripts/migration/profile-capture.sh ~/f03-${N}gw-profile $URLS" || echo "PROFIL OLINMADI: sababi yuqorida; profil kerak bo‘lsa shu topologiyani takrorlang"
   wait $FANOUT || { echo "fanout yiqildi: sends-k03.csv yaroqsiz"; rm -f sends-k03.csv; }
   cat fanout-k03.log
   K03_TO=$(date -u +%FT%TZ)
   ```
   `PROFILE_SECONDS=20` yuborish davrini (20 xabar, orasi 1 s) oladi; undan keyingi kvitansiya va outbox bo‘shashi profilga kirmaydi. Serverga SSH bo‘lmasa, qator chiqishi bilan shu buyruqni serverda qo‘lda bering.
8. Yig‘uvchilarni va agentlarni to‘xtating (`Ctrl+C`), hamma faylni (`f03-${N}gw-*`, `sends-*.csv`, `chrony.json`) shu shell turgan katalogga yig‘ing va hisobot chiqaring. Blok birinchi xatoda to‘xtaydi: generator `0` bilan tugamagan, nishon soni 600 (K02) yoki 60 000 (K03) emas, oflayn qurilma yoki kelmagan kadr bo‘lsa dalil yozilmaydi va bu yurish solishtirilmaydi (topologiya qaytadan o‘tkaziladi). Takrorlashdan oldin shu topologiyaning fayllarini (`<katalog>/<sana>-f03-${N}gw-*`, `f03-${N}gw-*`, serverdagi profil katalogi) o‘chiring yoki boshqa joyga oling: asboblar mavjud faylni ustidan yozmaydi, K03 rad etilsa K02 dalili qolgan bo‘ladi va u solishtirilmaydi.
   ```sh
   (
   set -eu
   [ "$(cat f03-${N}gw-agents.exit)" = 0 ] || { echo "generator 0 bilan tugamagan (qurilma yo‘qolgan yoki xato): yurish yaroqsiz"; exit 1; }
   REL=(--hub <v> --student <v> --teacher <v>)
   COND="{\"gateways\":$N,\"sessionsPerGateway\":$(cat f03-${N}gw-sessions.json),\"hosts\":[\"hub-1\",\"load-1\"]}"
   report() {  # $1 bosqich, $2 --scope, $3 FROM, $4 TO, $5 nishon soni
     psql -X -q --csv -v from="$3" -v to="$4" -f scripts/migration/campus-report.sql > f03-${N}gw-$1.csv
     python3 scripts/migration/campus_report.py f03-${N}gw-$1.csv --heartbeats f03-${N}gw-heartbeats.csv --sends sends-$1.csv \
       --frames f03-${N}gw-frames.csv --expect-targets $5 --scope $2 --clock chrony.json --environment staging \
       --protocol results/<sana>-f03-manual.md --conditions "$COND" "${REL[@]}" --out <katalog>/<sana>-f03-${N}gw-$1.json
   }
   report k02 room "$K02_FROM" "$K02_TO" 600
   report k03 campus "$K03_FROM" "$K03_TO" 60000
   # CPU oynasi 1, 2 va 4 shlyuzda bir xil: K03 ning birinchi yuborishidan oxirgi ACK gacha.
   window() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["steps"][0]["details"]["split"]["window"][sys.argv[2]])' <katalog>/<sana>-f03-${N}gw-k03.json "$1"; }
   python3 scripts/migration/sample_host.py summarize f03-${N}gw-host.csv f03-${N}gw-load.csv f03-${N}gw-pg.csv --server hub-1 --central \
     --from "$(window from)" --to "$(window to)" --stage F03-${N}gw --environment staging --protocol results/<sana>-f03-manual.md \
     --conditions "$COND" --clock chrony.json "${REL[@]}" --out <katalog>/<sana>-f03-${N}gw-host.json
   )
   ```
   Ikki yuk mashinasi bo‘lsa `--frames` ikki marta beriladi, `load-2` namunasi va `hosts` ham qo‘shiladi.

### Solishtirish jadvali (bayonnomaga)

Faqat 8-qadam to‘liq o‘tgan yurishlar yoziladi. Nishon, `offlineAtIssue` (kampus dalili izohida) va `framesMissing` (`details.split`) shartlarini kod tekshiradi; K10–K12 — natija, qiymati dalildan ko‘chiriladi.

| Shlyuz | K02 nishon / kuzatilgan | K03 nishon / kuzatilgan | offlineAtIssue | framesMissing | K10 | K11 | K12 | K02 p95 | K03 p95 | HTTP 202 p95 | Kadr p95 | ACK p95 | CPU p95 (hub-1 / load-1) | RAM maks | Outbox maks | Sessiyalar | Xatolar |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | | | | | | | | | | | | | | | | | |
| 2 | | | | | | | | | | | | | | | | | |
| 4 | | | | | | | | | | | | | | | | | |

### K03 tarmog‘i (qaror egasida)

K03 chegarasi: p95 ≤ 250 ms. B01 mashqida (Mac, 100 xona) p95 2,8–3,3 s edi (E–H rejasi). C08 dan keyin Nest’siz Go bilan maqsadli serverda qayta o‘lchanadi. p95 > 250 ms bo‘lsa, `profile-capture.sh` natijasi (CPU profili va `pg-statements.csv`) bilan egasiga variantlar beriladi:

- (a) barcha buyruq turlarini WSS orqali yuborish (D qarori 4);
- (b) nishonlarni partiya bilan yozish;
- (c) o‘qituvchi API’sini alohida jarayonga ajratish.

Tanlangan o‘zgarishdan keyin F03 qayta o‘lchanadi. Qayta o‘lchov o‘tmaguncha `gate F07` yopilmaydi.

### Mashq (Mac, lab)

`f03-gateways.e2e.ts` bitta mashinada uchala topologiyani o‘zi yuritadi: `run.sh`, `load-seed.mjs`, 30 ta haqiqiy claim (qolgan qurilmalar bazaga yoziladi), `load-agents.mjs run`, `fanout` (K02 va K03), yig‘uvchilar (generator ham `load-1` sifatida o‘lchanadi) va `profile-capture.sh` («yuborish boshlandi» qatoridan). Standart holatda har topologiyada 30 agent (smoke).

```sh
source ~/.netschool/migration-lab/env.sh            # TEST_DATABASE_URL, MIGRATION_HAPROXY
MIGRATION_GO_HUB=<hub binari> MIGRATION_CLASSROOM_PROBE=<fanout binari> \
  pnpm vitest run --project migration apps/api/test/migration/f03-gateways.e2e.ts
# 600 agent: F03_ROOMS=20 F03_MESSAGES=10
```

`pg_stat_statements` yuklanmagan PostgreSQL’da mashq faqat `profile-capture.sh` ning 2 kodi bilan rad etishini tekshiradi. Natijalar `lab` va `partial`, standart `~/.netschool/migration-lab/evidence/f03/`. Mashq faqat asbob ishlashini ko‘rsatadi: hub, baza, HAProxy, generator va drayver bitta Mac’da, shuning uchun uning kechikish, CPU va RAM raqamlari topologiyalarni solishtirmaydi va mezon dalili emas. **3 000 agentlik F03 hali yurgizilmagan.**

## F04 · 100 namoyish

Maqsad: 99 ta virtual xona LiveKit’ni yuklaydi, 1 ta haqiqiy xonada 30 PC namoyishni ko‘radi. Yoziladi: birinchi kadr, ekran kechikishi (K04), LAN RTT (K01), paket yo‘qotish (K07), tarmoq yuki. Muhit `staging`: F04 hech bir mezon qatorini yopmaydi (ularni G05 `campus` da yopadi).

### Boshlashdan oldin (bajarilmasa 99 xonaga o‘tmang)

- **SFU media portlari.** Hub mediani 16 ta UDP mux portdan (`rtc.udp_port: 7882-7897`, `infra/compose/compose.media.yaml`) beradi; LiveKit ulardan ko‘pi bilan hub vCPU soni qadarini ochadi (hub vCPU sonini bayonnomaga yozing). `7882–7897/udp` hubda va maktab tarmog‘ida **joylashtirishdan oldin** ochiq bo‘lsin (`infra/compose/README.md`). `rtc.port_range_start`/`port_range_end` qo‘shilsa `udp_port` ishlamaydi. Mac mashqida o‘lchangan (Docker VM 12 CPU / 8 GB; SFU 8 CPU, yuk generatori 10 CPU; 30 tomoshabin/xona, 3,1 Mbit/s, 10 s): 3, 5, 6, 8, 10 xona yo‘qotishsiz; SFU 4 CPU’ga cheklanganda (4 port) 5 va 8 xona ham yo‘qotishsiz. 12 xona chegarada: uch yurishdan birida eng yomon xonada 0,713 % kadr yo‘qoldi (yo‘qotish yuk generatorida edi: uning `RcvbufErrors` farqi 309), kanal p95 280–948 ms (port oralig‘i bilan nazoratda 73–78 ms; sababi ajratilmagan). 14 xona o‘lchanmadi (yuk generatori xotirasi yetmadi). Haqiqiy hubda va 99 xonada sinalmagan.
- **Tarmoq.** Har xona ≈ 3 Mbit/s × 30 = 90 Mbit/s SFU chiqishi; 100 xona ≈ 9 Gbit/s (yuk generatori 720p/15 beradi). Veb-paneldan nashr 4 Mbit/s gacha: xonasiga ≈ 120 Mbit/s, 100 xona ≈ 12 Gbit/s. SFU tugunining NIC’i shunga yetishi kerak. Yetmasa xonalar sonini kamaytiring va bayonnomaga yozing.
- **Yuk mashinalari.** Linux x64, Docker, bash, shu repo, internet (birinchi yurishda image va Go modullari yuklanadi). Har xonaga ≈ 1 yadro va 0,5 GiB RAM (Mac Docker’da o‘lchangan: 4 xona 3,7 yadro, 1,8 GiB). 99 xona uchun bir nechta mashina kerak; xona nomlari UUID, mashinalar to‘qnashmaydi.
- Yuk mashinasining CPU si 80 % dan oshsa, «kanal p95» SFU’niki emas, yuk mashinasiniki: mashina qo‘shing (mashqda 4 xona 1,2 s gacha chiqqan; o‘shanda SFU ham bitta media portida edi, shuning uchun bu kechikishni faqat yuk mashinasi yadrosiga yozib bo‘lmaydi).
- Vaqt: hubda jonli dars yo‘q. Yuk darslarga xalaqit beradi.

### 1. NetProbe: yig‘ish va tekshirish

.NET 10 SDK bor mashinada, repo ildizida:

```sh
dotnet publish tests/migration/NetProbe -c Release -r win-x64 -o tests/migration/NetProbe/bin/win
dotnet publish tests/migration/NetProbe -c Release -r linux-x64 -o tests/migration/NetProbe/bin/linux
./tests/migration/NetProbe/bin/linux/NetProbe --self-test
```

Oxirgi buyruq Linux’da yuriladi va `self-test: o'tdi` bilan tugaydi. `bin/win/NetProbe.exe` (bitta fayl) PC’larga IT vositasi bilan (GPO yoki qo‘lda) nusxalanadi; birinchi PC’da `.\NetProbe.exe --self-test`.

### 2. Echo server (SFU hostida)

`bin/linux/NetProbe` ni SFU hostiga nusxalang va sinov davomida ishlatib turing:

```sh
./NetProbe --echo :7999
```

UDP 7999 ni IT faqat sinov vaqtida ochadi va keyin yopadi. Server faqat NetProbe paketiga o‘sha o‘lchamda javob beradi.

### 3. Virtual xonalar (har yuk mashinasida)

Repo ildizida, bash. Avval o‘z qiymatlaringizni yozing. `HUB` — hubning `PUBLIC_ORIGIN` idagi host va port; `hub-ca.pem` — hub CA fayli (quyidagi `scp`; TLS tekshiruvi o‘chirilmaydi). LiveKit’ning boshqaruv porti (7880) tashqariga ochilmagan, shuning uchun SSH tunnel kerak:

```sh
export HUB=hub.school.lan:8443 HUB_SSH=admin@hub.school.lan HUB_REPO=/opt/net-school ROOMS=12
LK_IP=$(ssh "$HUB_SSH" "cd $HUB_REPO/infra/compose && docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \$(docker compose ps -q livekit)")
ssh -f -N -M -S ~/.ssh/f04 -o ExitOnForwardFailure=yes -L "127.0.0.1:7880:$LK_IP:7880" "$HUB_SSH"
```

`ROOMS` — shu mashinaga to‘g‘ri keladigan xona soni (yuqoridagi yadro va RAM hisobi). Hamma mashinalardagi yig‘indi 99. Kalit va sir hubning `infra/compose/.env` faylida; sir ekranga va buyruq tarixiga yozilmaydi:

```sh
scp "$HUB_SSH:$HUB_REPO/infra/compose/secrets/hub-ca.pem" hub-ca.pem
export LIVEKIT_API_KEY=$(ssh "$HUB_SSH" "grep '^LIVEKIT_API_KEY=' $HUB_REPO/infra/compose/.env | cut -d= -f2-")
export LIVEKIT_API_SECRET=$(ssh "$HUB_SSH" "grep '^LIVEKIT_API_SECRET=' $HUB_REPO/infra/compose/.env | cut -d= -f2-")
```

Yurish hukmi. Shu funksiyani bir marta kiriting: quyidagi ikkala yurish uni o‘z logi bilan chaqiradi.

```sh
hukm() {
  if grep -q "JAMI: kadr olgan" "$1" && ! grep -qE "olmagan tomoshabinlar|oqimida kadr yoki tartib|umumiy AU olishi|ushlay olmadi|kadr uzatilmadi|nashr kanali yopildi|muddati tugadi|ortiqcha ma'lumot|xatosiz chiqqan" "$1"; then
    echo "yuk yaroqli"
  else
    echo "YUK YAROQSIZ"
  fi
}
```

Avval bitta mashinada qisqa sinov yurishi; oxirida `yuk yaroqli` chiqmasa davom etmang:

```sh
./native/media/test-interop.sh --classroom --rooms 1 --seconds 30 --url "wss://$HUB" --ca hub-ca.pem \
  --admin-url http://127.0.0.1:7880 --lab-hub 2>&1 | tee f04-trial.log; echo "kod=${PIPESTATUS[0]}"; hukm f04-trial.log
```

Yuk (20 daqiqa):

```sh
./native/media/test-interop.sh --classroom --rooms "$ROOMS" --seconds 1200 --url "wss://$HUB" --ca hub-ca.pem \
  --admin-url http://127.0.0.1:7880 --lab-hub 2>&1 | tee f04-load.log; echo "kod=${PIPESTATUS[0]}"; hukm f04-load.log
```

- Har mashinada `barcha N xona yuklandi` qatori chiqqach 4- va 5-qadamlarni boshlang. NetProbe hamma PC’da shu paytdan 8 daqiqa ichida boshlanishi shart: 10 daqiqalik o‘lchov yuk va namoyish tugashidan oldin yakunlansin.
- `kod=0`: hamma tomoshabin kadr oldi, boshlanishdan keyin yo‘qotish yo‘q, nashr 15 kadr/s ni ushladi. `kod=2`: argument yoki muhit xatosi. `kod=1`: log’da sababi bor (xona va tomoshabin ID si); yurish hisobga o‘tish-o‘tmasligini `hukm` aytadi (yurish oxirida chiqadi).
- `yuk yaroqli`: `kod=1` faqat boshlanishdan keyingi yo‘qotishdan (yoki sinov xonasi o‘chirilmaganidan) bo‘lsa ham yurish hisobga o‘tadi, o‘lchovlar davom etadi. `JAMI` qatorini (birinchi kadr p95, kanal p95, yo‘qotish — eng yomon xona) va `boshlanishdan keyin … AU yo'qoldi` qatorlarini bayonnomaga yozing, log’ni saqlang. Yuk mashinasining CPU si 80 % dan oshgan bo‘lsa, bu yo‘qotishni ham SFU natijasi deb yozmang.
- `YUK YAROQSIZ`: yuk to‘liq bo‘lmagan — `JAMI` qatori yo‘q (xona ulanmadi, muddat tugadi, sinov uzildi), tomoshabin birorta kadr olmadi, kadr yoki tartib xatosi bor, nashr 15 kadr/s ni ushlamadi yoki media jarayoni yiqildi. Shu yurish paytidagi NetProbe, K04 va xost o‘lchovlari hisobga o‘tmaydi: sababni tuzatib, hammasini qaytadan yurgizing.
- Yuk hukmi 20 daqiqa tugagach chiqadi: 4- va 5-qadamlarni kutmasdan o‘tkazing, ular hisobga o‘tishi shu hukmga bog‘liq.
- Tugagach tunnelni yoping: `ssh -S ~/.ssh/f04 -O exit "$HUB_SSH"`.

### 4. NetProbe: 30 PC va o‘qituvchi PC (video davomida 10 daqiqa)

Haqiqiy xonada o‘qituvchi namoyishni boshlaydi (Teacher ilovasi: **Darsni boshlash** → **Mahalliy ko‘rik uchun tanlash** → **Sinfga ulashish** → **Tasdiqlab ulashish**).

Tartib: samplerlar → `FROM` → NetProbe → `TO` → samplerlarni to‘xtatish. NetProbe’dan oldin har LiveKit tugunida, hubda va har yuk mashinasida alohida sampler ishga tushiring (`--host` yorlig‘i bilan; to‘xtatmang). `proc` butun xostni o‘lchaydi, tarmoq yuki `nicRxBytes`/`nicTxBytes`:

```sh
python3 scripts/migration/sample_host.py record --source proc --interval 1 --host hub-1 --out f04-hub-1.csv
python3 scripts/migration/sample_host.py record --source proc --interval 1 --host load-1 --out f04-load-1.csv
```

To‘liq yuk va haqiqiy namoyish boshlangach, NetProbe’dan oldin, boshqa terminalda (qiymatni yozib oling):

```sh
FROM=$(date -u +%FT%TZ); echo "FROM=$FROM"
```

So‘ng har PC’da IT vositasi bilan, hamma PC’da bir vaqtda, PowerShell’da (`NetProbe.exe` turgan katalogda):

```powershell
$hub = 'hub.school.lan'
New-Item -ItemType Directory -Force C:\f04 | Out-Null
.\NetProbe.exe --to "${hub}:7999" --room 101 --seconds 600 --out "C:\f04\netprobe-$env:COMPUTERNAME.json"
"kod=$LASTEXITCODE"
```

- `--room` — haqiqiy xona raqami. Faylni `>` bilan yozmang (PowerShell 5.1 UTF-16 yozadi), `--out` ishlating. Fayl bor bo‘lsa qayta yozilmaydi.
- `kod=0`: chegarada (RTT p95 ≤ 2 ms, yo‘qotish ≤ 0,1 %). `kod=1`: o‘lchandi, lekin chegaradan oshdi yoki paket tartibi buzildi — faylni baribir yig‘ing. `kod=2`: o‘lchanmadi (server javob bermadi, o‘lchov uzildi): sababni tuzatib qayta yurgizing.

Hamma NetProbe tugagach, yuk va namoyish hali ishlab turganda:

```sh
TO=$(date -u +%FT%TZ); echo "TO=$TO"
```

Keyin samplerlarni `Ctrl+C` bilan to‘xtating.

### 5. Kamera (K04)

Haqiqiy xonada B02 runbook’i ([`migration-display-latency.md`](migration-display-latency.md)) bo‘yicha o‘qituvchi PC’sida `show-markers.ps1`, kamera kadrlaridan `display-latency.py`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\migration\show-markers.ps1 -Count 60
```

```sh
python3 scripts/migration/display-latency.py frames.csv --fps 240 --markers 3 --receivers 1 --active-receivers 30 --profile 720p/15
```

### 6. Hisobot

Hamma `netprobe-*.json` va `f04-*.csv` fayllarni repo ildizidagi bitta katalogga (masalan `f04/`) yig‘ing. Qiymatlarni bir marta yozing (`DAY` — sinov kuni, versiyalar — haqiqiy reliz; `FROM`/`TO` — 4-qadamda yozilgan qiymatlar, shu terminalda `export FROM=… TO=…` qiling):

```sh
export DAY=2027-01-15 OUT=f04
REL=(--hub 1.0.0 --student 1.0.0 --teacher 1.0.0)
python3 scripts/migration/evidence.py from-netprobe "$OUT"/netprobe-*.json --expect-pcs 31 --stage F04 --environment staging \
  --from "$FROM" --to "$TO" --protocol "results/$DAY-f04-manual.md" "${REL[@]}" --out "$OUT/$DAY-f04-net.json"; echo "kod=$?"
python3 scripts/migration/sample_host.py summarize "$OUT/f04-hub-1.csv" "$OUT/f04-load-1.csv" --server hub-1 --central \
  --from "$FROM" --to "$TO" --stage F04 --environment staging --protocol "results/$DAY-f04-manual.md" \
  --conditions '{"hosts":["hub-1","load-1"]}' "${REL[@]}" --out "$OUT/$DAY-f04-host.json"
```

- `from-netprobe`: K01 — eng yomon PC’ning RTT p95 i, K07 — eng yomon xonaning yo‘qotishi. `kod=1`: chegaradan oshgan yoki bitta PC yomon (qadam `passed` bo‘lmaydi). `kod=2`: fayl yetishmaydi, takror, chala (600 s dan qisqa) yoki boshqa vaqtdagi fayl aralashgan, yoki PC `FROM`–`TO` (video faol) oynasidan tashqarida o‘lchagan (soat farqi 30 s gacha kechiriladi), yoki PC o‘ziga o‘lchagan (`--to localhost`, `127.x`) — hech narsa yozilmaydi. K01/K07 `passed` faqat `--stage` siz va 100 xonaning NetProbe fayllari bilan bo‘ladi (G05); kamroq xonada `partial`.
- `…-f04-host.json` dagi `details.servers[]` da `load-1` ning CPU si 80 % dan yuqori bo‘lsa, «kanal p95» ni SFU natijasi deb yozmang.
- `--server` markaziy hub xostining `--host` nomi. LiveKit alohida tugunda bo‘lsa uning CSV sini ham qo‘shing (u `central: false` bo‘lib turadi).

### Bayonnoma va yopish

[`templates/migration-protocol.md`](templates/migration-protocol.md) dan `results/<sana>-f04-manual.md`: reliz, virtual xonalar soni (har yuk mashinasida), haqiqiy xona PC lari, `JAMI` qatorlari, K04 natijasi, `from-netprobe` natijasi, hub va SFU CPU/RAM/NIC, to‘siqlar, `Imzo yoki tasdiq (rol):`.

### Mashq (Mac, lab)

Ichki LiveKit, vaqtinchalik CA, tashqariga chiqmaydigan tarmoq. Hech bir mezonni yopmaydi:

```sh
./native/media/test-interop.sh --classroom --rooms 4
```

Mac’da o‘lchangan (6 s yuk): 120/120 tomoshabin kadr oldi, eng yomon xonada birinchi kadr p95 1,0 s, kanal p95 0,36 s, yo‘qotish 0. 4 xonalik 45 s yurishda kanal p95 1,2 s (yuk mashinasining 4 yadrosi to‘lgan edi; SFU’ning bitta porti ham sabab bo‘lishi mumkin). Ichki SFU hanuz bitta UDP mux portdan (7882) ishlaydi (hub esa 7882–7897), shuning uchun bu mashqda 5 va undan ko‘p xonada kutiladigan yo‘qotish hub chegarasini ko‘rsatmaydi; hubning port ochilishi va firewall’i ham bu yerda tekshirilmaydi.

## F05 · Xizmat uzilishi

Maqsad: shlyuz, baza (PG) va media server (LiveKit) uzilishidan keyin mijozlar o‘zi qaytishi. Mezonlar: K05 (bir xonaning kommutator porti uziladi, p95 ≤ 2 s) va K06 (hub qayta ishga tushiriladi, p95 ≤ 5 s). Har uzilish **alohida** qilinadi va har birida qaytganlar va qolganlar soni yoziladi.

### Nima o‘lchanadi

`reconnect_watch.py watch` har 250 ms da hub bazasini o‘qiydi (faqat o‘qish, `ns_report` roli, F01). Qurilma **tiklandi** deb, belgidan keyin uning heartbeat’i ham, sinov xabari («Tarmoq sinovi») tasdig‘i ham `--timeout` (60 s) ichida ko‘rilsa hisoblanadi; vaqti — ikkalasidan kechrog‘i. Qaytmagan qurilma p95 ga 60 s bilan kiradi va `observed` dan tushadi (`details.notReturnedDevices`); o‘rtacha olib yashirilmaydi. K05 — eng yomon xona p95 i, K06 — hamma qurilma p95 i.

Skript avval 25 s sog‘lom holatni kuzatadi va `TAYYOR` chiqaradi. **`TAYYOR` chiqmaguncha hech narsani uzmang.** Belgi (`t_restore`, baza soati):

- `--mark enter` — operator tiklashdan **oldin** Enter bosadi. Har qurilma Enter paytida kamida 15 s jim turgan bo‘lishi shart (10 s lik heartbeat), shuning uchun uzilish **kamida 30 s** bo‘lsin.
- `--mark healthz:https://<hub>` — healthz ketma-ket yiqilib, keyin birinchi 200 qaytgan so‘rov. Belgi oxirgi muvaffaqiyatsiz so‘rov boshiga qo‘yiladi (natija kech emas, ortiqcha chiqishi mumkin).

2 kodi (dalil yozilmaydi): xonada faol dars yoki darsda qurilma yo‘q; 25 s oynada biror qurilmada 2 tadan kam heartbeat (heartbeat yozuvi siyrak yoki PC o‘chiq — uni yoqing yoki darsdan chiqaring); uzilish ko‘rinmadi; `healthz` rejimida ko‘rilgan uzilish 15 s dan qisqa; sinov xabarini hub qabul qilmadi; tasdiq belgidan oldin (soatlar mos emas).

**Uzilish boshlangandan keyin skript 2 kodi bilan tugasa yoki Ctrl-C bosilsa: avval darhol portni ulang yoki xizmatni yoqing**, sababini keyin qidiring. Skript hech narsani o‘zi tiklamaydi.

Mezon qadami faqat o‘z ta’rifidagi yurishdan chiqadi: `K05` — `--scope room`, `--mark enter`, `"outage":"switch-port"`; `K06` — `--scope campus`, `--mark healthz:…`, `"outage":"hub-restart"`. Boshqa har qanday yurish `F05-room` yoki `F05-campus` deb yoziladi va mezon indeksiga kirmaydi. `TAYYOR` qatorida qadam nomi chiqadi: kutilgani bo‘lmasa hech narsani uzmang, Ctrl-C bosib argumentlarni tuzating.

### Kerak

- F01 dagi hamma narsa (server 16 yadro / 32 GB, yuk mashinasida `python3`, `psql`, `ns_report`, `chrony`), PC’lar onlayn va har xonada faol dars.
- Drayver: `go build -o classroom-probe tests/migration/classroom_probe.go`.
- `rooms.txt` — o‘lchanadigan xonalar UUID si (har qatorda bittadan).
- `accounts.json` — sinov xabarini yuboradigan o‘qituvchilar: `{"origin": "https://<hub>", "rooms": [{"roomId": "…", "username": "…", "password": "…"}]}`, har xonadan bittadan. `umask 077` bilan yarating, repoga qo‘ymang, o‘lchovdan keyin o‘chiring.
- Har hisob shu xonadagi faol darsni ochgan o‘qituvchi (yoki sayt/tashkilot admini) bo‘lsin. `TAYYOR` faqat loginni tekshiradi, darsga xabar yuborish huquqini emas: noto‘g‘ri hisobda rad javobi (403) uzilishdan **keyin** chiqadi va uzilishni takrorlashga to‘g‘ri keladi. Shuning uchun oldindan har hisob bilan panelda o‘sha darsga bitta xabar yuborib ko‘ring.
- `chrony.json` — F01 dagi `clock_collect.py merge` chiqishi.

### K05: bir xonaning kommutator porti

```sh
python3 scripts/migration/reconnect_watch.py watch --rooms rooms.txt --mark enter --ca hub-ca.pem --timeout 60 --scope room \
  --probe ./classroom-probe --clock chrony.json --environment campus --protocol results/<sana>-f05-manual.md \
  --conditions '{"server":{"cores":16,"ramGiB":32},"outage":"switch-port"}' --hub <versiya> --student <versiya> --teacher <versiya> \
  --out docs/poc/results/<sana>-f05-k05.json < accounts.json
```

1. `TAYYOR` dan keyin xonaning kommutator portini uzing va kamida 30 s kuting.
2. Kabelni ulashdan **oldin** Enter bosing, so‘ng darhol ulang. Enter’dan ulashgacha va portning ko‘tarilishigacha (masalan STP kechikishi) o‘tgan vaqt ham natijaga kiradi.

### K06: hub qayta ishga tushirilishi

`rooms.txt` — hamma xona. 100 xonadan kam bo‘lsa dalil `partial` qoladi.

```sh
python3 scripts/migration/reconnect_watch.py watch --rooms rooms.txt --mark healthz:https://<hub> --ca hub-ca.pem --timeout 60 --scope campus \
  --probe ./classroom-probe --clock chrony.json --environment campus --protocol results/<sana>-f05-manual.md \
  --conditions '{"server":{"cores":16,"ramGiB":32},"outage":"hub-restart"}' --hub <versiya> --student <versiya> --teacher <versiya> \
  --out docs/poc/results/<sana>-f05-k06.json < accounts.json
```

`TAYYOR` dan keyin hub xizmatini (hamma shlyuz birga) to‘xtating, **kamida 30 s** kuting va ishga tushiring. Oddiy `restart` juda qisqa bo‘lib, 2 kodi bilan tugaydi. Skript qolganini o‘zi qiladi.

### Shlyuz va PG uzilishi

K06 buyrug‘i, `--out` nomi (`-f05-gateway.json`, `-f05-db.json`) va `"outage"` qiymati (`"gateway"`, `"db"`) almashtiriladi. Bu fayllardagi qadam `F05-campus`: mezon indeksidagi K06 katagiga faqat `-f05-k06.json`, K05 katagiga faqat `-f05-k05.json` qo‘yiladi. `TAYYOR` dan keyin:

- **Shlyuz:** shlyuz jarayonini yoki quvvatini o‘chiring, 30 s dan keyin yoqing. `healthz` faqat butun xizmat yiqilsa ko‘rinadi: bir nechta shlyuzdan bittasi o‘chib qolgani ishlab tursa skript «uzilish ko‘rinmadi» bilan tugaydi — bu holat quyida qo‘lda sanaladi.
- **PG:** PG xizmatini 30 s to‘xtating va qayta yoqing.

`details.returnedBy5s` va `observed` — 5 s va 60 s ichida qaytganlar; qolgani `expected` dan ayirmasi. Vaqt tiklash buyrug‘idan emas, belgidan (hub yana 200 bergan paytdan) sanaladi: labda HAProxy shlyuzni qaytarib qo‘shguncha belgi buyruqdan taxminan 2 s keyin tushdi. Tiklash buyrug‘i vaqtini ham bayonnomaga yozing.

### Bir nechta shlyuzdan bittasi: qo‘lda sanash

1. `ns_report` bilan `psql` oching. Bitta shlyuzni o‘chiring va shu zahoti baza vaqtini oling: `SELECT now() AS t \gset`
2. Darhol har faol darsga paneldan bitta xabar yuboring.
3. 60 s o‘tib, shu `psql` sessiyasida:

```sql
SELECT count(*) FILTER (WHERE ok) AS qaytgan, count(*) FILTER (WHERE NOT ok) AS qolgan
  FROM (SELECT coalesce(d.last_heartbeat_at > :'t', false) AND EXISTS (
          SELECT 1 FROM commands c JOIN command_targets ct ON ct.command_id = c.id
           WHERE c.lesson_id = l.id AND ct.device_id = d.id AND c.type = 'message.show'
             AND c.issued_at > :'t' AND ct.acknowledged_at IS NOT NULL) AS ok
          FROM lessons l
          JOIN lesson_devices ld ON ld.lesson_id = l.id AND ld.released_at IS NULL
          JOIN devices d ON d.id = ld.device_id
         WHERE l.status = 'active') AS a;
```

4. Shlyuzni yoqing. `qaytgan`, `qolgan`, `t` va yoqilgan vaqtni bayonnomaga yozing.

`qaytgan` — o‘chirilgandan keyin heartbeat’i ham, xabar tasdig‘i ham bor qurilma. Xabar yuborilmagan dars qurilmalari `qolgan` ga tushadi. 5 s ichida qaytganlar soni bu usulda chiqmaydi.

### LiveKit tugunini to‘xtatish

`reconnect_watch.py` buni o‘lchamaydi (heartbeat va xabar uzilmaydi), qo‘lda sanaladi:

1. O‘qituvchi ko‘rsatuvni boshlaydi; 30 PC’da video borligini tekshiring.
2. LiveKit tugunini to‘xtating, 30 s dan keyin yoqing. Yoqilganidan 5 s va 60 s o‘tib videosi **o‘zi** qaytgan PC’larni sanang.
3. O‘qituvchi ko‘rsatuvni to‘xtatib qayta boshlaydi; yana 5 s va 60 s da sanang.

Qaytganlar, qolganlar va o‘qituvchi nima qilgani bayonnomaga yoziladi.

Lab mashqida (brauzerdagi `livekit-client` tomoshabinlari SFU’ga to‘g‘ridan-to‘g‘ri ulangan; Companion va hubning `/rtc` proksisi emas) tugun qayta ishga tushgach 30 tadan **birortasi o‘zi qaytmadi** (60 s). Yangi ko‘rsatuv boshlangach 30/30 qaytdi. Fizik sinovda ham shunday bo‘lsa, o‘qituvchiga shu qadam aytiladi.

### Mashq (Mac, lab)

`apps/api/load/outage.load.ts` ikki Go shlyuzi, `gateways/haproxy.cfg.tmpl`, `DeviceHost` agentlari (D shoxida yig‘ilgan) va sinov drayveri bilan yuradi. Umumiy lab bazasi **pauza qilinmaydi**: baza sinovi uchun alohida konteyner oching va `TEST_DATABASE_URL` ni unga qarating. LiveKit uchun alohida konteyner (`room.auto_create: false`, signal va media portlari host va konteynerda bir xil). `netschool-*` nomli konteyner rad etiladi.

```sh
# TEST_DATABASE_URL (PGSSLMODE=verify-full), MIGRATION_GO_HUB, MIGRATION_HAPROXY, MIGRATION_DEVICE_HOST, MIGRATION_CLASSROOM_PROBE
OUTAGE=gateway pnpm vitest run --project load apps/api/load/outage.load.ts
OUTAGE=db OUTAGE_DB_CONTAINER=<pg konteyneri> pnpm vitest run --project load apps/api/load/outage.load.ts
OUTAGE=media OUTAGE_LIVEKIT_CONTAINER=<sfu konteyneri> OUTAGE_LIVEKIT_PORT=<port> OUTAGE_LIVEKIT_KEY=<kalit> OUTAGE_LIVEKIT_SECRET=<sir> \
  pnpm vitest run --project load apps/api/load/outage.load.ts
python3 tests/migration/test_reconnect_watch.py
```

`db` mashqi `docker pause` qiladi (javobsiz baza), fizik sinovdagi to‘xtatilgan xizmat emas. Mashq natijasi doim `partial` va `docs/poc/results/` ga yozilmaydi.

## F06 · 8 soatlik sinov

Maqsad: F03 da tanlangan quvvatda hub 8 soat ishlaydi. Mezonlar har soatda saqlanishi, server jarayonlarining RAM’i (RSS) va outbox navbati barqaror o‘smasligi kerak. Muhit `staging`: F06 hech bir mezon qatorini yopmaydi (K02–K12 ni G05 yopadi).

### Kerak

- F03 da tanlangan topologiya, yuk mashinasida `load-agents.mjs run` (`ready` chiqsin), 30 ta haqiqiy PC (F01 xonasi).
- F02 dagi `ns_report` roli (`outbox` va `pg_read_all_stats` bilan). Hamma hostda `chrony`: boshida va oxirida `clock_collect.py` (F01).
- Namuna yozuvchi o‘lchanadigan jarayonning o‘z hostida yuradi. SSH uzilsa o‘lmasligi uchun `tmux` ichida ishga tushiring.
- 8 soat davomida PC’lar uxlamaydi (uyqu o‘chirilgan), kutilayotgan yangilanish yoki qayta yuklash yo‘q. Xonalarda ishlamaydigan yoki endi ishlatilmaydigan enroll qilingan PC bo‘lmasin (panelda qurilma qatoridagi **…ni chiqarish** tugmasi). Aks holda o‘sha qurilma `offlineAtIssue` ga tushadi va F06 o‘tmaydi.

### Yozuvchilar (yukdan oldin boshlanadi, `TO` dan keyin to‘xtatiladi)

```sh
# Har server xosti (K08, K09):
python3 scripts/migration/sample_host.py record --source proc --interval 1 --host hub-1 --out f06-host-hub-1.csv
# Har server jarayoni alohida fayl (RSS): har shlyuz, HAProxy, LiveKit (o‘z tugunida).
python3 scripts/migration/sample_host.py record --source ps:<pid> --interval 10 --host gw-1 --out f06-rss-gw-1.csv
# Baza (outbox):
python3 scripts/migration/sample_host.py record --source pg --interval 10 --host pg-1 --out f06-pg.csv
# Yuk mashinasida heartbeat jurnali:
python3 scripts/migration/reconnect_watch.py record --all --interval 5 --out f06-heartbeats.csv
```

`<pid>`: `gateways/run.sh` shlyuz va HAProxy pid larini chiqaradi; LiveKit uchun `pgrep -x livekit-server`. Konteynerdagi jarayonning xost pid i: `docker inspect -f '{{.State.Pid}}' <konteyner>`. `docker:<nom>` manbasi RSS trendiga qabul qilinmaydi: konteyner qayta ishga tushsa buni ko‘rsatmaydi.

### 8 soat (yuk mashinasida)

`fanout-input.json` (F01): hamma xona, `"messages":20`, `"intervalMs":150000` (xabarlar ~50 daqiqaga yoyiladi), `"endLessons":true`. Har soatga alohida `sends` fayli kerak: `campus_report.py` oynadan tashqaridagi buyrug‘i bor `sends` ni rad etadi.

```sh
T0=$(date +%s); FROM=$(date -u +%FT%TZ)
: > f06-oynalar.txt
for h in 1 2 3 4 5 6 7 8; do
  H_FROM=$(date -u +%FT%TZ)
  ./fanout fanout < fanout-input.json > f06-sends-$h.csv || { echo "F06 YAROQSIZ: soat $h da fanout yiqildi"; rm -f f06-sends-$h.csv; break; }
  echo "$h $H_FROM $(date -u +%FT%TZ)" >> f06-oynalar.txt
  sleep $((T0 + h * 3600 + 1 - $(date +%s)))   # har soat boshidan hisoblanadi: TO - FROM 8 soatdan kam chiqmaydi
done
TO=$(date -u +%FT%TZ); echo "FROM=$FROM TO=$TO"
```

Tugagach yozuvchilarni `Ctrl+C` bilan to‘xtating.

`F06 YAROQSIZ` chiqsa butun yurish hisoblanmaydi:

1. `fanout` kirish yoki dars ochish xatosida o‘zi ochgan darslarni tugatmaydi. Panelda har ochiq darsni **Darsni tugatish** → **Faqat tugatish** bilan yoping (**Tugatish va qayta yuklash** emas). Aks holda keyingi urinish 90 daqiqagacha «dars ochilmadi» beradi.
2. Sababini bayonnomaga yozing, yozuvchilarni to‘xtating.
3. 8 soatni boshidan boshlang: yozuvchi fayllari va `<katalog>` yangi bo‘lsin (eski hisobot ustidan yozilmaydi va yangi urinishniki bo‘lib ko‘rinadi).

### Hisobot

1. Har soatlik oyna (F01 hisoboti):
   ```sh
   while read -r h H_FROM H_TO; do
     psql -X -q --csv -v from="$H_FROM" -v to="$H_TO" -f scripts/migration/campus-report.sql > f06-report-$h.csv
     python3 scripts/migration/campus_report.py f06-report-$h.csv --heartbeats f06-heartbeats.csv --sends f06-sends-$h.csv \
       --scope campus --clock chrony.json --environment staging --protocol results/<sana>-f06-manual.md \
       --conditions '{"hosts":["hub-1","load-1"]}' --hub <v> --student <v> --teacher <v> --out <katalog>/<sana>-f06-$h-campus.json
   done < f06-oynalar.txt
   ```
2. Butun yurish uchun K08, K09 (`ps` fayllari bu buyruqqa berilmaydi). Yangi qobiqda avval `FROM` va `TO` ni sikl chiqargan qiymatlarga o‘rnating: bo‘sh bo‘lsa `summarize` xato bermaydi va har faylning o‘z oynasini oladi.
   ```sh
   python3 scripts/migration/sample_host.py summarize f06-host-hub-1.csv f06-pg.csv --server hub-1 --central \
     --from "$FROM" --to "$TO" --stage F06 --environment staging --protocol results/<sana>-f06-manual.md \
     --conditions '{"hosts":["hub-1","load-1"]}' --clock chrony.json --hub <v> --student <v> --teacher <v> \
     --out <katalog>/<sana>-f06-host.json
   ```
3. Trend: har RSS fayli va outbox. Chiqishni bayonnomaga qo‘ying.
   ```sh
   for f in f06-rss-*.csv; do
     python3 scripts/migration/sample_host.py trend "$f" --column rss --bucket 1h --from "$FROM" --to "$TO"; echo "$f: kod $?"
   done
   python3 scripts/migration/sample_host.py trend f06-pg.csv --column outbox_depth --bucket 1h --from "$FROM" --to "$TO"; echo "outbox: kod $?"
   ```

`trend` oynani `--bucket` bo‘laklariga bo‘lib, har bo‘lak medianasini oladi. Kod 0 — `passed`. Kod 1 — `failed`: mediana ketma-ket 6 va undan ko‘p bo‘lakda qat’iy o‘sgan va oxirgisi birinchisidan 1,10 martadan katta (o‘sgan qismda yoki butun yurishda). Kod 2 — **o‘lchanmagan**, natija chiqmaydi:

| Holat | Sabab |
| --- | --- |
| 6 tadan kam to‘liq bo‘lak | `FROM`–`TO` 6 soatdan qisqa (`--bucket 1h`) |
| jurnal oynani qoplamaydi | yozuvchi kech boshlangan yoki erta to‘xtagan (`FROM`–`TO` ni toraytirmang) |
| namunalarda uzilish (10 s oraliqda 30 s dan katta) | jarayon yo‘qolgan yoki qayta ishga tushgan (yangi pid), `psql` yiqilgan, host uxlagan |
| `#end` yo‘q yoki ikkita `#start` | yozuvchi majburan o‘ldirilgan yoki fayllar ulangan |
| RSS 0 | jarayon tugagan (zombi) |
| manba mos emas | `rss` faqat `ps:`, `outbox_depth` faqat `pg` |

### F06 o‘tdi, agar

Hamma band bitta urinishdan. Bittasi bajarilmasa yoki o‘lchanmagan bo‘lsa, F06 o‘tmagan. Har qayta urinish (sababi qanday bo‘lsa ham) yangi bo‘sh `<katalog>` va yangi yozuvchi fayllari bilan: `campus_report.py` eski hisobot ustidan yozmaydi, eski JSON yangi urinishniki bo‘lib qoladi.

- `f06-oynalar.txt` da 8 qator (8 ta muvaffaqiyatli `fanout`);
- 8 ta `<sana>-f06-<h>-campus.json` (h = 1…8) bor, hech birida `failed` qadam yo‘q va har birida K10 `details.offlineAtIssue` = 0 (oflayn — buyruqdan oldingi 30 s da heartbeat yo‘q; bunda o‘sha soatda yuk to‘liq qo‘llanmagan). Bu K10 ta’rifidan qat’iyroq: K10 oflayn qurilmani maxrajga kiritmaydi;
- `<sana>-f06-host.json` bor, unda har `details.servers[].window` va `details.pg.window` siklning `FROM`/`TO` si bilan bir xil (JSON da `…T09:00:00.000000Z` ko‘rinishida; boshqa oyna butun yurishni o‘lchamagan), K08 ham, K09 ham `failed` emas (`--stage` bilan `partial` kutiladi) va `details.pg.outboxParkedMax` = 0: 10 urinishdan o‘tgan qatorlar `outbox_depth` ga kirmaydi;
- har server jarayonining RSS trendi va outbox trendida: `result` `passed` (kod 0), `bucket` `1h`, `hours` kamida 8, `from`/`to` — siklning `FROM`/`TO` si;
- RSS chiqishlari soni server jarayonlari soniga teng (yozilmagan jarayonni buyruq o‘zi sezmaydi); har birida `command` kutilgan jarayon (shlyuz binari, `haproxy`, `livekit-server`; `sh` yoki `tini` kabi o‘rama emas) va bitta mashinadagi ikki faylda bir xil `pid` uchramaydi;
- hech bir jarayon (yuk generatori ham) to‘xtamagan yoki qayta ishga tushmagan.

Qoida chegarasi: atigi 5 bo‘lak davom etgan o‘sish yoki o‘rtadagi bitta pasaygan bo‘lak `passed` beradi, shuning uchun medianalarni ko‘ring va oxirgisi birinchisidan sezilarli katta bo‘lsa bayonnomaga izoh yozing.

### Mashq (Mac, lab)

2026-12-22, 1 soat, `--bucket 10m`: bitta Go shlyuzi va HAProxy (`gateways/run.sh 1`, fon ishchilari yoqilgan), 10 xonada 300 `load-agents.mjs` agenti (qurilmalar bazaga yozilgan), har xonaga daqiqada bitta xabar (`fanout`), yozuvchilar `--interval 10`. 610 buyruqning 18 300 nishoni ham yakunlandi. Vaqtinchalik ishga tushiruvchi skript repoga kiritilmagan.

| Qator | Bo‘lak medianalari (birinchi → oxirgi) | Natija |
| --- | --- | --- |
| hub RSS | 80,2 → 82,4 MiB, oltalasi ham o‘sgan, +2,8 % | `passed` |
| HAProxy RSS | 67,3 → 86,0 MiB, oltalasi ham o‘sgan, +28 % | `failed` |
| outbox | hammasi 0 (alohida namunalarda 814 gacha) | `passed` |

1 soat isinishni oqishdan ajratmaydi: HAProxy natijasini S2 dagi 8 soatlik yurish hal qiladi. Mashq F06 haqida xulosa bermaydi.

Agentlar soketi 4 035 marta qayta ulandi. Hub WSS sessiyasini 5 daqiqada yopadi (`apps/hub-go/commands/stream.go`, koddan o‘qilgan): bu 300 agentga soatiga ~3 600 qayta ulanishni tushuntiradi. Qolgani va quyidagi xatolar **tushuntirilmagan** (vaqti yozib olinmagan), S2 da kuzating: soket ulanishida 503 — 202 ta, 500 — 45 ta; heartbeat’da 502 — 41 ta, tarmoq xatosi — 41 ta; kvitansiyada 502 — 2 ta.

## F07 · Kampusga chiqish qarori

Maqsad: G01 oldidan zaxiradan tiklash, N−1 ga qaytish, resurs va tarqatish rejasini dalil bilan tasdiqlash. Sessiya S3, maqsadli server. Qaror va bayonnoma: [`templates/f07-decision.md`](templates/f07-decision.md). Uning nusxasi `results/<sana>-f07-manual.md` bo‘ladi, egasi §1 dagi har shartni imzolaydi.

**Hozir `F07.*` qatorlarining hammasi ochiq: bu bo‘lim yurgizilmagan, haqiqiy uskunada hech narsa o‘lchanmagan.** Kirish sharti: `node scripts/poc/criteria.mjs gate E07` kod 0 va F01–F06 dalillari. `data-check.sh`, `compose.go.yaml`, `release-dotnet.mjs`, `legacy-scan.ps1`, `migration-e-release.md` va `migration-g-rollout.md` birlashgan shoxda.

### 1. Zaxiradan tiklash (`F07.tiklash`, M18)

Zaxira faqat hub kompyuterida yoki ajratilgan staging serverda ochiladi: dev Mac’ga va repoga ko‘chirilmaydi.

1. Darsdan tashqari vaqtda jonli hubdan oflayn zaxira oling: `netschool` va `meshcentral` bazalari, `packages`, `lesson-files`, `recordings`, `meshcentral-data`, `meshcentral-files` volume’lari, `infra/compose/secrets/` va `.env`. Tashuvchi shifrlangan bo‘lsin.
2. Maqsadli serverda bazani va volume’larni tiklang. Hubni hali ishga tushirmang.
3. Maqsadli serverning haqiqiy `netschool` bazasini manbaga solishtiring: [`migration-restore.md`](migration-restore.md), `RESTORE_CHECK_VERIFY_ONLY=1`. Manba sifatida zaxira dump’i tiklangan bir martalik baza.
4. `data-check.sh <manba DSN> <bo‘sh DSN> <manba fayllar> <nishon fayllar> --environment staging --hub <v> --student <v> --teacher <v> --protocol results/<sana>-f07-manual.md --host <ID> --out docs/poc/results/<sana>-f07-m18.json`. `<manba fayllar>` zaxira arxividan alohida katalogga ochiladi. `<nishon fayllar>` maqsadli hub o‘qiydigan volume’lardagi fayllarning o‘zi (`packages/`, `files/` = `lesson-files`, `recordings/`), manbadan yana bir ko‘chirilgan nusxa emas: E03 runbook’idagi `tar` nusxasi bu serverni isbotlamaydi.
5. `data-check.sh` ko‘rmaydigan narsalarni alohida tekshiring va bayonnoma §2 jadvaliga yozing: `meshcentral` bazasi, `meshcentral-data` va `meshcentral-files`, sirlar, TLS sertifikati va CA, `secrets/campus/hub.key`. Sir fayllari `cmp` bilan solishtiriladi (qiymat ham, xesh ham yozilmaydi).

M18 katagi faqat kod 0 bo‘lgan `staging` dalili bilan `passed` bo‘ladi. `F07.tiklash` qadamining `value` si: 3–5-bandlarda o‘tmagan tekshiruvlar soni.

### 2. N−1 ga qaytish (`F07.n-1`)

Avval hubdagi avtomatik yangilash vazifasini to‘xtating va o‘chirib qo‘ying (§4, 2-band buyruqlari): aks holda u eski commit’ga qaytarilgan checkout’ni 5 daqiqada yana N ga o‘tkazadi, va o‘sha checkout’da eski skript tursa, PC relizi ham yuboradi.

1. Hub, bir qadamli qaytish: `.env` va xizmat muhitidagi `COMPOSE_FILE` dan `compose.go.yaml` ni olib tashlab, `docker compose up -d --build`. `/api/v1/healthz` 200 (`status=ok`, `db=ok`) va bitta xabar tasdig‘i. Keyin Go’ga qaytaring.
2. Hub, Go N−1: N sxemasi ustida N−1 hub. Orqaga mos bo‘lmasa, N−1 ga qaytish bazani tiklashni talab qiladi: shuni bayonnomaga yozing. Tartib va lab sinovi (`hub-rollback.e2e.ts`): [E05](migration-e-release.md), «Hubni N−1 ga qaytarish».
3. Mijozlar (bitta talaba va bitta o‘qituvchi PC): imzolangan N−1 Setup bilan (N olib tashlanadi), yoki park yo‘li: `release-dotnet.mjs prepare --role student|teacher --source-rev <N−1> --version <N+1>` (talaba uchun yana `--update-pubkey <hub .env dagi UPDATE_PUBLIC_KEY>`, aks holda `bundle` rad etadi), so‘ng `sign`, `stage`, yana `sign` (endi `Setup.exe` ham bor), `verify` (talaba uchun yana `bundle`). Qurilma ID si o‘zgarmagani, xabar tasdiqlangani va Electron qaytmagani (`legacy-scan.ps1`) yoziladi.
4. N ga qayting: hub checkout’i N commit’ida, `COMPOSE_FILE` da (`.env` va xizmat muhiti) `compose.go.yaml` yana bor, `NETSCHOOL_REVISION=$(git rev-parse HEAD) docker compose up -d --build` va `healthz` 200. Mijozlarga N ni qaytaring; park yo‘li ishlatilgan bo‘lsa, N manbasidan undan ham katta versiyali reliz kerak (`--source-rev <N> --version <N+2>`, talaba uchun `--update-pubkey` bilan). So‘ng avtomatik yangilash vazifasini qayta yoqing (§4, 6 va 7-bandlar).

### 3. Resurs jadvali (`F07.resurs`)

Bayonnoma §4 jadvalini F02, F03, F04 va F06 dalillaridan to‘ldiring: rol bo‘yicha soni, yadro, RAM, disk, NIC va LiveKit tugunlari soni. Disk yig‘uvchilarda yo‘q: `df` bilan qo‘lda. O‘lchanmagan katak bo‘sh qoladi va qadam `passed` bo‘lmaydi.

### 4. Tarqatish rejasi va auto-update (`F07.reja`)

Egasi to‘lqin rejasini, hubning Go’ga o‘tish yo‘lini va auto-update qarorini (bayonnoma §5, §6) tasdiqlaydi. `prep/f07-rollout` tanlansa, qo‘llash tartibi quyidagicha. Bu shox migratsiya oqimi ustida qurilgan, `main` ga yolg‘iz merge qilinmaydi.

1. Shartlar: bayonnoma §1 ning 1 va 7-bandlari bajarilgan (firewall, `org.opencontainers.image.revision` yorlig‘i).
2. Avtomatik yangilash ishlayotgan **har bir** hubda vazifani to‘xtating **va o‘chirib qo‘ying**. Faqat to‘xtatish qayta yuklash yoki login’dan keyin saqlanmaydi, eski skript esa merge’ni deploy qilib butun tashkilotga PC relizi yuboradi.
   - macOS: `launchctl disable gui/$(id -u)/uz.netschool.auto-update`, so‘ng `launchctl bootout gui/$(id -u)/uz.netschool.auto-update`.
   - Linux: `sudo systemctl disable --now netschool-auto-update.timer`, so‘ng ishlayotgan oneshot uchun `sudo systemctl stop netschool-auto-update.service`.
   - Tekshiruv: `pgrep -fl auto-update.mjs` hech narsa chiqarmaydi.
3. **Merge’dan oldin** har hubda `~/.netschool/auto-update/state.json` ni ko‘ring (`NETSCHOOL_AUTO_UPDATE_DIR` berilgan bo‘lsa o‘sha katalogda). Toza bo‘lmasa, merge qilmang:
   - `pendingDeploy` bor: deploy chala qolgan. Merge’dan keyin `HEAD` uning `prev` va `sha` sidan boshqa bo‘ladi va skript chala bosqichni davom ettirmaydi (sababini logga bir marta yozadi), yangi commit’ni ham deploy qilmaydi. Avval chala deploy’ni tugating: merge hali bo‘lmagani uchun vazifani qayta yoqib bir tsikl kutish mumkin, so‘ng 2-bandni takrorlang. Qo‘lda tozalash faqat `HEAD` `prev` yoki `sha` ga teng, `git status` toza va `healthz` 200 bo‘lsa: faylning nusxasini oling va `pendingDeploy` kalitini o‘chiring.
   - `release` bor: tarqatilmagan PC relizi navbatda. Faylning nusxasini oling va `release` kalitini o‘chiring.
4. Egasining ruxsati bilan `main` ga migratsiya oqimi `prep/f07-rollout` bilan birga merge qilinadi.
5. Har hubda qo‘lda deploy qiling. Skriptning to‘siqlari ishlamaydi, shuning uchun ularni o‘zingiz bajaring:
   1. `git fetch origin main`. `ci.yml` dagi hamma ish shu commit’da yashil: `gh run list --commit $(git rev-parse origin/main)`.
   2. Faol dars yo‘q. `infra/compose` ichida: `docker compose exec -T postgres psql -U postgres -d netschool -At -c "select count(*) from lessons where status = 'active'"` natijasi 0.
   3. Eski commit’ni yozib oling (`git rev-parse HEAD`) va baza zaxirasini vaqt tamg‘ali nom bilan oling: `docker compose exec -T postgres pg_dump -U postgres -d netschool > secrets/backup-netschool-f07-$(date +%Y%m%d%H%M%S).sql`. Fayl oxirida `PostgreSQL database dump complete` bo‘lsin. 5-band takrorlansa yangi fayl hosil bo‘ladi: qaytish uchun migratsiyadan oldingi, ya’ni **birinchi** zaxira va birinchi urinishdagi commit kerak.
   4. `git switch main` (bu maktab hubi pilot shoxida turadi; 3-banddagi eski commit switch’dan **oldin** yozib olinadi, aks holda qaytish nishoni adashadi), so‘ng `git pull --ff-only`, `NETSCHOOL_REVISION=$(git rev-parse HEAD) docker compose up -d --build` (`COMPOSE_FILE` da kerakli overlay’lar bilan), `/api/v1/healthz` 200 (`status=ok`, `db=ok`).
   5. Har administrator o‘zi ishlatadigan brauzerda paneldan bir marta chiqib, qayta kiradi. Shundan keyin begona odamning xato parollari uning kirishini bloklamaydi ([ADR 0004](../adr/0004-school-hub-api.md)).
   - Yig‘ish yoki `healthz` yiqilsa, **vazifani yoqmang**: eski commit’ga qaytilgan checkout’da eski skript turadi va PC relizi yuboradi. `docker compose ps` va `logs` dan sababni toping.
   - Merge bilan `0043` va undan keyingi migratsiyalar keladi va ular faqat oldinga yuradi. Ular yurgan bo‘lsa, yo xatoni tuzatib oldinga boring, yo [bazani zaxiradan tiklang](migration-e-release.md#bazani-zaxiradan-tiklash) (`<fayl>` — 3-banddagi birinchi zaxira), so‘ng `COMPOSE_FILE` dan `compose.go.yaml` ni olib tashlab `git reset --keep <eski commit>` (checkout `main` da qoladi, qayta urinishdagi `git pull` ishlaydi) va `docker compose up -d --build`.
6. Vazifani yoqishdan oldin hammasi bajarilsin: `git rev-parse HEAD` merge qilingan commit’ga (`git rev-parse origin/main`) teng; `grep -c pcReleaseEnabled scripts/auto-update/lib.mjs` 0 emas (diskda yangi skript); `state.json` da `release` va `pendingDeploy` yo‘q; plist yoki unit muhitida `NETSCHOOL_AUTO_UPDATE_PC` berilmagan (yoqadigan yagona qiymat `on`).
7. Yoqing. macOS: `launchctl enable gui/$(id -u)/uz.netschool.auto-update`, so‘ng `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/uz.netschool.auto-update.plist`. Linux: `sudo systemctl enable --now netschool-auto-update.timer`.

### Dalil va yopish

`docs/poc/templates/migration-evidence.json` dan `results/<sana>-f07.json`: `F07.tiklash`, `F07.n-1`, `F07.resurs` (`environment: staging`, `conditions.hosts`) va alohida `results/<sana>-f07-reja.json` da `F07.reja` (`environment: decision`). Har qadam `stat: count`, `unit: ta`, `limit: 0`, `value` = bajarilmagan shartlar soni. [Darvozalar](migration-gates.md) katagi faqat `value` 0 va imzolangan bayonnoma bilan `passed (results/<sana>-f07.json#<qator ID>)` (`F07.reja` uchun `results/<sana>-f07-reja.json#F07.reja`) qilinadi. So‘ng `node scripts/poc/criteria.mjs gate F07` kod 0.
