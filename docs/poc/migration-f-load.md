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
3. Uchta PC va o‘qituvchi PC’sidan NetProbe RTT (tayyor bo‘lgach), chrony offsetlari bayonnomaga yoziladi.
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
- 30 ta haqiqiy PC ham ulanadi (F01 xonasi). Qolgan qurilmalar DeviceHost agentlari.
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
- Claim ham daqiqasiga 30 ta: 1 000 token claim qilish bir IP dan 34 daqiqadan kam emas. DeviceHost agentlari tokenlarni daqiqasiga 28 tadan oshirmay claim qiladi, yoki yuk mashinasi bir nechta IP dan ishlaydi. Agentlar tayyor bo‘lmaguncha bosqich boshlanmaydi.

**Yig‘ishtirish.** Sinovdan keyin:

```sh
node scripts/migration/load-seed.mjs --lab-hub --origin https://<lab hub> --ca hub-ca.pem --user <admin> --cleanup ~/seed-300.json
```

Bu API orqali faqat shu seed yaratganlarni olib tashlaydi: xonalardagi qurilmalar o‘chiriladi, kutilayotgan tokenlar bekor qilinadi, o‘qituvchilar xonadan olinadi va o‘chiriladi (`disabled`). Seed boshqa hub uchun bo‘lsa yoki nomlar prefiksga mos kelmasa to‘xtaydi. API da bino va xonani o‘chirish yo‘q: `f02` binosi va `f02-rNNN` xonalari bo‘sh qobiq bo‘lib qoladi (zararsiz, keyingi seed ularni qayta ishlatadi). To‘liq o‘chirish faqat **lab bazasida**: lab hubning bazasini tashlab qayta yarating (`DROP DATABASE <lab baza>; CREATE DATABASE <lab baza>;`, so‘ng hubni migratsiya bilan ishga tushiring). Jonli bazada hech qachon. `seed.json` ni ham o‘chiring (tokenlar).

`seed.json` shakli (`netschool-load-seed/1`) DeviceHost `agents --manifest` buyrug‘ining kirishi: `origin`, `site{id,name}`, `rooms[]{id, name, teacher{id,username}, claimed, enrollments[]{id, token, expiresAt}}`. Har agent bitta tokenni claim qiladi va holat hamda xabar vaqtlarini stdout ga JSON qator qilib yozadi. DeviceHost (`tests/migration/DeviceHost/`, `build-device-host.sh --rid linux-x64`) D shoxida: bu shoxda yo‘q, `agents` rejimi D shoxi birlashgandan keyin qo‘shiladi. Shu paytgacha agentlar sinov mijozlari (`f-agents.ts`).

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

**1 000 mijoz Mac’da: tugamagan (ochiq).** 1 020 agent (`F02_ROOMS=34`) ikki marta yurgizildi, ikkalasida ham hamma kvitansiya kelmadi va dalil yozilmadi: 240 s da 18 915 / 20 400 (~79 kvitansiya/s), 375 s da (vaqt chegarasi 120 s + 0,25 s x agent) 16 303 / 20 400 (~43/s). Sabab isbotlanmagan: bitta Node jarayoni ~40 000 imzolangan so‘rovni yuboradi, shuning uchun bu agent mashinasining (harness) chegarasi bo‘lishi mumkin, hubning yo‘qotishi emas, lekin hub ham yetib bormagan bo‘lishi mumkin. Natijani muvaffaqiyat deb o‘qimang. 1 000 bosqichi alohida Linux x64 yuk mashinasida va DeviceHost agentlari bilan o‘tkaziladi (S2). Mac’da 300 bosqichi tugaydi (10 xona, 6 000 nishon, K10 = K11 = K12 = 0).
