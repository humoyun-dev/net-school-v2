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
