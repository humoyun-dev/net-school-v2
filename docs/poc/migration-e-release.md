# E bosqichi runbook: reliz va ko'chirish

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md). Bu hujjat E bosqichining qo'shma fizik sessiyalari (S1) uchun. Hozir **E01**, **E03**, **E04**, **E05** va **E06** bo'limlari bor (E02 qadamlari [o'qituvchi README](../../packaging/windows/teacher/README.md#skript-bilan-e02) da). Sessiya tartibi quyida.

## S1 · Qo'shma sessiya tartibi

**Hali o'tkazilmagan.** Kirish: 1–3 Windows x64 PC (Pro va Home), bir martalik toza VM, hub kompyuteri va ajratilgan staging, o'qituvchi, IT mas'uli, hub mas'uli, QA va egasi (imzolash tokeni uchun). Vaqtlar **taxminiy**, o'lchanmagan.

**S1 dan oldin (sessiyadan tashqari):**

- Imzolangan N va N−1 (talaba va o'qituvchi): `sign --release`, `verify --release`, `bundle --release`. N−1 D18 yoki keyingi reliz. Tashkilot sertifikati hali olinmagan, usiz 1, 4, 5 va 6-qadam boshlanmaydi.
- [`migration-d-windows.md`](migration-d-windows.md) (D bosqichining fizik runbook'i) yozilgan, hamma qatori ochiq. Paneldan o'rnatish qatorlari imzolangan paket yoki laboratoriya sertifikatini talab qiladi.

| № | Qadam | Qayerda | Taxminiy vaqt | Yopadi |
| --- | --- | --- | --- | --- |
| 1 | B06: video kechikishi, xizmatning 15 daqiqalik CPU/RAM sarfi (SYSTEM), imzolangan paketni oflayn o'rnatish va qaytarish | [Navbatdagi qabul](../superpowers/plans/2026-12-20-dotnet-go-migratsiya.md#navbatdagi-qabul), 3-band | 2 soat | `B06.video`, `B06.xizmat`, `B06.paket` |
| 2 | D bosqichining fizik sinovlari | [`migration-d-windows.md`](migration-d-windows.md) | 4–6 soat (3-izoh) | darvoza qatori yo'q |
| 3 | E01 fizik bandlari | [E01](#e01--funksiyalar-va-audit-kamchiliklari) | 4 soat | `E07.p1` (quyidagi 1-izoh) |
| 4 | E02: imzolangan juftliklarni Windows'da oflayn tekshirish | [`check-signed.ps1`](../../packaging/windows/teacher/README.md#windowsda-oflayn-tekshiruv) | 1 soat | `E07.imzo` |
| 5 | E04: o'rnatish, yangilash, olib tashlash (Pro va Home) | [E04](#e04--platformalar-boyicha-reliz-sinovi) | 2–3 soat | bayonnoma |
| 6 | E05: uch qaytish yo'li | [E05](#e05--n1-ga-qaytish) | 2 soat | `E07.qaytish` |
| 7 | E06: ruxsat va maxfiylik | [E06](#e06--ruxsat-va-maxfiylik) | 1 soat | `E07.ruxsat` |
| 8 | E03: staging'da ko'chirish (hub kompyuterida, boshqa qadamlar bilan parallel mumkin; 2-izoh) | [E03](#e03--malumotlarni-kochirish) | 1–2 soat | `E07.migratsiya` |
| 9 | Dalil va indekslar, `node scripts/poc/criteria.mjs gate E07` | [darvozalar](migration-gates.md) | 1 soat | kod 0 |

Jami taxminan 3 ish kuni. `gate E07` kod 0 bermaguncha F bosqichi boshlanmaydi.

**Egasi hal qilishi kerak (S1 dan oldin):**

1. `E07.p1` barcha 11 P1 `yopiq (dalil)` bo'lishini talab qiladi. 10 va 11 (ikkalasi P1) ning fizik qadami esa S3 va `prep/f07-rollout` ga bog'langan, S3 esa `gate E07` dan keyin: hozirgi matn bo'yicha E07 yopilmaydi. 13, 16, 23, 24 uchun S1 qadamlari hali taklif.
2. Rejaning S1 qamrovida E03 yo'q, lekin `gate E07` `E07.migratsiya` ni talab qiladi. Shu sabab u 8-qadamga qo'shildi.
3. 2-qadamning 4–6 soati runbook yozilishidan oldin qo'yilgan. Runbook'da 129 qator bor, 4 tasi 30 PC talab qiladi va S1 ning 1–3 PC'siga sig'maydi: vaqt va joyni qayta belgilash kerak.

## E01 · Funksiyalar va audit kamchiliklari

24 band ([audit jadvali](../superpowers/plans/2026-12-21-migratsiya-audit-dalillari.md)): 11 ta P1 va 13 ta P2. Jadvalning «.NET/Go dalili» va «Holat» ustunlari `scripts/migration/e01_audit.py` natijasidan yoziladi, qo'lda tahrirlanmaydi (S1 dagi `yopiq (dalil)` va egasi qaroridagi `cheklangan (qaror)` bundan mustasno).

### Holat qoidalari

| Holat | Ma'nosi |
| --- | --- |
| `ochiq` | E01 lokal holatlari o'tmagan yoki yo'q. Sabab va qayta yurgizish shoxi jadvalda |
| `lab (dalil)` | Lokal holatlar Mac'da o'tdi. Bu **mashq**: kod ham, dalil ham fizik emas |
| `yopiq (dalil)` | Faqat S1 da: `windows-pc` bayonnomasi va dalil fayli bilan. Yig'uvchi bu holatni yozmaydi |
| `cheklangan (qaror)` | Faqat P2. Egasi qarorni tasdiqlagan bo'lsa |

P1 band hech qachon Mac yurishi bilan yopilmaydi. Barcha 11 P1 `yopiq (dalil)` bo'lgach `E07.p1` darvoza qatori to'ldiriladi ([darvozalar](migration-gates.md)).

### Lokal yurgizish (Mac)

```sh
source ~/.netschool/migration-lab/env.sh
# Sinalayotgan daraxt uchun Go binari (REPO va noyob nom shart):
REPO=<daraxt> ~/.netschool/migration-lab/go-build.sh <nom>
export MIGRATION_GO_HUB=~/.netschool/migration-lab/bin/hub-<nom>
export MIGRATION_DEVICE_HOST=<.NET DeviceHost binari>   # band 18 uchun, bo'lmasa o'tkazilmaydi (ochiq)
# DeviceHost: sh scripts/migration/build-device-host.sh <katalog>, keyin MIGRATION_DEVICE_HOST=<katalog>/NetSchool.DeviceHost
REPO=<daraxt> python3 scripts/migration/e01_audit.py run --apply
scripts/migration/e01-band12.sh                         # band 12 (docker, nsmig-e01), run dan oldin
python3 scripts/migration/e01_audit.py check            # hujjat va test nomlari mosligi
```

- `REPO`: vitest va yopuvchi fayllar qaysi daraxtda tekshirilishi. E01 test fayllari (`apps/api/test/migration/e01-*.e2e.ts`) u yerda bo'lishi shart.
- Yo'li hali yo'q bandlar (`power-actions`, dars fayllari, `software/actions`, kampus) **yiqiladi**. O'tkazib yuborilgan test ham `ochiq` o'qiladi. Yo'l paydo bo'lgach ssenariy yozilmaguncha ham yiqiladi.
- Lab dalili `~/.netschool/migration-lab/evidence/e01-*.json` ga yoziladi (`environment: lab`, holat har doim `partial`). `docs/poc/results/` ga tushmaydi.
- Compose mashqlari faqat `scripts/migration/nsmig-compose.sh nsmig-e01 <compose argumentlari>` orqali. Jonli `netschool` loyihasi, `~/.netschool/hub-ca.key` va 172.31.250.0/24 tarmog'i ishlatilmaydi.
- Band 12: `e01-band12.sh` `nsmig-e01` ichida 256 MiB dan katta haqiqiy `pg_dump` oqimini yozadi, alohida bazaga tiklaydi va `restore-check.sh` ni yuritadi. Skript o'zgarsa, eski lab dalili hisobga olinmaydi.
- Qayta yurgizish: yo'llar C shoxidan (C12, C13, C14, C17) va D shoxidan kelgach shu buyruqlar o'sha daraxtda `REPO=<daraxt>` bilan takrorlanadi.

### Fizik qadamlar (S1)

Har band uchun: `docs/poc/templates/migration-protocol.md` dan nusxa `docs/poc/results/<sana>-e01-<band>-manual.md` ga, to'ldiriladi (reliz, qurilma ID si, imzo roli). Qurilma ID si va hostname yoziladi, o'quvchi ismi yozilmaydi.

**Dalil yozish va bandni yopish** (har band uchun, qadamlari bajarilgach):

1. Bayonnomani to'ldiring.
2. O'zingiz o'lchagan qiymatlarni bering (hech birining standart qiymati yo'q):

   ```sh
   python3 scripts/migration/e01_audit.py record 02 --date <sana> --environment windows-pc \
     --hub <versiya> --student <versiya> --teacher <versiya> --device <PC ID> \
     --expected <tekshiruvlar soni> --observed <kutilgandek chiqqani> --value <ochiq nosozliklar soni>
   ```

   `--device` takrorlanadi. Versiyalar bayonnomaning «Reliz:» qatoridagidek. Dalil `results/<sana>-e01-<band>.json` ga yoziladi. `--value` 0 emas, `--observed` `--expected` ga teng emas, bayonnoma bo'sh yoki relizi boshqa, qurilma nomida Mac, Wine yoki lab belgisi bo'lsa, fayl yozilmaydi va band `ochiq` qoladi (nosozlik bayonnomada turadi). Mavjud dalil ustidan yozilmaydi.
3. Audit jadvalida band qatorining «.NET/Go dalili» katagiga buyruq chiqargan `results/<sana>-e01-<band>.json#E01.<band>` ni qo'shing, «Holat» ni `yopiq (dalil)` qiling.
4. `python3 scripts/migration/e01_audit.py check` `mos` chiqarishi shart. Bayonnoma, dalil va audit qatorini birga commit qiling.

Bu buyruq lab (Mac, Wine) mashqida ishlatilmaydi: lab dalilini `run` yozadi. Buyruq qiymatlar rostligini tekshira olmaydi, buning uchun o'lchagan odam javob beradi.

**Band 02 (P1) · eski darsning majburiy qayta yuklashi**
1. Windows PC'da talaba ilovasi va MeshAgent ishlayotgan bo'lsin. Xonada A darsini boshlang: «Darsni boshlash».
2. «Darsni tugatish» → «Tugatish va qayta yuklash». Qayta yuklash vaqti ko'rinadi.
3. Qayta yuklashdan oldin xonada B darsini boshlang.
4. Kuting: A uchun belgilangan vaqt o'tadi. PC qayta yuklanmaydi, ikkinchi (majburiy) bosqich bajarilmaydi.
5. Yozing: PC ID, A va B vaqtlari, quvvat navbatida A buyrug'i yo'qligi.

**Band 04 (P1) · talaba ishi boshqa darsga tushadi**
1. .NET talaba ilovasida fayl tanlash oynasini A darsida oching, fayl tanlamang.
2. O'qituvchi A ni tugatib, B ni boshlaydi.
3. Oynada faylni yuboring: hub rad etadi, fayl B o'qituvchisiga ko'rinmaydi.
4. Boshqa yuklashni boshlang va yuklash paytida darsni tugating: tayyor fayl qolmaydi.
5. Yozing: PC ID, ikkala dars, B o'qituvchisi ro'yxatida A ishi yo'qligi.

**Band 06 (P2) · yuklab olishdagi uzilish**
1. PC'da `D:` diskini to'ldiring (faqat sinov uchun ajratilgan bo'lim).
2. O'qituvchi faylni yuboradi. PC'da to'la disk sababi ko'rinadi, yuklash takrorlanmaydi.
3. Joy bo'shating, tarmoqni yuklash o'rtasida uzing va qayta ulang: fayl to'liq va bir marta saqlanadi.

**Band 09 (P2) · eski oyna yangi taqdimotni to'xtatadi**
1. Bitta o'qituvchi ikki brauzer oynasida panelni ochadi (LiveKit va PC ulangan).
2. Birinchi oynada taqdimotni boshlang, ikkinchisida yangisini boshlang.
3. Eski (birinchi) oynani yoping: PC'da yangi taqdimot ko'rinishda qoladi.

**Band 15 (P1) · eski versiyaga qaytilsa ham panel muvaffaqiyat ko'rsatadi**
1. Haqiqiy o'rnatuvchi bilan muvaffaqiyatli yangilash: ishlayotgan versiya, helper hisoboti va panel natijasi mos.
2. Yangilashni muvaffaqiyatsiz qiling (tasdiq fayliga yozishni to'sing). O'rnatuvchi `rolled_back` deydi.
3. Panel ham `rolled_back` ko'rsatadi, versiya eskisida.

**Band 19 (P2) · xizmat qayta boshlanganda o'rnatish takrorlanadi**
1. Dastur o'rnatishni boshlang. O'rnatish oxirida Windows xizmatini qayta boshlang.
2. Paket bir marta o'rnatiladi, natija hubga yetadi. Unix qismi cheklanadi (Unix PC yo'q).

**Band 22 (P1) · ruxsatsiz yozuv (A05)**
Imtihon yozuvi o'chiq PC'da (u darssiz ham yozadi).
1. Ruxsatli darsda: video yoziladi va admin uni panelning «Dars yozuvlari» sahifasida ochadi. PC ekranida yozuv haqida hech narsa ko'rinmaydi: belgi ham, xabarnoma ham yo'q (egasi qarori 2026-12-23, [ADR 0030](../adr/0030-screen-recording.md)).
2. Darsdan tashqarida, oflayn kirishda, qayta ishga tushganda va ruxsat tugagach: yangi video yaratilmaydi.
3. Yozing: PC ID, har holat uchun `D:` dagi yangi fayllar soni (0 bo'lishi shart).

**Band 13, 16, 23, 24 (P1) · alohida PC qadami yo'q.** Brief ularga fizik qadam bermagan, lekin P1 faqat S1 da yopiladi. Taklif: S1 da C/D shoxlaridagi Go hub bilan (hub kompyuterida, staging bazasida) `REPO=<daraxt> python3 scripts/migration/e01_audit.py run --apply` takrorlanadi. 13 uchun Windows x64 PC'li aralash park, 23 va 24 uchun haqiqiy arxiv diski (24: diskni ajratib qayta ulash, Go hubini qayta ishga tushirish). Natija `windows-pc` bayonnomasi va `E01.<band>` dalili bilan yoziladi. Bu qadamlar TAKLIF, egasi tasdiqlamagan (13, 16, 23, 24).

**Boshqa bandlar** (qisqa): 01 Go hub panelida soni teng ikki xona, tanlov almashganda qayta tasdiq so'raladi. 10 va 11 S3 da hub kompyuterida qo'lda reliz sikli (11 `prep/f07-rollout` qo'llangunicha ochiq).

### P2 qarorlari

Quyidagilar **tavsiya**, egasi tasdiqlamagan. `cheklangan (qaror)` faqat tasdiqdan keyin yoziladi.

- Tuzatish: 03, 05, 06, 07, 08, 09, 12, 14, 17, 18.
- 19: Windows tuzatiladi, Unix cheklanadi. 20: Unix PC yo'q (2026-12-14 qaror: laboratoriyada faqat Windows), cheklash. 21: ChromeOS kampus doirasida emas, cheklash.

### Ma'lum bo'shliqlar (C va D uchun topilmalar)

- **Band 07 (egasi tasdiqlashi kerak: ≤3 request / 60 s vs 25 s wait cap).** Audit «60 s da ≤ 3 so'rov» deydi. Kutish chegarasi 25 s, shuning uchun 60 s oynada YUBORILGAN so'rovlar 4 ta (nusxa va 0/25/50 s dagi uzoq so'rovlar), tugagan javoblar 3 ta. Asosiy test (aylanish yo'q, bitta nusxa, tugagan javoblar ≤ 3, birinchi hodisa yetadi) o'tadi, aynan «yuborilgan ≤ 3» testi qizil, shuning uchun band `ochiq`. Egasi talqinni tasdiqlaguncha (yoki audit so'zi o'zgartirilguncha) band yopilmaydi.
- **Band 23/24** oxirgi tozalash vaqti va hisob Go jurnalida (`checkedAt=… removed=N`), HTTP yoki bazada emas. O'qib bo'lmaydigan arxivda tozalash o'tishi xato bilan tugaydi (`maintenance ishchisi tick xatosi`) va `checkedAt` yozilmaydi. Panelda ko'rinishi uchun C shoxida alohida ish kerak. E01 mahsulot kodini yozmaydi.
- **Yozilmagan ssenariylar** (probe): 02, 03, 05, 06, 11, 13, 14 va 10 ning Compose qismi. Ular `E01_PROBE=1` da (yig'uvchi o'rnatadi) ro'yxatga kiradi va yiqiladi, oddiy `vitest run --project migration` ularni ko'rmaydi (CI qizarmasin). Go yo'llari paydo bo'lgach ssenariylar yozilishi kerak: 13 va 14 uchun avval NestJS'ga qarshi (`apps/api/test/self-update.test.ts` sozlamasi) sinab ko'rish tavsiya etiladi.
- **Band 20** mavjud `native/helper/internal/software` testi linux/arm64 `golang` konteynerida yurdi va o'tdi. E01 qo'shimchasi (`packaging/linux/student` konteynerlarida uch xil natija) bajarilmagan.
- **Band 18** lab `DeviceHost` binari manbasi (D commiti) noma'lum: dalilda `sourceCommit: noma'lum` yozilgan. S1 da D relizi bilan qayta yuriting.

## E03 · Ma'lumotlarni ko'chirish

`scripts/migration/data-check.sh` tiklangan bazani va saqlangan fayllarni manba bilan solishtiradi (M18 = yo'qolgan qator + yo'qolgan fayl). Mac'dagi sinov **mashq**: hech bir darvozani yopmaydi.

```sh
data-check.sh <manba DSN> <bo'sh DSN> <manba fayllar> <nishon fayllar> --out <json> [--environment lab|staging]
```

Ketma-ketlik: [`restore-check.sh`](migration-restore.md) manbani bo'sh nishonga tiklaydi, `netschool-admin migrate` faqat nishonda yuradi, so'ng solishtiriladi:

- `public` dagi har jadval: qatorlar soni, kalitlar `md5`, manba ustunlari bo'yicha mazmun `md5`, FK. Yangi migratsiya jadvali bo'sh bo'lishi shart;
- `lesson_files`, `lesson_recordings`, `software_packages` va oboi rasmi (`policy_versions`) fayllari: hajm va SHA-256. Manbada ham yo'q fayl xato hisoblanadi, ro'yxatdan chiqqan va hech kim kutmayotgan NetSchool relizidan tashqari: uni hub o'zi tozalaydi (ADR 0018);
- qatori yo'q fayllar `orphans` deb sanaladi, yo'qotishga kirmaydi.

| Kod | Ma'nosi |
| --- | --- |
| 0 | Yo'qotish yo'q |
| 1 | Farq bor: jadval nomi yoki fayl kaliti chiqadi |
| 2 | Tayyorgarlik yoki vosita xatosi: hech narsa isbotlanmagan |

`DATA_CHECK_VERIFY_ONLY=1` tiklamaydi va migratsiya qilmaydi: ko'chirilgan nishonni qayta solishtiradi (masalan, fayl qayta nusxalangach). `--environment staging` bilan birga rad etiladi: dalil to'liq yurishdan yoziladi. DSN'ga parol yozmang (skript rad etadi), `PGPASSWORD` ishlating. Qolgan sozlamalar skript boshida.

### Lokal sinov (Mac)

`TEST_DATABASE_URL` bir martalik PostgreSQL'ni, `MIGRATION_GO_HUB` Go hub binarini ko'rsatadi. PG konteynerda bo'lsa `MIGRATION_GO_ADMIN_LINUX` ga `netschool-admin` ning linux binari beriladi, aks holda `MIGRATION_GO_ADMIN` ga host binari. Ular berilmasa test **o'tkazib yuboriladi** (`skipped`), bu o'tdi degani emas.

```sh
export MIGRATION_GO_ADMIN_LINUX="$(mktemp -d)/netschool-admin"
(cd apps/hub-go && GOOS=linux CGO_ENABLED=0 go build -o "$MIGRATION_GO_ADMIN_LINUX" ./cmd/netschool-admin)
pnpm exec vitest run --project migration apps/api/test/migration/e03-data.e2e.ts
```

### Fizik qadamlar (S1, staging)

Hub kompyuterida, bitta terminalda. **Ma'lumot bu kompyuterdan chiqmaydi**: nusxa, log va xato matnini hech qayerga yubormang. Kerak: git, docker, python3. Dars bo'lmagan vaqtda yuriting. Jonli hubning bazasi va volume'laridan faqat o'qiladi.

**Xato yoki `TO'XTANG` chiqsa to'xtang:** keyingi qadamga o'tmang, 9-qadam bilan tozalang.

0. Kodni **alohida nusxaga** oling. Jonli checkout'da boshqa branch'ga o'tmang: auto-update to'xtaydi va jonli hubning compose fayllari o'zgaradi. Hubga chiqadigan reliz branch'ini sinang: hozir `feat/dotnet-go-migration`, merge'dan keyin `main`. Ishlab chiqish kompyuterida fayl yasab, hub kompyuteriga ko'chiring (faylga faqat commit qilingan kod tushadi):

```sh
rel=feat/dotnet-go-migration
git bundle create ~/netschool-e03.bundle "$rel" && git rev-parse "$rel"
```

Hub kompyuterida (keyingi buyruqlarning hammasi shu nusxa ichida yuradi):

```sh
rel=feat/dotnet-go-migration
git clone -b "$rel" ~/netschool-e03.bundle ~/netschool-e03 && cd ~/netschool-e03 && git rev-parse HEAD
```

Ikkala commit bir xil bo'lishi shart, aks holda **to'xtang**. Shu commit 6-qadamda bayonnomaga yoziladi: keyinroq chiqadigan reliz boshqa commit'dan bo'lsa, E03 qayta yuritiladi.

1. Volume nomlari, jonli baza va diskni tekshiring. Bu tekshiruvsiz volume ulamang: noto'g'ri nom jimgina **bo'sh** volume yaratadi.

```sh
[ "$(docker inspect -f '{{.State.Running}}' netschool-postgres-1)" = true ] &&
docker volume inspect netschool_packages netschool_lesson-files netschool_recordings > /dev/null &&
docker run --rm -v netschool_packages:/v/packages:ro -v netschool_lesson-files:/v/files:ro -v netschool_recordings:/v/recordings:ro postgres:17 du -sh /v &&
docker exec netschool-postgres-1 psql -U postgres -d netschool -Atc "select pg_size_pretty(pg_database_size('netschool'))" &&
df -h "$HOME" || echo "TO'XTANG"
```

`netschool-postgres-1` ishlamayotgan bo'lsa (`TO'XTANG` chiqadi) **shu yerda to'xtang va uni yoqmang**: E03 faqat hub allaqachon ishlab turganda yuritiladi. Baza yoqilsa, auto-update 5 daqiqa ichida jonli hubni qayta yig'ib, bazasini migratsiya qilishi mumkin. Bo'sh joy fayllar va baza hajmi yig'indisining kamida 3 barobari bo'lsin; imij yig'ish uchun ham joy kerak.

2. Go hub imijini yig'ing (jonli imijlarga tegmaydigan nom):

```sh
docker build -f infra/compose/hub-go.Dockerfile -t nsmig-hub-go .
```

3. Bir martalik PostgreSQL oching:

```sh
e03=$(mktemp -d "$HOME/e03.XXXXXX")
docker run -d --name nsmig-e03-pg -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" postgres:17
until docker exec nsmig-e03-pg pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
docker exec nsmig-e03-pg psql -q -h 127.0.0.1 -U postgres -c 'create role netschool' -c 'create database manba' -c 'create database nishon'
```

4. Jonli bazadan **yangi zaxira** oling (`pg_dump` faqat o'qiydi), to'liqligini tekshiring va `manba` ga tiklang:

```sh
docker exec netschool-postgres-1 pg_dump -U postgres -d netschool > "$e03/backup.sql" &&
tail -n 12 "$e03/backup.sql" | grep -q 'database dump complete' &&
docker exec -i nsmig-e03-pg psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d manba < "$e03/backup.sql" > /dev/null &&
echo "manba tiklandi" || echo "TO'XTANG: zaxira yoki tiklash"
```

5. Fayllarni oling: volume'lar faqat o'qish uchun ulanadi. `nishon` fayllari `tar` zaxirasidan tiklanadi.

```sh
mkdir -p "$e03"/manba/{packages,files,recordings} "$e03/nishon"
for v in packages:packages lesson-files:files recordings:recordings; do
  docker volume inspect "netschool_${v%:*}" > /dev/null &&
  docker run --rm -v "netschool_${v%:*}:/from:ro" -v "$e03/manba/${v#*:}:/to" postgres:17 \
    sh -c 'cp -r /from/. /to/ && chown -R "$1" /to' sh "$(id -u):$(id -g)" ||
  { echo "TO'XTANG: netschool_${v%:*}"; break; }
done
tar -C "$e03/manba" -cf "$e03/files.tar" . && tar -C "$e03/nishon" -xf "$e03/files.tar" || echo "TO'XTANG: tar"
```

Zaxiradan keyin o'chirilgan fayl (muddati o'tgan yozuv yoki dars fayli) `manbada yo'q` deb chiqadi. Shunday bo'lsa dalil yozmang: 9-qadam bilan tozalang va 3-qadamdan boshqa `--out` nomi bilan takrorlang (skript mavjud dalil faylini qayta yozmaydi).

6. Bayonnomani tayyorlang: `docs/poc/templates/migration-protocol.md` dan nusxa `docs/poc/results/<sana>-e03-manual.md`. `- Reliz:` va `Imzo yoki tasdiq (rol):` qatorlarini to'ldiring. "Kuzatuvlar va og'ishlar" bo'limiga sinalgan branch va commit'ni (0-qadamdagi to'liq xesh) hamda shu gapni yozing:

> `lostFiles = 0` bu yurishda faqat manba bazasidagi qatorlar manba fayllariga mosligini va `tar` orqali nusxalash butunligini isbotlaydi. Hubning zaxira va tiklash tartibi hamda Go hubning fayllarni o'qishi bu bilan sinalmagan.

7. Tekshiruvni yuriting. `<...>` o'rniga haqiqiy qiymatlarni yozing. `--host` — hub kompyuterining ID si. Unda `mac`, `macbook`, `darwin`, `wine` yoki `nsmig` kabi mashq belgisi bo'lsa skript rad etadi.

```sh
RESTORE_CHECK_DOCKER_NETWORK=container:nsmig-e03-pg \
DATA_CHECK_ADMIN='docker run --rm --network container:nsmig-e03-pg -e DATABASE_URL -e PGSSLMODE=disable nsmig-hub-go netschool-admin' \
bash scripts/migration/data-check.sh \
  postgresql://postgres@127.0.0.1:5432/manba postgresql://postgres@127.0.0.1:5432/nishon \
  "$e03/manba" "$e03/nishon" --environment staging \
  --hub <versiya> --student <versiya> --teacher <versiya> --protocol results/<sana>-e03-manual.md \
  --host <ID> --out docs/poc/results/<sana>-e03.json
```

`PGSSLMODE=disable` faqat shu konteyner ichidagi `127.0.0.1` ulanishi uchun: bir martalik bazada TLS yo'q ([`compose.go.yaml`](../../infra/compose/compose.go.yaml) ham ichki tarmoqda shunday). DSN'larda parol yo'q: skript parolli DSN'ni rad etadi (parol kerak bo'lsa `PGPASSWORD`).

8. Natijani kiriting. Chiqish kodi 0 bo'lsa: `docs/poc/templates/migration-evidence.json` dan `E07.migratsiya` qadamli dalil yozing (`value` = bajarilmagan shartlar soni, 0). Kod 1 yoki 2 bo'lsa qatorni `passed` qilmang. Dalil fayllari alohida nusxadagi `~/netschool-e03/docs/poc/results/` da turadi: faqat shu JSON va bayonnomalarni ishlab chiqish daraxtiga ko'chiring, [darvozalar](migration-gates.md) qatoriga bog'lang va o'sha yerda commit qiling. M18 F07 da maqsadli serverda yana bir marta yopiladi.

9. Tozalang (nusxalar va `backup.sql` o'chadi, jonli volume'larga tegilmaydi):

```sh
docker rm -f -v nsmig-e03-pg
docker run --rm -v "$e03:/e03" postgres:17 sh -c 'rm -rf /e03/*'
rmdir "$e03"
```

Dalil fayllarini ko'chirib bo'lgach `~/netschool-e03` va `~/netschool-e03.bundle` ni o'chirishingiz mumkin.

## E04 · Platformalar bo'yicha reliz sinovi

Ikki reliz nomzodi (N−1 va N) o'rnatiladi, yangilanadi va olib tashlanadi. Mac'dagi Wine yurishi **mashq**: hech bir darvozani yopmaydi, `results/` ga hech narsa yozilmaydi.

### Lokal mashq (Mac)

Kirish: [`release-dotnet.mjs`](../../packaging/windows/teacher/README.md) bilan yasalgan, `verify` dan o'tgan reliz kataloglari. N−1 ning versiyasi N nikidan kichik (N−1 ni eski commitdan `prepare --source-rev` bilan yig'ish mumkin). Lab kalitlari va kataloglar repodan tashqarida. `$n1` va `$n` talaba, `$t` o'qituvchi reliz katalogi.

**1. Talaba: Electron/WebView2 skani** (host):

```sh
sh scripts/migration/package-scan.sh \
  "$n1/setup/NetSchool-Student-Setup.exe" "$n1/staged/NetSchool-Student.msi" \
  "$n/setup/NetSchool-Student-Setup.exe" "$n/staged/NetSchool-Student.msi"
```

Kutilgani 0 (D18 paketida `NetSchool.Watch.exe` yo'q). 2-qadamdagi `check-wine.sh` skan natijasini tekshirmaydi, shuning uchun bu buyruqni alohida yurgizing.

**2. Talaba: o'rnatish, yangilash, olib tashlash** (tarmoqsiz x64 Wine). Avval `$w` ga Wine nusxalari yasaladi: ulardan xizmatni ishga tushirish biti olib tashlanadi, chunki Wine .NET xizmatini ishga tushira olmaydi va o'rnatish bekor bo'ladi.

```sh
w=$(mktemp -d)
docker run --rm --pull never --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/packaging/windows:/recipes:ro" -v "$n1:/n1:ro" -v "$n:/n:ro" -v "$w:/wine" netschool-teacher-pack:b04 \
  sh /recipes/student/check-build.sh wine /n1/staged/NetSchool-Student.msi /n/staged/NetSchool-Student.msi /wine
docker run --rm --init --pull never --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -v "$n1:/n1:ro" -v "$n:/n:ro" -v "$w:/wine:ro" -v "$PWD/packaging/windows/student/check-wine.sh:/check.sh:ro" \
  netschool-student-b04-wine timeout 1500s xvfb-run -a sh /check.sh release /n1 /n /wine
```

Kod 0 bo'lishi kerak. Skript tekshiradi:

- reliz katalogi: `release-manifest.json` bor, MSI va Setup `verify` dan keyin o'zgarmagan, `payload/` manifestga mos, N−1 < N;
- ikkala Setup `--verify-only` da ochiladi va ichidagi MSI xeshi relizniki;
- N−1 o'rnatiladi, N ga yangilanadi, N−1 ni ustidan o'rnatish rad etiladi, `NETSCHOOLROLLBACK=1` bilan N−1 ga qaytiladi, N qayta o'rnatiladi va olib tashlanadi;
- har o'rnatishdan keyin fayllar soni va SHA-256 mos;
- SCM da o'rnatishdan oldingi ro'yxatga nisbatan faqat `NetSchoolStudent` qo'shiladi (LocalSystem, avtomatik); olib tashlangach `sc query` 1060 va boshqa farq yo'q;
- MSI mahsulot qaydida faqat kutilgan versiya (yangilangach N−1 yo'q, olib tashlangach ikkalasi ham yo'q);
- `ProgramData\NetSchool` (Companion profili va `helper\` shaxs fayllari, sinov baytlari) har bosqichda bayt va fayl ro'yxati bo'yicha o'zgarmaydi.

**Wine'da sinalmaydi** (S1 da):

- Setup.exe orqali o'rnatish: tasdiq oynasi va imzo zanjiri;
- xizmatni ishga tushirish va to'xtatish, haqiqiy SCM xatti-harakati;
- x64 self-contained ilova va xizmatning ishga tushishi (D qarori 7: fayllar faqat xesh bilan tekshiriladi);
- D18 o'tishi: `NetSchoolHelper` va Electron'ning olib tashlanishi (xizmat ishga tushganda bajariladi, sinov ularni o'rnatmaydi);
- SYSTEM hisobida yuradigan xizmat va uning DACL'i (Wine saqlamaydi).

**3. O'qituvchi** (`check-build.sh` payload'dan sinov juftligini qayta yig'adi):

```sh
docker run --rm --pull never --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/packaging/windows/teacher:/recipe:ro" -v "$t:/r:ro" netschool-teacher-pack:b04 sh -ec '
    python3 /recipe/verify.py /r/payload /r/unsigned
    python3 /recipe/verify.py /r/payload /r/staged
    python3 /recipe/check-bundle.py /r/staged /r/setup
    sh /recipe/check-build.sh /r/payload /tmp/build'
sh scripts/migration/package-scan.sh "$t/setup/NetSchool-Teacher-Setup.exe" "$t/staged/NetSchool-Teacher.msi"
```

Skan 0 bo'lishi kerak. O'qituvchining o'rnatish sikli Mac'da sinalmaydi.

**Unix:** reliz kataloglarida Unix paketi yo'q, shuning uchun `packaging/linux/student` va `packaging/macos/student` tekshiruvlari qayta yurgizilmadi.

### Fizik qadamlar (S1)

Toza Windows 10/11 **Pro** va **Home** x64. Har bir PC uchun `docs/poc/templates/migration-protocol.md` dan nusxa `docs/poc/results/<sana>-e04-<PC nomi>-manual.md` ga to'ldiriladi (reliz versiyalari, sana, Windows nashri, qurilma ID si). Faqat yozma bayonnoma so'raladi: E04 ning dalil qadami (step ID) yo'q. [Darvozalar](migration-gates.md) jadvalida E04 uchun alohida qator yo'q: bayonnomani `E07.imzo` bayonnomasiga havola qilish TAKLIF, egasi tasdiqlamagan. Avval har bir juftlikni [`check-signed.ps1`](../../packaging/windows/teacher/README.md#windowsda-oflayn-tekshiruv) bilan tekshiring. Har bir qadamda chiqish kodi va davomiylikni yozing.

Talaba (administrator). Qadamlar **D18 paketini** talab qiladi. Xizmati qo'lda ishga tushadigan (demand start) paket bilan qadam o'tmasa, eski Companion'ni o'rnatib aylanib o'tmang: sinovni to'xtating va bayonnomaga yozing.

Hamma buyruqlar bitta administrator PowerShell oynasida. `$old` va `$new` N−1 va N reliz kataloglari (`setup\` va `staged\manifest.json` bilan):

```powershell
$old = 'D:\e04\n-1'
$new = 'D:\e04\n'
$m1 = Get-Content "$old\staged\manifest.json" -Raw | ConvertFrom-Json
$m2 = Get-Content "$new\staged\manifest.json" -Raw | ConvertFrom-Json
function Get-Expected($m) { "$($m.version) $($m.productCode) fayllar: $(@($m.files.PSObject.Properties).Count)" }
function Get-Installed {
    Get-ChildItem HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty |
        Where-Object DisplayName -eq 'NetSchool Student' | ForEach-Object { "$($_.DisplayVersion) $($_.PSChildName)" }
    "fayllar: $(@(Get-ChildItem "$env:ProgramFiles\NetSchool Student" -Recurse -File -Force -ErrorAction SilentlyContinue).Count)"
}
$identity = 'companion\device.json', 'companion\device.key', 'companion\hub-ca.pem',
    'helper\device.json', 'helper\helper.key', 'helper\hub-ca.pem'
$required = 'companion\device.json', 'companion\device.key', 'helper\helper.key'
function Get-Identity {
    $h = @{}
    foreach ($f in $identity) {
        $p = "$env:ProgramData\NetSchool\$f"
        if (Test-Path -LiteralPath $p -PathType Leaf) { $h[$f] = (Get-FileHash -LiteralPath $p -ErrorAction Stop).Hash }
    }
    $h
}
function Test-Identity($before) {
    $ErrorActionPreference = 'Stop'
    if (-not $before.Count) { throw "PROFIL: O'TMADI, 2-qadam xeshlari yo'q" }
    $after = Get-Identity
    $bad = 0
    foreach ($f in $identity) {
        if ($required -contains $f -and -not $after[$f]) { "$f yo'q"; $bad++ }
        elseif ($before[$f] -ne $after[$f]) { "$f farq qiladi"; $bad++ }
        elseif ($after[$f]) { "$f bir xil" }
    }
    if ($bad) { "PROFIL: O'TMADI" } else { "PROFIL: O'TDI" }
}
```

Profil tekshiruvi qurilma shaxsi fayllarini solishtiradi. `companion\device.json`, `companion\device.key` va `helper\helper.key` bo'lishi shart. `helper\device.json` va ikkala katalogdagi `hub-ca.pem` 2-qadamda bor bo'lsa, o'zgarmay qoladi (`hub-ca.pem` faqat enroll'ga CA berilganda yoziladi). Shu fayllardan biri 2-qadamda yo'q bo'lib, keyin paydo bo'lsa, bu ham farq: bayonnomaga yozing. `helper\` dagi boshqa fayllar (`lock.json`, `baseline.json`, `os-state.json`, jurnallar, yangilash belgilari) ish holati: yaxshi yangilashda o'zgarishi mumkin, solishtirilmaydi.

2, 3 va 5-qadam `PROFIL: O'TDI` chiqmasa o'tmadi. Talaba qadamlarida qizil xato chiqsa ham qadam o'tmadi.

1. N−1 ni o'rnating va «Ha» ni bosing. Chiqish kodi 0. `Get-Installed` bitta qayd beradi: versiya, mahsulot kodi va fayllar soni `Get-Expected $m1` bilan bir xil. `sc.exe qc NetSchoolStudent` da hisob SYSTEM.

```powershell
(Start-Process "$old\setup\NetSchool-Student-Setup.exe" -Wait -PassThru).ExitCode
Get-Installed
Get-Expected $m1
sc.exe qc NetSchoolStudent
```

2. Qurilmani hubga ulang, qurilma ID sini yozing. Self-contained x64 ilova va xizmat ishga tushishini belgilang (D qarori 7). So'ng profil xeshlarini oling. Shart fayllardan biri yo'q bo'lsa, `PROFIL: O'TMADI` chiqadi.

```powershell
$before = Get-Identity
Test-Identity $before
```

3. N ni o'rnating. Chiqish kodi 0. `Get-Installed` faqat N qaydini beradi, `Get-Expected $m2` bilan bir xil. N−1 versiyasi yoki kodi ko'rinsa, yangilash bo'lmagan. `Test-Identity` `PROFIL: O'TDI` yozadi. Qurilma ID si o'zgarmaydi.

```powershell
(Start-Process "$new\setup\NetSchool-Student-Setup.exe" -Wait -PassThru).ExitCode
Get-Installed
Get-Expected $m2
Test-Identity $before
```

4. Panelda shu qurilmaga «Xabar yuborish». Birinchi xabar tasdiqlanganini yozing.
5. Olib tashlang. Chiqish kodi 0, `Get-Installed` qayd bermaydi va fayllar 0, `sc.exe query NetSchoolStudent` 1060 qaytaradi. `Test-Identity` yana `PROFIL: O'TDI` yozadi.

```powershell
(Start-Process msiexec.exe -ArgumentList '/x', $m2.productCode, '/qn', '/norestart' -Wait -PassThru).ExitCode
Get-Installed
sc.exe query NetSchoolStudent
Test-Identity $before
```

O'qituvchi (joriy foydalanuvchi, administratorsiz):

1. N−1 Setup, so'ng N Setup. Fayllar soni va `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall` dagi qaydni (versiya) yozing. Ilova ochilishini belgilang.
2. Olib tashlang: qayd va ilova fayllari qolmaydi.

Ixtiyoriy avtomatik qism, faqat bir martalik domensiz VM da: N−1 va N ning `staged/` kataloglarini `$packages\previous` va `$packages\current` ga nusxalang, so'ng `check-windows.ps1 -Packages $packages -DisposableVM`. U D18 paketiga moslangan (`LocalSystem`, avtomatik), lekin Windows'da hali yurgizilmagan, release kataloglari bilan ham.

## E05 · N−1 ga qaytish

Qaytishning uch yo'li bor, ularning hech biri yangi mijoz kodini talab qilmaydi. Kompyuter yaxlit videoni bilmaydigan versiyada (0.9.10 va undan oldingi) 7 kundan ortiq qolsa, administrator `D:\NetSchool\yozuvlar\service\archive` (yoki `%ProgramData%\NetSchool\service\recordings\archive`) dagi `darslar` va `imtihonlar` papkalarini hamda `*_imtihon*.mp4` va `*_dars_*.mp4` fayllarini qo'lda o'chiradi: eski versiya ularni muddati o'tsa ham o'chirmaydi. Mac'dagi yurish **mashq**: hech bir darvozani yopmaydi, `results/` ga hech narsa yozilmaydi.

| Yo'l | Nima bo'ladi | Mac'da nima sinaladi | Mac'da nima sinalmaydi |
| --- | --- | --- | --- |
| 1. Avtomatik (D18) | N 3 daqiqada hubga yetmasa, drayver N−1 ni qaytaradi. Panelda «Yangi versiya ishlamadi, eskisi qaytarildi» | drayverning `msiexec /i N−1 NETSCHOOLROLLBACK=1` tranzaksiyasi (`check-wine.sh`) | drayverning o'zi, 3 daqiqalik kutish, `rolled_back` |
| 2. Bitta PC, operator | N olib tashlanadi va imzolangan N−1 Setup o'rnatiladi | o'chirish va N−1 MSI ni o'rnatish (`check-wine.sh rollback`) | Setup.exe oynasi, imzo zanjiri, xizmatning ishga tushishi |
| 3. Butun park | N−1 manbasidan versiyasi N dan katta reliz yig'ilib tarqatiladi | `prepare` tartib raqami (`release-gates.test.ts`), MSI yangilash (`check-wine.sh release`) | paneldan tarqatish, PC dagi o'z-o'zini yangilash |

**Fizik Windows'da majburiy tekshiruv (1-yo'l):** `NETSCHOOLROLLBACK=1` bilan qaytgandan keyin `msiexec` kodi, to'liq jurnal va Uninstall qaydi yig'ilsin: faqat N−1 qolishi kerak. `check-windows.ps1` bu yo'lni yurgizmaydi; Mac'dagi Wine yurishi Rosetta tufayli buni isbotlamaydi.

### Park bo'yicha qaytarish (3-yo'l)

N−1 manbasi o'zini yangilaydigan (D18 va keyingi) bo'lishi shart. Versiya N nikidan katta bo'ladi (masalan, N `0.9.1` bo'lsa `0.9.2`).

1. `node scripts/release-dotnet.mjs prepare --role student --version <N+1> --source-rev <N−1 commit> --update-pubkey <hubdagi UPDATE_PUBLIC_KEY>`. Tartib raqami `prepare` da tanlanadi va `prepare.json` ga yoziladi.
2. Odatdagidek `sign`, `stage`, `sign`, `verify --release`, `bundle --release` ([o'qituvchi README](../../packaging/windows/teacher/README.md#skript-bilan-e02)).
3. Panelda universitet administratori: «Dasturlar» sahifasida «Dastur qo'shish» bilan `.nsu` ni yuklang. So'ng shu reliz qatorida «Yangilash» ni bosing, xonani belgilang, «Bir vaqtda nechta kompyuter» ni kiriting va «Davom etish», «Tasdiqlash» ni bosing.

### Hubni N−1 ga qaytarish (Go)

Migratsiyalar faqat oldinga ketadi: baza N sxemasida qoladi. `api-migrate` dagi `netschool-admin migrate` jurnaldagi yangiroq qatorlarni ko'radi va hech narsa qo'llamaydi. N−1 hubi shu sxemada ishlashi har reliz oldidan lab sinovi bilan tekshiriladi:

```sh
source ~/.netschool/migration-lab/env.sh
REPO=<daraxt> ~/.netschool/migration-lab/go-build.sh <nom>              # N hub
REPO=<daraxt> ~/.netschool/migration-lab/go-build.sh previous <N−1 rev> # N−1 hub va uning migratsiyalari
export MIGRATION_GO_HUB=~/.netschool/migration-lab/bin/hub-<nom>
export MIGRATION_GO_HUB_PREVIOUS=~/.netschool/migration-lab/bin/hub-previous-<12 belgili sha>
pnpm exec vitest run --project migration apps/api/test/migration/hub-rollback.e2e.ts
MIGRATION_GO_HUB=$MIGRATION_GO_HUB_PREVIOUS pnpm exec vitest run --project migration apps/api/test/migration/go-pipeline.e2e.ts
```

`hub-rollback.e2e.ts` N−1 jurnali N jurnalining boshi ekanini tekshiradi va N−1 ni o'zi bilmaydigan yangiroq qator bor bazada ishga tushiradi. Reliz migratsiya qo'shmagan bo'lsa, shu qatorni sinovning o'zi yozadi (bunda sxema farqi yo'q). **Sinov yiqilsa, reliz eslatmasiga «N−1 ga qaytish bazani tiklashni talab qiladi» deb yoziladi.** Istisno: jurnal boshi mos kelmagani uchun yiqilsa, `<N−1 rev>` noto'g'ri tanlangan. `go-pipeline.e2e.ts` N−1 javoblarini N dagi NestJS bilan solishtiradi: u N da o'zgargan xatti-harakat tufayli ham yiqiladi, shuning uchun uning farqlari alohida o'qiladi.

Hub kompyuterida, darsdan tashqari vaqtda (hub ishlamayotgan bo'lsa darhol), egasi bilan. Ikki shart:

- shu juftlik uchun `hub-rollback.e2e.ts` o'tgan. O'tmagan bo'lsa, 3 va 4-bandlar orasida [bazani zaxiradan tiklang](#bazani-zaxiradan-tiklash);
- N−1 commit'ida Go image va `netschool-admin` bor: `git cat-file -e <N−1>:infra/compose/hub-go.Dockerfile && git cat-file -e <N−1>:apps/hub-go/cmd/netschool-admin/main.go && echo bor`. `bor` chiqmasa bu yo'l yo'q: [F07 §2](migration-f-load.md#2-n1-ga-qaytish-f07n-1), 1-band (NestJS'ga qaytish).

Buyruqlar `infra/compose` ichida. Avtomatik yangilash xizmati muhitida `COMPOSE_FILE` berilgan bo'lsa, avval ayni qiymatni `export COMPOSE_FILE=...` qiling.

1. Avtomatik yangilash vazifasini to'xtating va o'chirib qo'ying: [F07 §2](migration-f-load.md#2-n1-ga-qaytish-f07n-1) boshidagi tartib. Aks holda u 5 daqiqada yana N ga o'tkazadi.
2. Faol dars yo'q: `docker compose exec -T postgres psql -U postgres -d netschool -At -c "select count(*) from lessons where status = 'active'"` natijasi `0`. Hub allaqachon ishlamayotgan bo'lsa ([G runbook](migration-g-rollout.md) §6, 8-band), darslar `active` bo'lib qoladi: kutilmaydi, sonni bayonnomaga yozib davom eting.
3. N commit'ini yozib oling (`git rev-parse HEAD`) va baza zaxirasini oling: `docker compose exec -T postgres pg_dump -U postgres -d netschool > secrets/backup-netschool-n1-$(date +%Y%m%d%H%M%S).sql`. Fayl oxirida `PostgreSQL database dump complete` bo'lsin.
4. `git switch --detach <N−1>`, so'ng `NETSCHOOL_REVISION=$(git rev-parse HEAD) docker compose up -d --build`. `-f` bermang: u `COMPOSE_FILE` ni bekor qiladi va overlay'lar (`compose.go.yaml`, media) tushib qoladi. N−1 hubida NestJS ishlagan yoki unda `compose.go.yaml` yo'q bo'lsa, oldin `.env` va xizmat muhitidagi `COMPOSE_FILE` dan `compose.go.yaml` ni olib tashlang.
5. `/api/v1/healthz` 200 (`status=ok`, `db=ok`) va bitta xonaga xabar tasdig'i. N−1 da qolinsa, avtomatik yangilash egasining qarorisiz qayta yoqilmaydi.

#### Bazani zaxiradan tiklash

Faqat `hub-rollback.e2e.ts` shu juftlikda yiqilgan yoki N−1 hub bu bazada ishlamagan bo'lsa. **Zaxiradan keyingi yozuvlar yo'qoladi.** `infra/compose` ichida, avtomatik yangilash to'xtatilgan holda. `<fayl>` N o'rnatilishidan **oldingi** zaxira: `secrets/backup-netschool-auto-*.sql`, F07 zaxirasi yoki [tiklash](../handover/tiklash.md) 1-bo'limidagi dump (yurgizilmagan):

```sh
docker compose stop api &&
docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'alter database netschool rename to netschool_failed' -c 'create database netschool owner netschool' -c 'revoke connect on database netschool from public' &&
docker compose exec -T postgres psql -X -q --single-transaction -v ON_ERROR_STOP=1 -U netschool -d netschool < secrets/<fayl> || echo "TO'XTANG"
```

Birinchi xatoda to'xtang va `up` qilmang. Tiklash bitta tranzaksiya: u yiqilsa yangi `netschool` bo'sh qoladi, sababni tuzatib faqat oxirgi qatorni qayta yuriting. `alter database ... rename` ni qayta yurgizmang: `netschool_failed` asl ma'lumot.

Zaxira olingandan keyin tozalangan eski NetSchool relizi (ADR 0018) ro'yxatda qayta ko'rinadi, lekin fayli yo'q va o'rnatish `download_failed` beradi: uni Dasturlar sahifasida ro'yxatdan olib tashlang, kerak bo'lsa `.nsu` ni qayta yuklang.

**N ga qaytish.** `git switch main`, `git rev-parse HEAD` 3-banddagi commit'ga teng bo'lsin (teng bo'lmasa `git switch --detach <N>`). Ayni `up -d --build`, `healthz` va xabar tasdig'i. So'ng vazifani qayta yoqing: [F07 §4](migration-f-load.md#4-tarqatish-rejasi-va-auto-update-f07reja), 6 va 7-bandlar.

### Mijoz (Mac, Wine)

`$lab` ichida `n-1/` va `n/` talaba reliz kataloglari (`verify` dan o'tgan, E04 dagi kabi). Lab kalitlari repodan tashqarida.

```sh
# Wine nusxalari: xizmatni ishga tushirish biti olib tashlanadi (Wine .NET xizmatini ishga tushira olmaydi).
docker run --rm --pull never --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/packaging/windows:/recipes:ro" -v "$lab:/lab" netschool-teacher-pack:b04 \
  sh /recipes/student/check-build.sh wine /lab/n-1/staged/NetSchool-Student.msi /lab/n/staged/NetSchool-Student.msi /lab/wine
# Qaytish: N−1 → N → olib tashlash → N−1.
docker run --rm --init --pull never --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -v "$lab:/lab:ro" -v "$PWD/packaging/windows/student/check-wine.sh:/check.sh:ro" \
  netschool-student-b04-wine timeout 1500s xvfb-run -a sh /check.sh rollback /lab/n-1 /lab/n /lab/wine
# Shu yurish, qurilma profili bilan: NestJS va Go hubida keyingi xabar ayni qurilma ID si bilan tasdiqlanadi.
MIGRATION_ROLLBACK_LAB="$lab" pnpm exec vitest run --project migration apps/api/test/migration/device-recovery.e2e.ts
```

`device-recovery.e2e.ts` uchun `MIGRATION_DEVICE_HOST` ham kerak (Go varianti uchun `MIGRATION_GO_HUB`). Ikkala sinov M17 ro'yxatida: o'zgaruvchisiz o'tkazib yuboriladi va M17 da o'tmagan sanaladi.

`check-wine.sh rollback` tekshiradi: E04 dagi hamma narsa, so'ng N−1 qayta o'rnatiladi; Companion profili va `helper\helper.key` baytlari o'zgarmagan; SCM da NetSchool xizmatlaridan faqat `NetSchoolStudent`; `NetSchool Companion` uninstall qaydi, `electron*.exe` va `app.asar` yo'q. Wine'ga o'rnatiladigan paket ishga tushirish biti olib tashlangan **nusxa**, imzolangan MSI ning o'zi emas. N−1 D18 dan oldingi reliz (`NetSchool.Watch.exe` li) bo'lsa, `rollback` rejimi uni o'rnatishdan oldin rad etadi.

### Fizik qadamlar (S1)

.NET N−1 o'rnatilgan va ro'yxatdan o'tgan Windows x64 PC. Qurilma ID sini paneldan yozib oling («Kompyuterlar»).

1. **1-yo'l.** Ataylab buzilgan reliz yasalmaydi. Yaxshi N (versiyasi o'rnatilgandan katta) ni panelda **faqat bitta** sinov PC'siga tarqating va yangi xizmat hubga yetolmasligi uchun tasdiq oynasida shu PC'ning tarmog'ini uzing. Tarqatishdan oldin PC konsolida (masofadan emas) administrator PowerShell'da yurgizib qo'ying (Windows'da hali sinalmagan):

   ```powershell
   $plan = "$env:ProgramData\NetSchool\service\update\plan.json"
   while (-not (Test-Path $plan)) { Start-Sleep -Milliseconds 200 }  # paket yuklandi, o'rnatish boshlanyapti
   $nic = Get-NetAdapter -Physical | Where-Object Status -eq 'Up'
   $nic | Disable-NetAdapter -Confirm:$false
   $t = Get-Date
   while ((Test-Path $plan) -and -not (Select-String -Quiet -SimpleMatch 'rolled_back' -Path $plan) -and ((Get-Date) - $t).TotalMinutes -lt 10) { Start-Sleep 1 }
   "rolled_back gacha: $([int]((Get-Date) - $t).TotalSeconds) s"
   $nic | Enable-NetAdapter -Confirm:$false
   ```

   Chiqqan vaqtni yozing. Tarmoq ulangach panelda «Yangi versiya ishlamadi, eskisi qaytarildi» va PC'da N−1 bo'lishi kerak. «Bajarildi» chiqsa, tarmoq kech uzilgan: yangiroq versiya bilan takrorlang.
2. **2-yo'l.** N ni o'rnating, so'ng `msiexec /x {N productCode} /qn` va imzolangan N−1 Setup.
3. **3-yo'l.** Qaytaruvchi relizni yuqoridagi tartibda tarqating.
4. Har yo'ldan keyin: qurilma ID si o'sha; paneldan xabar yuboring va tasdiqlanganini yozing; `Get-Process` da va uninstall kalitlarida Electron yo'qligini [`legacy-scan.ps1`](../../scripts/migration/legacy-scan.ps1) `-Role Student -Out <json>` bilan tekshiring (chiqish kodi 0).
5. Natija: `docs/poc/templates/migration-protocol.md` dan bayonnoma, `migration-evidence.json` dan `E07.qaytish` qadamli dalil (`value` = bajarilmagan qadamlar soni, `limit` 0, muhit `windows-pc`). So'ng [darvozalar](migration-gates.md) qatoriga bog'lang.

## E06 · Ruxsat va maxfiylik

[`e06-access.e2e.ts`](../../apps/api/test/migration/e06-access.e2e.ts) bir xil ssenariyni NestJS va Go hubida yurgizadi va javoblarni solishtiradi. Mac'dagi yurish **mashq**: hech bir darvozani yopmaydi.

Har rad etishning yonida o'sha so'rovning ruxsatli nusxasi turadi. Buyruqlar, namoyish, dars fayllari, yozuvlar, masofaviy sessiyalar, yordam so'rovlari, kvitansiya, kadr va ekran oqimlari tekshiriladi.

| Kim yoki qaysi holat | Javob |
| --- | --- |
| Sessiyasiz | 401 |
| B xonasi o'qituvchisi, boshqa sayt admini | 403 `scope_denied`, auditda bitta `denied` qatori |
| B xonasi qurilmasi | 403 (fayl, yozuv), 409 (kvitansiya, namoyish) |
| Imzosiz, boshqa kalit, boshqa yo'l yoki tana, eski yoki kelajak vaqt, helper sarlavhasi, takror | 401 |
| Muddati tugab yopilgan dars | O'qituvchi 409 (kadr 403), qurilma 403 yoki 409, ochiq kadr soketi 4409 |

Har HTTP rad etishdan keyin baza jadvallari va fayllar o'zgarmaganligi tekshiriladi (audit va kirish sessiyalari hisobga olinmaydi; imzosi o'tgan qurilma so'rovida `devices` ham). Go hub qayta ishga tushsa audit qatorlari soni o'zgarmaydi. Media baytlari bazaga tushmaganini skaner tekshiradi: belgili namuna hamma jadvalda, JPEG, H.264 start code va MP4 `ftyp` naqshlari hamma `jsonb` maydonida qidiriladi. Skanerning o'zi ataylab yozilgan namunalar bilan sinaladi.

Ma'lum chegaralar (NestJS va Go'da bir xil, tuzatilmagan):

- Qurilma rad etishlari (401, 403, 409) va panelning 409 javoblari auditga yozilmaydi. `denied` qatori faqat panel foydalanuvchisining 403 javobida bo'ladi.
- `scheduled_end_at` o'tgan, lekin ishchi hali yopmagan dars `active` hisoblanadi: buyruq (202), namoyish (200), dars fayli (201), masofaviy sessiya ochish, kadr (204), fayl e'loni (201) va yordam so'rovi (200) qabul qilinadi. Masofaviy sessiya MeshCentral'siz sinov hubida dars va ruxsat tekshiruvlaridan o'tib 409 `capability_unavailable` oladi: MeshCentral sozlangan hubda qolgan shartlar bajarilsa ochiladi (koddan, sinalmagan). Faqat darsdan tashqariga chiqqan yozuv segmenti rad etiladi. Bu oraliq odatda taxminan 1 s (ishchi har 1 s yuradi), lekin ishchi ishlamayotgan yoki tick xato bilan to'xtayotgan bo'lsa chegarasi yo'q.
- `GET /rooms/:roomId/lesson-files` begona aktorga 403 emas, 200 va bo'sh ro'yxat beradi.
- Dars ichida yozilgan segment dars tugagach ham yuklanadi (kech yuklash).
- Ochiq kadr soketi dars tugashi bilan emas, keyingi kadrda (oxirgi tekshiruvdan kamida 5 s o'tgach) yopiladi.

### Lokal sinov (Mac)

```sh
source ~/.netschool/migration-lab/env.sh
REPO=<daraxt> ~/.netschool/migration-lab/go-build.sh <nom>
export MIGRATION_GO_HUB=~/.netschool/migration-lab/bin/hub-<nom>
pnpm exec vitest run --project migration apps/api/test/migration/e06-access.e2e.ts
```

`MIGRATION_DEVICE_HOST` berilsa .NET mijozining imzosi ham sinaladi (CI'da berilmaydi). MeshCentral yo'q: masofaviy sessiya ruxsat darvozasidan o'tgach 409 `capability_unavailable` oladi.

### Fizik qadamlar (S1)

Ikki xona, har birida bitta Windows PC, ikki o'qituvchi (A va B). Hubda ekran yozuvi yoqilgan.

1. B o'qituvchisi sifatida o'qituvchi ilovasiga (WPF) kiring. A xonasi va uning PC'si ko'rinmaydi.
2. A o'qituvchisi panelda «Shu darsda ekran yozuviga ruxsat berish» ni belgilab, «Darsni boshlash» ni bosadi. A xonasi PC'siga «Bloklash» yuboradi. PC'da overlay ko'rinadi, yozuv haqida hech narsa ko'rinmaydi (egasi qarori 2026-12-23, [ADR 0030](../adr/0030-screen-recording.md)).
3. «Darsni tugatish» ni bosing. PC'da overlay olinadi. Admin «Dars yozuvlari» da shu dars va PC videosini ochadi: video bor va dars tugagandan keyingi ekran unda yo'q.
4. 2-qadamni takrorlang, lekin darsni tugatmang: dars muddati o'zi tugashini kuting. Natija 3-qadamdagidek bo'ladi.
5. Band 22 ([audit jadvali](../superpowers/plans/2026-12-21-migratsiya-audit-dalillari.md)): video faqat ruxsatli darsda yoziladi, PC ekranida yozuv belgisi hech qachon chiqmaydi. Darsdan tashqarida, oflayn, qayta ishga tushganda va ruxsat tugagach yangi video yaratilmaydi.
6. Natija: `docs/poc/templates/migration-protocol.md` dan bayonnoma, `migration-evidence.json` dan `E07.ruxsat` qadamli dalil (`value` = bajarilmagan qadamlar soni, `limit` 0, muhit `windows-pc`). So'ng [darvozalar](migration-gates.md) qatoriga bog'lang.
