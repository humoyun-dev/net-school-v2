# E–H bosqichlari: reliz, yuk, kampus va Electron’ni chiqarish · amalga oshirish rejasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** E01–H06 uchun shu Mac’da tayyorlanadigan hamma narsa yaratiladi. Ular: imzolash quvuri, ma’lumot ko‘chirish va qaytish sinovlari, yuk va kampus o‘lchovlarini yig‘uvchilar, 18 mezon va darvozalar indeksi, Electron’ni olib tashlashning tayyor, lekin qo‘llanmagan o‘zgarishi, hamda qo‘shma fizik sessiyalar uchun runbook va bayonnoma shablonlari.

**Architecture:** Har vazifa ikki qismdan iborat. **Lokal** qism Mac’da yoziladi va sinaladi. **Fizik** qism qo‘shma sessiyada bajariladigan qadamlar va yoziladigan o‘lchovlardan iborat. Barcha o‘lchovlar bitta dalil formatida (`scripts/migration/evidence.py`) yoziladi va ikki indeksga kiradi: `docs/poc/migration-criteria.md` (18 mezon) va `docs/poc/migration-gates.md` (B06, E07, F07, G01–G05, H01). `scripts/poc/criteria.mjs` `matrix.mjs` dagi katak grammatikasidan foydalanadi. `lab` muhitidagi dalil hech qachon `passed` bo‘lmaydi. H02/H04 o‘chirishlari lokal `prep/*` shoxlarida turadi. `apply-gated.sh` darvoza yopilmaguncha ularni qo‘llamaydi.

**Tech Stack:** Mavjud vositalar ishlatiladi: Go 1.26.12 (`go-build.sh`), .NET SDK 10.0.405 konteyneri (`nsdotnet`, `nswine`, D rejasidagi ta’rif), PostgreSQL 17 lab, Docker. Yig‘uvchilar Python 3 standart kutubxonasi va `psql` bilan yoziladi (A01 `inventory.sql` naqshi). Reliz skriptlari Node 24 (`scripts/*.mjs`). Imzo uchun `osslsigncode` 2.16 (lab va PKCS#11), Windows’da `signtool` va PowerShell 5.1. Yangi npm, NuGet yoki Go bog‘liqligi qo‘shilmaydi.

**Spec:** [28 haftalik ish jadvali](2026-12-21-dotnet-go-ish-jadvali.md), E, F, G, H bo‘limlari va «Qabul mezonlari». Bog‘liq rejalar: [C bosqichi](2026-12-21-c-bosqichi-go-server.md) (Task 5 migrator va `restore-check.sh`, Task 17 CLI va konteyner), [D bosqichi](2026-12-21-d-bosqichi-dotnet-mijozlar.md) (Task 18 `.nsu` va o‘tish, Task 20 `docs/poc/migration-d-windows.md`, qarorlar 3, 4, 5, 7). [Audit jadvali](2026-12-21-migratsiya-audit-dalillari.md), [natijalar](2026-12-20-dotnet-go-migratsiya.md), ADR [0021](../../adr/0021-self-update.md), [0031](../../adr/0031-one-step-setup.md), [0032](../../adr/0032-auto-update.md).

**Fizik sinovlar haqida:** Egasining qaroriga ko‘ra fizik, haqiqiy PC va kampus qabuli oxirida birga o‘tkaziladi. G01–G05 va F01/F02/F04/F06 kod bilan yopilmaydi. Ular runbook, dalil shabloni va avtomatik yig‘uvchi sifatida tayyorlanadi. Mac’dagi har bir yurish «mashq» hisoblanadi va `environment: "lab"` bilan yoziladi. Hech bir mezon, B06 va `capability-matrix.md` qatori fizik dalilsiz `passed` qilinmaydi.

## Global Constraints

- Shox faqat lokal: `feat/dotnet-go-migration` push yoki merge qilinmaydi, masofaviy CI ishga tushirilmaydi, jonli PC va hubga joylashtirilmaydi. `prep/*` shoxlari ham lokal.
- Jonli `netschool-*` konteynerlariga tegilmaydi. `infra/compose/compose.yaml` da `name: netschool` yozilgan, shuning uchun `-p` siz har qanday `docker compose` jonli loyihaga tegadi. Lokal Compose mashqlari faqat `scripts/migration/nsmig-compose.sh` orqali bajariladi (Task 2). Loyiha nomi `nsmig-` bilan boshlanadi, compose katalogi lab nusxasiga ko‘chiriladi, `init.sh` `NETSCHOOL_CA_DIR=<lab katalog>` bilan ishlaydi. Jonli `~/.netschool/hub-ca.key` ishlatilmaydi.
- `scripts/auto-update` va launchd vazifasi bu shoxda o‘zgarmaydi. Kerakli o‘zgarish faqat lokal `prep/f07-rollout` shoxida tayyorlanadi (Task 15).
- Lab `.nsu` va lab Authenticode faqat vaqtinchalik kalitlar bilan yaratiladi. Kalitlar repodan tashqaridagi `mktemp` katalogida turadi va chiqishda o‘chiriladi. `~/.netschool/update-signing.key` va tashkilot sertifikati faqat egasi ishtirokidagi `--release` rejimida ishlatiladi.
- Repoga hech qanday maxfiy kalit, PFX, PIN yoki token yozilmaydi. Imzolash vositasi kalit yoki sertifikat yo‘li repo ichida bo‘lsa, 2 kodi bilan chiqadi.
- TLS tekshiruvi hech qachon o‘chirilmaydi. Yig‘uvchilar hubga CA fayl bilan ulanadi (`scripts/poc/hub-client.mjs`, `psql sslmode=verify-full`).
- Ixtiyoriy masofaviy shell yo‘q. PC’dagi skriptlar (`legacy-scan.ps1`, `measure-service.ps1`, `NetProbe`) faqat o‘qiydi va IT o‘z vositasi (GPO yoki qo‘lda) bilan ishga tushiradi. NetSchool API ularni bajarmaydi.
- Kadrlar DB, outbox, audit va dalil fayllariga yozilmaydi. Kamera yozuvi (K04) repodan tashqarida qoladi va tahlildan keyin o‘chiriladi. Dalilda faqat raqamlar, qurilma ID si va hostname bo‘ladi, o‘quvchi ismi yozilmaydi.
- Har bir biznes yozuvida `organization_id` bor. E–H yangi jadval qo‘shmaydi. Qo‘shilsa, `test/support/db.ts` dagi `TABLES` ga ham kiritiladi.
- Hujjatlar, runbook va izohlar o‘zbekcha. Commitlar inglizcha conventional formatda yoziladi. Runbook qadamlari qisqa va oddiy bo‘ladi, panel amallari tugma nomi bilan beriladi.
- Lablarda faqat Windows bor. Unix (E04, band 19–20) eng past ustuvorlikda: mavjud B05 tekshiruvlari qayta yurgiziladi, yangi Unix ishi qilinmaydi.
- Spec qoidalari (aynan): «Har bir natijaga reliz, sana, sinov sharoiti va bayonnoma biriktiriladi. Xabar vaqti o‘qituvchi tugmani bosganidan qurilmaning tasdig‘i hubga yetguncha o‘lchanadi. Har bir xona uchun p99, oxirgi javob va javobsiz qurilmalar soni ham yoziladi. Markaziy server sinovi 16 yadro va 32 GB RAM bilan o‘tkaziladi. LiveKit tugunlari alohida o‘lchanadi.» «G bosqichida har kengayishdan so‘ng kamida bir ish kuni kuzatiladi. Xato amal yoki ma’lumot yo‘qolishi aniqlansa, tarqatish to‘xtatiladi. H05 da barcha 18 mezon alohida dalil bilan yopiladi.»
- p95 tartiblangan N qiymatning `ceil(0.95 × N)`-o‘rindagi qiymati (`native/media/README.md` dagi kabi). Barcha yig‘uvchilar `evidence.percentile` dan foydalanadi.
- Lab muhiti: `source ~/.netschool/migration-lab/env.sh`. Go hub kerak bo‘lsa, vitest’dan oldin `go-build.sh current` bajariladi. .NET buyruqlari D rejasidagi `nsdotnet`/`nswine` funksiyalari bilan ishlaydi.

## Review Focus

1. **Bo‘sh shablon yoki lab dalili `passed` deb ko‘rsatilishi.** `matrix.mjs` istalgan `results/*-manual.md` ni `passed` dalili deb qabul qiladi. Mezonlar uchun faqat JSON qadam qabul qilinadi. Unda `value` son va `limit` dan oshmasligi, `environment` mezonga ruxsat etilgan qiymatlardan biri bo‘lishi (`lab` hech qachon emas), `protocol` fayli mavjud bo‘lishi shart. `lab` qadamining statusi har doim `partial` bo‘ladi, fayl esa `results/` dan tashqarida yoziladi. Shuning uchun u `capability-matrix.md` dagi katakni ham yopa olmaydi. `gate G05` va `gate H01` tegishli mezonlar yopilmaguncha ochiq qoladi, aks holda H02/H04 o‘chirishlari vaqtidan oldin qo‘llanib ketadi. Sinov: Task 1 `test_evidence.py`, `criteria.test.ts`.
2. **Yig‘uvchidagi bo‘shliq «0 yo‘qotish» deb o‘qilishi.** Kvitansiyasi yo‘q nishon `lost` hisoblanadi. Bo‘sh oyna, qisqargan CSV yoki oynani qoplamaydigan heartbeat jurnali 2 kodi bilan tugaydi. Kun oxirida yurgan hisobot yuborish paytidagi onlayn holatni `devices` jadvalidan emas, jurnaldan oladi. `observed < expected` bo‘lsa `passed` bo‘lmaydi. Sinov: Task 9 `test_campus_report.py`, Task 13 `test_reconnect_watch.py`, Task 1.
3. **Hostlar orasidagi soat farqi.** `fanout` drayveri, shlyuzlar, API va baza turli mashinalarda ishlaydi, chegara esa 50 ms. Har dalilda barcha shu hostlar bo‘yicha `clockSync.maxOffsetMs` (chrony) yoziladi. K02, K03, K05 va K06 uchun 1 ms dan oshsa, mezon yopilmaydi. Sinov: Task 1.
4. **Oflayn Windows PC’da imzo tekshiruvining yiqilishi (CRL yoki vaqt tamg‘asi).** B04 laboratoriyasida bekor qilish ro‘yxati bo‘lmaganda `WinVerifyTrust` rad etgan. `--release` rejimi TSA’siz imzolamaydi. Lab CA CRL chiqaradi. Sinov: Task 3.
5. **Yangi sxema ustida qaytish va qaytishda Electron qayta o‘rnatilishi.** Migratsiyalar faqat oldinga ketadi. N−1 hub binari N sxemasida ishlashi, N−1 mijoz esa Electron’ni qaytarmasligi kerak. Sinov: Task 6 `hub-rollback.e2e.ts` va `check-wine.sh rollback`.

---

## Mezonlar xaritasi

ID lar indeksdagi qator nomlari. «Muhit» `passed` uchun ruxsat etilgan `environment` qiymati. Server sharti 16 yadro / 32 GB ni bildiradi, soat sharti esa `maxOffsetMs ≤ 1`.

| ID | Ko‘rsatkich (spec) | Hisob · chegara | Yig‘uvchi | Mashq → fizik yopish | Muhit · qo‘shimcha shart |
| --- | --- | --- | --- | --- | --- |
| K01 | Simli tarmoq, video faol | p95 ≤ 2 ms | `NetProbe` | F04 → G05 | campus |
| K02 | Bir xona xabari, 3 000 ulangan, 30 oluvchi | p95 ≤ 50 ms | `campus_report.py --scope room` | F01, F03 → G05 | campus · server, soat |
| K03 | 100 xona xabari | p95 ≤ 250 ms | `campus_report.py --scope campus` | F03 → G05 | campus · server, soat |
| K04 | Ekran namoyishi | p95 ≤ 150 ms | `display-latency.py`, `show-markers.ps1` | F04 → G05 | campus |
| K05 | Bir xona qayta ulanishi | p95 ≤ 2 s | `reconnect_watch.py` | F05 → G05 | campus · server, soat |
| K06 | Kampus qayta ulanishi | p95 ≤ 5 s | `reconnect_watch.py` | F05 → G05 | campus · server, soat |
| K07 | Paket yo‘qolishi, eng yomon xona | ulush ≤ 0.1 % | `NetProbe` | F04 → G05 | campus |
| K08 | Server CPU | p95 ≤ 70 % | `sample_host.py` | F02, F06 → G05 | campus · server |
| K09 | Server RAM | maks ≤ 75 % | `sample_host.py` | F02, F06 → G05 | campus · server |
| K10 | Yo‘qolgan xabarlar | 0 | `campus_report.py` | F01 → G05 | campus |
| K11 | Takroriy bajarish | 0 | `campus_report.py` | F01 → G05 | campus |
| K12 | Xona chegarasi | 0 | `campus_report.py` | F01 → G05 | campus |
| M13 | Ishlayotgan Electron/WebView2 jarayonlari | 0 | `legacy-report.sql`, `legacy-scan.ps1` | — → H01 | campus |
| M14 | Electron/WebView2 qolgan paket | 0 | `package-scan.sh` | E02 → H01 | release |
| M15 | Electron talab qiladigan yig‘ish vositasi | 0 | `electron-refs.sh` | H02 → H03 | clean-build |
| M16 | Electron talab qiladigan CI bosqichi | 0 | `electron-refs.sh` | H02 → H03 | clean-build |
| M17 | API mosligi: o‘tmagan majburiy ssenariylar | 0 | `evidence.py from-vitest` | C08 → H05 | release |
| M18 | Ko‘chirishda yo‘qolgan yozuv yoki fayl | 0 | `data-check.sh` | E03 → F07 | staging |

«Kampusdagi 12 mezon» (G05) K01–K12 ni bildiradi. K02 va K03 vaqti `classroom_probe fanout` HTTP so‘rovni yuborgan paytdan (`sent_at_ms`) `command_targets.acknowledged_at` gacha o‘lchanadi. `commands.issued_at` boshlanish sifatida ishlatilmaydi. U tranzaksiya ichida, idempotency, a’zolar va imkoniyat tekshiruvidan keyin qo‘yiladi, B01 da esa yuborishdan `issued_at` gacha p95 ≈ 2,1 s bo‘lgan. Drayver o‘qituvchilar segmentidagi chrony bilan sinxronlangan mashinada ishlaydi. Yuborish paytida onlayn bo‘lmagan qurilma `offlineAtIssue` sifatida alohida sanaladi va maxrajga kirmaydi. Onlayn holat kun davomida yozilgan heartbeat jurnalidan aniqlanadi (Task 13), chunki `devices.last_heartbeat_at` faqat oxirgi qiymatni saqlaydi.

## Qo‘shma fizik sessiyalar

| Sessiya | Kirish sharti | Qamrov | Chiqish |
| --- | --- | --- | --- |
| S1 · Windows dastgohi: 1–3 PC va toza VM | Task 8 lokal qismi tugagan | B06, `migration-d-windows.md`, E01 fizik bandlari, E02, E04, E05, E06 | `gate E07` |
| S2 · Maqsadli server (16/32), alohida yuk mashinasi, 30 PC’li xona | `gate E07` | F01–F06 | F07 uchun dalil |
| S3 · Qaror yig‘ilishi | S2 | F07: tiklash, N−1, resurs, tarqatish rejasi, auto-update qarori | `gate F07` |
| S4–S8 · Kampus to‘lqinlari, har biri kamida bir ish kuni | `gate F07`, keyin `gate G0n−1` | G01–G05 | `gate G05` |
| S9 · Yakun | `gate G05` | H01 skani, H05, H06 | `gate H01`, 18 mezon, topshirish bayonnomasi |

## Fayl tuzilishi

| Joy | Vazifasi |
| --- | --- |
| `scripts/migration/evidence.py` | Dalil JSON formati, `percentile`, `from-vitest` (yagona sxema) |
| `scripts/poc/criteria.mjs`, `docs/poc/migration-{criteria,gates}.md` | 18 mezon va darvozalar indeksi, tekshiruvchi, `gate` buyrug‘i |
| `docs/poc/templates/` | Bo‘sh dalil, bayonnoma, F07 qarori, to‘lqin kuni shablonlari. Ular `results/` dan tashqarida turadi |
| `docs/poc/migration-{e-release,f-load,g-rollout}.md` | Fizik sessiyalar runbook’lari |
| `scripts/migration/nsmig-compose.sh`, `compose.nsmig.yaml` | Jonli loyihaga tegmaydigan izolyatsiyalangan Compose |
| `scripts/release-dotnet.mjs`, `scripts/release/bundle.mjs` | .NET Windows relizi: tayyorlash, imzolash, staging, tekshirish, `.nsu` |
| `scripts/migration/{campus-report.sql,campus_report.py,reconnect_watch.py,sample_host.py,pg-sampler.sql}` | Kampus va yuk yig‘uvchilari |
| `scripts/migration/{data-check.sh,file-check.sql}` | E03 va F07 ma’lumot hamda fayllar solishtiruvi |
| `scripts/migration/{package-scan.sh,electron-refs.sh,legacy-report.sql,legacy-scan.ps1,route_usage.py}` | M13–M16 va H04 dalillari |
| `scripts/migration/{load-seed.mjs,gateways/,apply-gated.sh,wave-day.sh,clean-build.sh}` | Yuk muhiti, 1/2/4 shlyuz, darvozali qo‘llash, kunlik to‘lqin, toza yig‘ish |
| `tests/migration/NetProbe/` | UDP RTT va yo‘qotish o‘lchagichi (K01, K07) |
| `docs/handover/` | H06 topshirish to‘plami |

---

### Task 1: Dalil formati, mezonlar va darvozalar indeksi (E07 va H05 asosi)

**Files:**
- Create: `scripts/migration/evidence.py`, `tests/migration/test_evidence.py`
- Create: `scripts/poc/criteria.mjs`, `scripts/poc/test/criteria.test.ts`
- Modify: `scripts/poc/matrix.mjs` (`export function checkCell`)
- Create: `docs/poc/migration-criteria.md` (bitta jadval `| Mezon | Holat |`, 18 qator, hammasi `not_tested`)
- Create: `docs/poc/migration-gates.md` (bitta jadval `| Darvoza | Holat |`, hammasi `not_tested`): `B06.video`, `B06.xizmat`, `B06.paket`, `E07.imzo`, `E07.migratsiya`, `E07.qaytish`, `E07.ruxsat`, `E07.p1`, `F07.tiklash`, `F07.n-1`, `F07.resurs`, `F07.reja`, `G01`…`G05`, `H01`
- Create: `docs/poc/templates/{migration-evidence.json,migration-protocol.md}`, `tests/migration/mandatory-scenarios.txt` (M17 uchun majburiy test fayllari: migration loyihasi, `tests/e2e`, `apps/web/e2e`)
- Modify: `.github/workflows/ci.yml` (`node scripts/poc/criteria.mjs` va `python3 tests/migration/test_evidence.py`, faqat shu shoxda)
- Modify: `docs/superpowers/plans/2026-12-21-dotnet-go-ish-jadvali.md` (E sarlavhasi ostiga shu rejaga havola)

**Interfaces:**
- Produces:
  - `evidence.percentile(values: list[float], q: float) -> float`: `sorted[ceil(q·N)−1]`, bo‘sh ro‘yxatda `ValueError`.
  - `evidence.write(path, *, environment, release, conditions, protocol, steps, clock_sync=None)`. Bunda `environment ∈ {lab, windows-pc, staging, campus, clean-build, release, decision}`, `release = {"hub", "student", "teacher"}`, `protocol` `results/*-manual.md` ga nisbiy yo‘l. Qadam tarkibi: `{"id", "status", "stat", "value", "limit", "unit", "expected"?, "observed"?, "details"?}`. `status` faqat `value ≤ limit` va (`expected` yo‘q yoki `observed == expected`) bo‘lsa `passed` bo‘ladi. `environment == "lab"` bo‘lsa, status har doim `partial` bo‘ladi, chegara natijasi esa `details.withinLimit` ga yoziladi. Shu sababli lab JSON `matrix.mjs` orqali ham `passed` ni tasdiqlay olmaydi. Lab dalili faqat `~/.netschool/migration-lab/evidence/` ga yoziladi, `docs/poc/results/` ostidagi yo‘l `lab` bilan rad etiladi. Fayl `x` rejimida ochiladi, ya’ni yozilgan dalil ustidan qayta yozilmaydi. Yuqori darajada `"schema": "netschool-evidence/1"` va `date` turadi.
  - `evidence.py from-vitest <vitest.json> --scenarios tests/migration/mandatory-scenarios.txt --out … --environment …` M17 qadamini beradi. `value` = yiqilganlar soni + ro‘yxatda bo‘lib natijasi yo‘qlar soni.
  - `criteria.mjs`: `CRITERIA` (mezonlar xaritasidagi ID, chegara va muhitlar aynan), `GATE_ROWS` (qator → ruxsat etilgan muhit: `B06.*`, `E07.imzo|qaytish|ruxsat|p1` → `windows-pc`; `E07.migratsiya`, `F07.tiklash|n-1|resurs` → `staging`; `F07.reja` → `decision`; `G0n`, `H01` → `campus`), `GATE_PREREQS = {B06:[], E07:['B06'], F07:['E07'], G01:['F07'], G02:['G01'], G03:['G02'], G04:['G03'], G05:['G04'], H01:['G05']}`, `GATE_CRITERIA = {G05: ['K01'…'K12'], H01: ['M13','M14']}` (darvoza shu mezonlar ham `passed` bo‘lgandagina yopiladi), `checkCriteria(md, baseDir) -> string[]`, `checkGates(md, baseDir) -> string[]`, `gateStatus({gates, criteria}, baseDir, gate) -> {closed: boolean, open: string[]}`.
  - CLI: `node scripts/poc/criteria.mjs` ikkala faylni tekshiradi va `18 mezon: N yopiq` ni chiqaradi, xatoda kod 1. `node scripts/poc/criteria.mjs gate <ID>…` faqat hammasi yopiq bo‘lsa 0 qaytaradi, aks holda ochiq qatorlarni chiqaradi.

- [ ] **Step 1: Write the failing tests**
  - `test_evidence.py`: `percentile(range(1,101), .95) == 95`, `percentile(range(1,21), .95) == 19`. Noma’lum `environment` rad etiladi. Mavjud fayl ustidan yozish `FileExistsError` beradi. `value 51, limit 50` → `failed`. `observed 29, expected 30` → `failed`. `lab` va `value 10, limit 50` → `partial` va `details.withinLimit == true`. `lab` bilan `docs/poc/results/x.json` ga yozish `ValueError`. `from-vitest` da ro‘yxatda bor, lekin natijasi yo‘q fayl `value 1` beradi.
  - `criteria.test.ts`: hammasi `not_tested` → 0 xato, `gate E07` ochiq va `B06.video` … `E07.p1` ni sanaydi. Quyidagi holatlarning har biri alohida xato beradi: K02 uchun `environment:"lab"`; `value: null`; `value 51`; K10 uchun `observed < expected`; K02 da `clockSync.maxOffsetMs 1.5`; K03 da `conditions.server {cores:12, ramGiB:32}`; `protocol` fayli yo‘q; K04 uchun `passed (results/x-manual.md)`; 17 qator; ikki marta takrorlangan `K05`; qator ID si bilan qadam ID si mos emas. `G01` qatorlari `passed`, lekin `F07` ochiq bo‘lsa `gate G01` ochiq qoladi. `G05` qatori va barcha oldingi darvozalar yopiq, lekin `K07` `not_tested` bo‘lsa `gate G05` ochiq va ro‘yxatda `K07` bor. `H01` qatori yopiq, lekin `M14` ochiq bo‘lsa `gate H01` ochiq.
- [ ] **Step 2: Yiqilishini ko‘rish.** `python3 tests/migration/test_evidence.py` va `pnpm vitest run --project unit scripts/poc/test/criteria.test.ts`.
- [ ] **Step 3: Yozish.** `criteria.mjs` chegaralarni fayldan emas, `CRITERIA` dan oladi, shunda tahrirlangan dalil chegarani o‘zgartira olmaydi.
- [ ] **Step 4: O‘tishini ko‘rish.** Ikkala sinov, `node scripts/poc/matrix.mjs` (o‘zgarmagan natija) va `node scripts/poc/criteria.mjs`.
- [ ] **Step 5: Commit** — `feat(poc): index migration criteria and gates with evidence rules`

### Task 2: Funksiyalar va audit kamchiliklari (E01)

**Files:**
- Create: `apps/api/test/migration/e01-audit.e2e.ts` (Go hub, `fallback: false`, har band uchun `describe('band NN')`)
- Create: `apps/api/test/migration/e01-device.e2e.ts` (DeviceHost, bandlar 05, 06, 18)
- Create: `scripts/migration/nsmig-compose.sh`, `scripts/migration/compose.nsmig.yaml`, `scripts/migration/test/nsmig-compose.test.ts`
- Create: `docs/poc/migration-e-release.md` (E runbook’i, E01 bo‘limi)
- Modify: `docs/superpowers/plans/2026-12-21-migratsiya-audit-dalillari.md` («.NET/Go dalili» va «Holat» ustunlari)

**Interfaces:**
- Consumes: C go-*.e2e fixture’lari, D `DeviceHost`, `device-host.ts`.
- Produces: `nsmig-compose.sh <loyiha> <compose argumentlari…>`. Loyiha `^nsmig-[a-z0-9-]+$` ga mos kelmasa, kod 2. `infra/compose` `secrets/` va `.env` siz `~/.netschool/migration-lab/compose/<loyiha>/` ga ko‘chiriladi, so‘ng `NETSCHOOL_CA_DIR` lab katalogi bilan `init.sh localhost` bajariladi. Ishga tushirish `docker compose -p <loyiha> -f compose.yaml -f compose.nsmig.yaml …`. Portlar `!override` bilan `127.0.0.1:18443/18444` ga o‘tadi. `NSMIG_DRY_RUN=1` bo‘lsa, faqat argv chiqariladi.
- Band holatlari: `ochiq` | `lab (dalil)` | `yopiq (dalil)` | `cheklangan (qaror)`. Oxirgisi faqat P2 uchun. P1 faqat S1 da `yopiq` bo‘ladi.

| Band | P | Yopuvchi C/D sinovi | E01 lokal qo‘shimchasi | Fizik qadam (S1) | P2 qarori |
| --- | --- | --- | --- | --- | --- |
| 01 | P1 | C13 `go-admin-actions.e2e.ts`, `apps/web/test/power-page.test.tsx` | — | Go hub panelida soni teng ikki xona, tanlov almashganda qayta tasdiq | — |
| 02 | P1 | C7 `go-lessons.e2e.ts` | `› 02`: A dagi majburiy qayta yuklashning ikkinchi bosqichi B boshlangach navbatdan chiqmaydi (FakeMesh) | PC va MeshAgent bilan A→B, ikkinchi bosqich yo‘q | — |
| 03 | P2 | C13 power worker | `› 03`: 50 javobsiz va 1 sog‘lom qurilma, ikkinchi bino ikkinchi navbatda xizmat oladi | — | tuzatish |
| 04 | P1 | C12 `go-content.e2e.ts`, D11 | — | .NET fayl tanlash oynasi: A→B, yuklash paytida dars tugashi | — |
| 05 | P2 | C12, D11 | `e01-device › 05`: ikki uzilish va yo‘qolgan javob → 1 fayl, 1 audit. Bekor qilingan chala yuklash joyi bo‘shaydi | — | tuzatish |
| 06 | P2 | D11 (to‘la disk portable) | `e01-device › 06`: sarlavhadan keyingi uzilish qayta uriniladi, fayl bir marta saqlanadi | to‘la D: diskida sabab ko‘rinadi | tuzatish |
| 07 | P2 | C9 `go-events.e2e.ts` | `› 07`: bo‘sh xona bitta nusxa oladi, 60 s da ≤ 3 so‘rov, birinchi hodisa yo‘qolmaydi | — | tuzatish |
| 08 | P2 | `room-page.test.tsx`, C16 web-e2e Go hubda | — | — | tuzatish |
| 09 | P2 | C7 `show.e2e.ts` (Go), D9 | — | ikki o‘qituvchi oynasi, LiveKit va PC | tuzatish |
| 10 | P1 | `scripts/auto-update/test/cycle.test.ts` (o‘zgarmaydi), C17 obrazi | `nsmig-e01` mashqi: Go `hub` va PG. HTML 200, JSON 503 va baza o‘chiq holatlarining har biri ADR 0032 dagi `healthz` shartiga to‘g‘ri kelmaydi | S3: hub kompyuterida qo‘lda reliz sikli | — |
| 11 | P1 | `cycle.test.ts` | C17 obraziga `org.opencontainers.image.revision` yorlig‘i, mashqda `docker inspect` bilan solishtiriladi | auto-update solishtiruvi `prep/f07-rollout` da. Qo‘llanmaguncha band ochiq | — |
| 12 | P2 | `cycle.test.ts` | `nsmig-e01`: 256 MiB dan katta haqiqiy `pg_dump` oqimi alohida bazaga tiklanadi, `restore-check.sh` 0. Uzilgan oqim yakuniy nom olmaydi | — | tuzatish |
| 13 | P1 | C13 self-update | `› 13`: Windows x64 tarqatishidan keyin faol Linux va pauzadagi macOS tarqatishlari (sun’iy qurilmalar) o‘zgarmaydi | — | — |
| 14 | P2 | C13 | `› 14`: aralash OS va arxitekturada preview soni yaratilgan nishonlar soniga teng | — | tuzatish |
| 15 | P1 | D16, D18 | — | haqiqiy o‘rnatuvchi: muvaffaqiyat va `rolled_back` holatida versiya, helper hisoboti va panel mos | — |
| 16 | P1 | C14 `go-campus.e2e.ts` | tashqi PG17 bilan qayta yurgiziladi | — | — |
| 17 | P2 | C14 | — | — | tuzatish |
| 18 | P2 | D2 | `e01-device › 18`: uchta yakuniy kvitansiya yo‘qoladi, xost qayta ochiladi, to‘rtinchisi `succeeded`, xabar bir marta ko‘rsatiladi | — | tuzatish |
| 19 | P2 | D16 | — | o‘rnatish oxirida xizmatni qayta boshlash, paket bir marta o‘rnatiladi | Windows tuzatiladi, Unix cheklanadi |
| 20 | P2 | Go `unix_test.go` | `packaging/linux/student` konteynerlarida uch xil natija | — | cheklash: Unix PC yo‘q |
| 21 | P2 | `extensions/chromeos` sinovi | — | — | cheklash: ChromeOS kampus doirasida emas |
| 22 | P1 | D7 | — | A05: video faqat ruxsatli darsda yoziladi, o‘quvchiga belgi ko‘rsatilmaydi (egasi qarori 2026-12-23). Darsdan tashqarida, oflayn, qayta ishga tushganda va ruxsat tugagach yangi video yo‘q | — |
| 23 | P1 | C10, C12 | `› 23`: yozish o‘chiq, arxiv ulangan. Muddati o‘tgan fayl va qator o‘chadi, oxirgi tozalash vaqti ko‘rinadi | — | — |
| 24 | P1 | C10, C12 | `› 24`: arxiv katalogi o‘qilmaydi → `deleting`, hisob 0. Tiklangach va Go qayta ishga tushgach fayl va qator ketadi, hisob 1 | — | — |

- [ ] **Step 1: Failing tests.** Jadvaldagi `›` holatlari, shuningdek `nsmig-compose.test.ts`: `netschool` va `nsmig_X` loyiha nomlari kod 2 beradi; dry-run argv’da `-p nsmig-e01` va ikkala `-f` bor; `NETSCHOOL_CA_DIR` uydagi `.netschool` dan farq qiladi.
- [ ] **Step 2: Yiqilishini ko‘rish.** `go-build.sh current && pnpm exec vitest run --project migration apps/api/test/migration/e01-*.e2e.ts`
- [ ] **Step 3: Kamchiliklarni tuzatish.** Tuzatish tegishli C/D paketiga kiritiladi, E01 o‘z kodini yozmaydi. Band 10–12 mashqlari `nsmig-compose.sh nsmig-e01` bilan bajariladi.
- [ ] **Step 4: O‘tishini ko‘rish va audit hujjatini yangilash.** Har bandda `lab (dalil)` yoki aniq fizik qadam bo‘ladi, har P2 da qaror tavsiyasi bor. `migration-e-release.md` ga 02, 04, 06, 09, 15, 19, 22 bandlarining fizik qadamlari yoziladi.
- [ ] **Step 5: Commit** — `test(migration): verify the 24 audit findings against the Go hub and .NET clients`

**Fizik (S1):** 4 ta P1 (02, 04, 15, 22) va P2 fizik qatorlari bajariladi. Har biri uchun bayonnoma va `windows-pc` dalili yoziladi. Barcha 11 P1 `yopiq` bo‘lgach, `E07.p1` qatori to‘ldiriladi.

### Task 3: Windows paketlarini imzolash quvuri (E02)

**Files:**
- Create: `scripts/release-dotnet.mjs`, `scripts/release/test/release-dotnet.test.ts`
- Move: `apps/companion/scripts/bundle.mjs` → `scripts/release/bundle.mjs`. Importlar `scripts/release.mjs` va `apps/companion/test/update-bundle.test.ts` da yangilanadi.
- Create: `scripts/migration/package-scan.sh` (M14)
- Create: `packaging/windows/check-signing-lab.sh`
- Modify: `packaging/windows/teacher/README.md` («Imzolangan reliz tartibi» skript qadamlariga havola beradi), `packaging/windows/student/README.md`

**Interfaces:**
- Consumes: `publish-student.sh`, teacher `build.py`/`verify.py`, `stage-msi.py --role`, `check-bundle.py`, `NetSchool.Setup` (`-p:PublisherSha256`), D18 `.nsu` formati.
- Produces (`node scripts/release-dotnet.mjs <qadam> --role student|teacher --dir <reliz katalogi>`, standart `~/.netschool/releases/<role>-<version>`):
  - `prepare --version X.Y.Z [--source-rev <rev>] [--update-pubkey <b64>]` → `unsigned/{NetSchool-<Role>.msi, manifest.json}`, so‘ng `verify.py`. `--source-rev` `git archive` dan yig‘adi (E05 qaytaruvchi reliz).
  - `sign <fayl> --signer pkcs11|signtool|lab [--release]`. Muhit o‘zgaruvchilari: `pkcs11` uchun `NETSCHOOL_SIGN_PKCS11_MODULE`, `NETSCHOOL_SIGN_PKCS11_URI`, `NETSCHOOL_SIGN_CERT_CHAIN`, `NETSCHOOL_SIGN_TSA`; `signtool` uchun `NETSCHOOL_SIGN_THUMBPRINT`, `NETSCHOOL_SIGN_TSA`; `lab` uchun `NETSCHOOL_SIGN_LAB_DIR`. PIN faqat token oynasida yoki `NETSCHOOL_SIGN_PIN` orqali beriladi, argv va logga tushmaydi. `--release` `lab` ni va TSA’siz imzoni rad etadi.
  - `stage` → `stage-msi.py`, so‘ng `PublisherSha256` (barg DER SHA-256) bilan `NetSchool.Setup` yig‘iladi (`nsdotnet`), keyin `check-bundle.py`.
  - `verify` → `osslsigncode verify` (zanjir va barg izi). So‘ng `package-scan.sh` va `release-manifest.json`: `{role, version, commit, signer: "org"|"lab", setupSha256, msiSha256, publisherSha256, timestamped, nsuSha256?}`.
  - `bundle` (faqat student) → `scripts/release/bundle.mjs` `makeBundle` bilan imzolangan MSI’dan `.nsu`. Kalit `--release` da `~/.netschool/update-signing.key`, aks holda `NETSCHOOL_UPDATE_LAB_KEY` (vaqtinchalik).
  - `lab-ca --dir <mktemp>` vaqtinchalik CA («NetSchool LAB — not for release»), code-signing barg sertifikati va CRL yaratadi. Kalitlar 0600.
  - Sof funksiyalar eksport qilinadi: `signArgs(signer, file) -> string[]`, `assertOutsideRepo(path)`, `releaseManifest(parts) -> object`.
  - `package-scan.sh <fayl|katalog>…`: MSI jadvallari va Setup ichidagi MSI ochiladi. `electron*.dll|exe`, `msedgewebview2*`, `*.asar`, `chrome_*.pak` va `NetSchool.Watch.exe` soni sanaladi. Kod 0 = toza. `--evidence` bilan M14 qadami yoziladi.

- [ ] **Step 1: Failing tests.** `release-dotnet.test.ts`: `signArgs('pkcs11', f)` da PIN yo‘q va `-pkcs11module` bor. Repo ichidagi `.pfx` yo‘li xato beradi. `--release` + `lab` rad etiladi. `--release` TSA’siz rad etiladi. Manifest `signer:"lab"` va `timestamped:false` ni saqlaydi. `update-bundle.test.ts` yangi import bilan o‘tadi. `check-signing-lab.sh` quyidagilarni tekshiradi: lab-ca, student va teacher juftliklari imzolanadi, `verify` 0 qaytaradi, Setup’dagi bitta bayt o‘zgartirilsa `verify` ≠ 0, `package-scan` toza paketda 0, `electron.dll` qo‘shilganda 1. Wine’da lab CA va CRL bilan `--verify-only` ichki MSI xeshini chiqaradi. Wine natijasi B04 dagi kabi 3 bo‘lishi mumkin, bu kutilgan cheklov sifatida yoziladi.
- [ ] **Step 2: Yiqilishini ko‘rish.**
- [ ] **Step 3: Yozish.** Bosqichlar teacher README’dagi 1–4-qadamlarni aynan takrorlaydi. Har bosqich alohida ishga tushadi, shuning uchun token bilan imzolash boshqa mashinada bajarilishi mumkin.
- [ ] **Step 4: O‘tishini ko‘rish.** `pnpm vitest run --project unit scripts/release/test apps/companion/test/update-bundle.test.ts` va `sh packaging/windows/check-signing-lab.sh`. Lab kalitlari katalogi chiqishda yo‘qligi tekshiriladi.
- [ ] **Step 5: Commit** — `feat(release): sign Windows .NET packages with an external certificate`

**Fizik (S1):** egasi `--release` bilan tashkilot sertifikati (token) orqali student va teacher juftliklarini imzolaydi. Oflayn Windows x64 da `check-signed.ps1 -Role Student|Teacher` uchta xesh bilan ishga tushiriladi. Xeshlar `release-manifest.json` dan alohida kanal orqali beriladi. Kutilgan natija 0. Yoziladiganlar: uchta SHA-256, `signtool verify /pa /v` chiqishi, vaqt tamg‘asi, oflayn CRL holati. P2g orqali imzolangan MSI paneldan o‘rnatiladi va `WinVerifyTrust` 0 qaytaradi. Shu bilan `E07.imzo` to‘ldiriladi.

### Task 4: Ma’lumotlarni ko‘chirish (E03)

**Files:**
- Create: `scripts/migration/data-check.sh`, `scripts/migration/file-check.sql`
- Create: `apps/api/test/migration/e03-data.e2e.ts`
- Modify: `apps/hub-go/cmd/netschool-admin` (`migrate` buyrug‘i C17 da bo‘lmasa qo‘shiladi va `migrate.Up` ni chaqiradi)
- Modify: `docs/poc/migration-e-release.md` (E03 staging bo‘limi)

**Interfaces:**
- Consumes: C5 `restore-check.sh`/`.sql`, `migrate.Up`.
- Produces: `data-check.sh <manba DSN> <bo‘sh DSN> <manba fayllar ildizi> <nishon fayllar ildizi> --out <json> [--environment lab|staging]`. Ketma-ketlik: `restore-check.sh`, so‘ng `netschool-admin migrate`. Keyin `public` dagi har jadval (`__drizzle_migrations` dan tashqari) bo‘yicha son, ID to‘plami `md5` qiymati va FK solishtiriladi. Oxirida `file-check.sql` ishlaydi: `lesson_files`, `lesson_recordings` va `software_packages` qatorlarining saqlash kaliti, hajmi va SHA-256 si `packages`, `files` va `recordings` katalogidagi fayl bilan solishtiriladi. Qatorga ega bo‘lmagan fayllar `orphans` sifatida alohida sanaladi va yo‘qotishga kirmaydi. M18 qadamining qiymati `lostRows + lostFiles`.

- [ ] **Step 1: Failing test.** `e03-data.e2e.ts` `9e9137c` sxemasidagi bazani `test/support` seeder’lari bilan to‘ldiradi. Unda 2 tashkilot, foydalanuvchilar, qurilmalar, siyosat, 3 ta dars fayli, 1 ta yozuv, 1 ta paket va audit bo‘ladi. Kutilgan natijalar:
  - `data-check.sh` 0 qaytaradi.
  - Nishonda bitta `audit_events` qatori o‘chirilsa, kod 1 va xabarda `audit_events` nomi chiqadi.
  - Bitta yozuv fayli o‘chirilsa, kod 1 va xabarda fayl kaliti chiqadi.
  - Qo‘shimcha fayl `orphans: 1` beradi, kod 0.
  - Skript tekshirgan jadvallar to‘plami `TABLES` (`test/support/db.ts`) bilan teng. Bu farq paydo bo‘lishini ushlaydi.
  - Go hub tiklangan bazada `GET /api/v1/users` sonini baza bilan teng qaytaradi.
- [ ] **Step 2–4:** yiqilishini ko‘rish, yozish va o‘tkazish (`pnpm exec vitest run --project migration apps/api/test/migration/e03-data.e2e.ts`).
- [ ] **Step 5: Commit** — `feat(migration): verify that restored data and stored files survive the move`

**Fizik (S1, staging):** egasi hub kompyuterida oxirgi haqiqiy zaxirani `nsmig-e03` ga tiklaydi. Ma’lumot hub kompyuteridan chiqmaydi. So‘ng `data-check.sh --environment staging` ishga tushiriladi. Natija va bayonnoma `E07.migratsiya` qatoriga kiritiladi. M18 F07 da maqsadli serverda yana bir marta yopiladi.

### Task 5: Platformalar bo‘yicha reliz sinovi (E04)

**Files:**
- Modify: `packaging/windows/student/check-wine.sh` (`release <N−1 katalog> <N katalog>` rejimi: o‘rnatish, yangilash, olib tashlash)
- Modify: `docs/poc/migration-e-release.md` (E04 bo‘limi)

**Interfaces:**
- Consumes: Task 3 reliz kataloglari, `package-scan.sh`, D ruling 7 (funksional sinov `win-arm64` da, x64 fayllar xesh bilan).
- Produces: `check-wine.sh release` kutilgan natijalari: N−1 → N dan keyin SCM’da faqat `NetSchoolStudent` qoladi, `%ProgramData%\NetSchool` profili va `helper.key` baytlari o‘zgarmaydi. Olib tashlangach `sc query` 1060 qaytaradi va profil saqlanadi. `package-scan` 0.

- [ ] **Step 1–4:** sinov rejimi yoziladi, avval yiqilishi ko‘riladi, keyin o‘tkaziladi. Teacher uchun mavjud `check-build.sh` va `verify.py` reliz katalogi bilan bajariladi. Unix uchun `packaging/linux/student` va `packaging/macos/student` README’laridagi mavjud tekshiruvlar faqat reliz Unix paketini o‘z ichiga olsa qayta yurgiziladi.
- [ ] **Step 5: Commit** — `test(packaging): check install, update and removal of release candidates`

**Fizik (S1):** toza Windows 10/11 Pro va Home x64 da student Setup o‘rnatiladi, N−1 → N ga yangilanadi va olib tashlanadi. Teacher uchun xuddi shu sikl joriy foydalanuvchi sifatida bajariladi. Yoziladiganlar: chiqish kodlari, `sc qc NetSchoolStudent` (SYSTEM), fayllar soni, `HKCU` qaydi (teacher), davomiylik, self-contained x64 ishga tushishi (D qarori 7). Yangilanishdan keyin qurilma ID si saqlanadi va birinchi xabar tasdiqlanadi.

### Task 6: N−1 ga qaytish: mijoz va hub (E05)

**Files:**
- Modify: `packaging/windows/student/check-wine.sh` (`rollback` rejimi)
- Create: `apps/api/test/migration/device-recovery.e2e.ts` (`apps/companion/e2e/student-recovery.e2e.ts` DeviceHost va .NET MSI ga ko‘chiriladi. Nest va Go variantlari bor)
- Create: `apps/api/test/migration/hub-rollback.e2e.ts`
- Lab (repodan tashqarida): `~/.netschool/migration-lab/go-build.sh` ga `previous <rev>` rejimi
- Modify: `docs/poc/migration-e-release.md` (E05 bo‘limi)

**Interfaces:**
- Qaytishning uch yo‘li bor. Ular uchun yangi mijoz kodi yozilmaydi:
  1. **Avtomatik.** D18: N 3 daqiqada hubga yetmasa, `rolled_back` holati bilan N−1 qaytadi.
  2. **Bitta PC, operator.** B04 tartibi: N olib tashlanadi va imzolangan N−1 Setup o‘rnatiladi.
  3. **Park bo‘yicha.** Qaytaruvchi reliz `prepare --source-rev <N−1> --version <N+1>` bilan yig‘iladi va paneldan xonalarga tarqatiladi.
- `MIGRATION_GO_HUB_PREVIOUS` muhit o‘zgaruvchisi N−1 Go binarini ko‘rsatadi. Bo‘lmasa, `hub-rollback.e2e.ts` `skipIf` bilan o‘tkazib yuboriladi.

- [ ] **Step 1: Failing tests.**
  - `check-wine.sh rollback`: N−1 → N → N olib tashlanadi → N−1. Profil va `helper.key` baytlari teng. SCM’da faqat `NetSchoolStudent`. `NetSchool Companion` uninstall qaydi va `electron*.exe` yo‘q.
  - `device-recovery.e2e.ts`: DeviceHost ro‘yxatdan o‘tadi. Wine prefiksida N−1 → N → N−1 bajariladi. Prefiksdagi profil bilan xost keyingi xabarni ayni qurilma ID si bilan `acknowledged` qiladi.
  - `hub-rollback.e2e.ts`: bazani N `migrate.Up` bilan ko‘taradi va N−1 binarini ishga tushiradi. `__drizzle_migrations` dagi ortiqcha qator N−1 ni to‘xtatmaydi. Go pipeline sinovi va bitta xabar sikli o‘tadi. N sxemasi orqaga mos bo‘lmasa, sinov yiqiladi va reliz eslatmasida «N−1 ga qaytish bazani tiklashni talab qiladi» deb yoziladi.
- [ ] **Step 2–4:** yiqilishini ko‘rish, yozish va o‘tkazish.
- [ ] **Step 5: Commit** — `test(migration): roll clients and the hub back to N−1 without Electron`

**Fizik (S1):** .NET N−1 o‘rnatilgan va ro‘yxatdan o‘tgan Windows x64 PC’da uchala yo‘l bajariladi. Yoziladiganlar: oldin va keyin qurilma ID si, `rolled_back` gacha ketgan vaqt, qaytishdan keyingi xabar tasdig‘i. Shuningdek `Get-Process` va uninstall kalitlarida Electron yo‘qligi `legacy-scan.ps1` (Task 18) bilan tekshiriladi. Natijalar `E07.qaytish` qatoriga kiritiladi.

### Task 7: Ruxsat va maxfiylik (E06)

**Files:**
- Create: `apps/api/test/migration/e06-access.e2e.ts` (Go hub, `fallback: false`)
- Modify: `docs/poc/migration-e-release.md` (E06 bo‘limi)

**Interfaces:** Consumes C go-* fixture’lari va DeviceHost.

- [ ] **Step 1: Failing test.** Aktyorlar: A va B xona o‘qituvchilari, boshqa sayt admini, B xonasi qurilmasi va muddati tugagan dars qurilmasi. Ular quyidagi yo‘llarga so‘rov yuboradi: buyruqlar, namoyish, dars fayllari, yozuvlar, masofaviy sessiyalar, yordam so‘rovlari va kvitansiya. Kutilgan natijalar:
  - HTTP kodi va xato kodi Nest bilan bir xil (`403 scope_denied`, `404`, `409`).
  - Har bir rad etish uchun `audit_events` da `denied` qatori bor. Hub qayta ishga tushgandan keyin ham audit qatorlari soni o‘zgarmaydi.
  - `outbox`, `audit_events` va `events` ning jsonb maydonlarida JPEG (`FFD8FF`), H.264 start code va MP4 `ftyp` naqshlari yo‘q.
- [ ] **Step 2–4:** TDD sikli.
- [ ] **Step 5: Commit** — `test(migration): reject foreign rooms, expired lessons and unsigned requests on the Go hub`

**Fizik (S1):** B o‘qituvchisining WPF ilovasida A xonasi ko‘rinmaydi. Dars tugagach PC overlay va yozuvni to‘xtatadi. Band 22 natijasi ham shu qatorga ulanadi. Natijalar `E07.ruxsat` qatoriga kiritiladi.

### Task 8: Yuk sinoviga ruxsat (E07)

**Files:** Modify `docs/poc/migration-e-release.md` (S1 tartibi: B06 → `migration-d-windows.md` → E01 → E02 → E04 → E05 → E06, taxminiy vaqt bilan), `docs/superpowers/plans/2026-12-20-dotnet-go-migratsiya.md` (E bo‘limi), `2026-12-21-dotnet-go-ish-jadvali.md` (E qatorlariga havolalar).

- [ ] **Step 1:** `node scripts/poc/criteria.mjs gate E07` ishga tushiriladi. Lokal kutilgan natija: kod 1, `B06.*` va `E07.*` ochiq ro‘yxatda chiqadi.
- [ ] **Step 2: To‘liq regressiya.** `pnpm typecheck && pnpm lint`, `pnpm test`, `pg-go-tests.sh current`, `go-build.sh current && pnpm exec vitest run --project migration`, `node scripts/poc/matrix.mjs` va `node scripts/poc/criteria.mjs`.
- [ ] **Step 3: Commit** — `docs(plan): prepare the E-stage joint session and gate`

**Fizik (S1 oxiri):** `gate E07` faqat B06 va `E07.*` qatorlari yopilgandan keyin 0 qaytaradi. Shundan keyingina F bosqichi boshlanadi.

### Task 9: 30 ta haqiqiy PC (F01)

**Files:**
- Create: `scripts/migration/campus-report.sql`, `scripts/migration/campus_report.py`, `tests/migration/test_campus_report.py`
- Create: `scripts/migration/reconnect_watch.py` (bu vazifada faqat `record` rejimi), `tests/migration/test_reconnect_watch.py`
- Modify: `tests/migration/classroom_probe.go` (`fanout` rejimi: N o‘qituvchi kiradi, darslar ochiladi, M marta to‘siqdan keyin bir vaqtda xabar yuboriladi. CSV: `command_id`, `room_id`, `sent_at_ms` (so‘rov yuborilishidan oldin), `http202_ms`)
- Create: `apps/api/test/migration/f01-rehearsal.e2e.ts`
- Create: `docs/poc/migration-f-load.md` (F runbook’i, F01 bo‘limi)
- Modify: `scripts/migration/measure-service.ps1` (zarur bo‘lsa `-ServiceName NetSchoolStudent` va UI jarayonini dars davomida o‘lchash. D qarori 3: SYSTEM)
- Modify: `.github/workflows/ci.yml` (python testi)

**Interfaces:**
- `reconnect_watch.py record --rooms <fayl>|--all --interval 5 --out <csv>` har 5 s da `psql` orqali `devices.last_heartbeat_at` ni o‘qiydi va faqat o‘zgargan qiymatlarni yozadi: `device_id`, `heartbeat_at`. Heartbeat 10 s da bir keladi, shuning uchun har heartbeat vaqti aniq saqlanadi. Ketma-ket so‘rovlar orasida 15 s dan katta uzilish bo‘lsa, oxirida `gaps` qatori yoziladi.
- `campus-report.sql`: psql o‘zgaruvchilari `:from`, `:to` va ixtiyoriy `:rooms`. Natija nishon bo‘yicha CSV: xona, dars, buyruq, tur, `issued_at`, qurilma, `sent_at`, `acknowledged_at`, `finished_at`, yakuniy holat, holatlar bo‘yicha kvitansiyalar soni, dars xonasi (`lesson_devices` a’zoligi) va qurilma xonasi. Oxirgi qatorda jami qatorlar soni turadi.
- `campus_report.py <csv> --heartbeats <reconnect_watch record CSV> [--sends <fanout CSV>] --scope room|campus --clock <chrony.json> --environment … --out …`. `online_at_issue`: heartbeat jurnalida `[issued_at − 30 s, issued_at]` oralig‘ida heartbeat bor. Har xona uchun n, p95, p99, maks, `unanswered` va `offlineAtIssue` chiqadi. Fleet bo‘yicha qadamlar:
  - K02 yoki K03: `--sends` dagi `sent_at_ms` → `acknowledged_at`. `--sends` bo‘lmasa, K02/K03 yozilmaydi, `issued_at` asosidagi raqamlar faqat `details` ga tushadi;
  - K10: onlayn nishon, oyna oxirida yakuniy kvitansiyasiz;
  - K11: bir nishon uchun bittadan ortiq yakuniy o‘tish yoki yakundan keyingi `acknowledged`;
  - K12: qurilma xonasi dars xonasiga teng emas.
  Xonalar bo‘yicha CSV ham yoziladi. Quyidagi hollarda kod 2: oynada buyruq yo‘q; jami qator soni mos emas; heartbeat jurnali oynani to‘liq qoplamaydi.

- [ ] **Step 1: Failing tests.**
  - `test_reconnect_watch.py`: `test_record_writes_only_changes`, `test_record_marks_gaps`.
  - `test_campus_report.py`: `test_missing_receipts_count_as_lost`, `test_offline_at_issue_excluded_from_denominator`, `test_report_long_after_window_uses_heartbeat_log` (hisobot oynadan 8 soat keyin yurganda ham maxraj o‘zgarmaydi), `test_missing_heartbeat_log_exits_2`, `test_latency_starts_at_driver_send`, `test_no_sends_no_k02`, `test_foreign_room_counted`, `test_duplicate_terminal_counted`, `test_empty_window_exits_2`, `test_truncated_csv_exits_2`, `test_room_p95_uses_percentile`.
  - `f01-rehearsal.e2e.ts`: lokal Go hubda 30 ta DeviceHost agenti bitta to‘liq dars o‘tkazadi: boshlash, 20 xabar (`fanout` orqali), fayl, namoyish ruxsati, yordam, tugatish. Dars davomida `reconnect_watch.py record` ishlaydi. Keyin `psql --csv -f campus-report.sql` va `campus_report.py` yurgiziladi. Kutilgan natija: barcha qadamlar `partial` (lab), `observed == 30`, K10 = K11 = K12 = 0.
- [ ] **Step 2–4:** TDD sikli.
- [ ] **Step 5: Commit** — `feat(migration): report per-room delivery, loss and duplicates from the hub database`

**Fizik (S2):** 30 ta PC’li xonada (.NET N) 45–80 daqiqalik bitta to‘liq dars o‘tkaziladi. Xabarlar o‘qituvchilar segmentidagi mashinadan `fanout` bilan yuboriladi, butun dars davomida `reconnect_watch.py record` ishlaydi. Yoziladiganlar:
- har PC bo‘yicha `NetSchoolStudent` va `NetSchool.Student` jarayonlarining CPU o‘rtachasi va p95 hamda RAM maksimumi;
- K10–K12 va xona p95, p99 va oxirgi javob;
- uchta PC va o‘qituvchi PC’sidan NetProbe RTT;
- chrony offsetlari.

D qarori 4 shu yerda tekshiriladi. 30 PC bilan ham xona p95 50 ms dan oshsa, F03 dan oldin barcha buyruq turlari WSS ga o‘tkaziladi (C8 asosida) va bu qaror bayonnomaga yoziladi.

### Task 10: 300 va 1 000 mijoz (F02)

**Files:**
- Modify: `scripts/migration/build-device-host.sh` (`--rid osx-arm64|linux-x64`)
- Modify: `tests/migration/DeviceHost/Program.cs` (`agents --count N --manifest <seed.json> --hub <origin> --ca <pem>`: har agent batch token bilan ro‘yxatdan o‘tadi va holat va xabar vaqtlarini JSON qatorlarga yozadi)
- Create: `scripts/migration/load-seed.mjs` (`scripts/poc/hub-client.mjs` orqali admin API: bino, xonalar, o‘qituvchilar va batch enrollment. Natija `seed.json`)
- Create: `scripts/migration/sample_host.py`, `scripts/migration/pg-sampler.sql`, `tests/migration/test_sample_host.py`
- Modify: `docs/poc/migration-f-load.md` (F02 bo‘limi)

**Interfaces:**
- `sample_host.py record --source proc|ps:<pid>|docker:<nom>|pg --interval 1 --out <csv>`. `proc` Linux xostini butunligicha o‘lchaydi: CPU, band yadrolar, RAM va `/proc/net/dev` baytlari. `pg` har intervalda `pg-sampler.sql` ni bajaradi: outbox chuqurligi, eng eski outbox yoshi, holatlar bo‘yicha ulanishlar, kutish hodisalari va bloklar.
- `sample_host.py summarize <csv>… --server <nom> --central` K08 (CPU p95) va K09 (RAM maks) qadamlarini beradi. Har server alohida `details.servers[]` ga yoziladi, LiveKit tugunlari ham alohida.

- [ ] **Step 1: Failing tests.** `test_sample_host.py`: sintetik `/proc/stat` juftligidan CPU foizi; RAM ulushi `MemAvailable` bo‘yicha; ikkita server berilsa, eng kattasi tanlanadi; `--central` bo‘lmagan dalilda server sharti yo‘q. `load-seed.mjs` uchun `scripts/migration/test/load-seed.test.ts`: soxta hub bilan 10 xona va 10 o‘qituvchi yaratiladi, ikkinchi yurish takror yaratmaydi.
- [ ] **Step 2–4:** TDD. Lokal mashq: Go hub, PG17 lab, 300 osx DeviceHost agenti va Task 9 dagi `fanout`. `sample_host.py --source ps:<hub pid>` va `--source pg` bilan `environment:"lab"` dalili yoziladi.
- [ ] **Step 5: Commit** — `feat(migration): seed external hubs and sample host and database load`

**Fizik (S2):** maqsadli server (16/32) ishlatiladi. Agentlar alohida Linux x64 yuk mashinasida ishlaydi. 30 ta haqiqiy PC ham ulanadi. Ikki bosqich bor: 300, keyin 1 000 mijoz. Har birida 30 daqiqa barqaror yuk va 20 marta xabar yuboriladi. Har bosqich uchun yoziladiganlar: outbox chuqurligi va eng eski yoshi, band yadrolar, RAM, NIC baytlari, xabar p95 va K10–K12.

### Task 11: 3 000 virtual mijoz, 1/2/4 shlyuz (F03)

**Files:**
- Create: `scripts/migration/gateways/{run.sh,haproxy.cfg.tmpl}` (`go-ingress.e2e.ts` dagi HAProxy sozlamasi shu yerga ko‘chiriladi. `run.sh N` N ta Go shlyuzini va HAProxy’ni ishga tushiradi)
- Create: `scripts/migration/profile-capture.sh` (Go `pprof` 30 s va `pg_stat_statements` dampi)
- Modify: `docs/poc/migration-f-load.md` (F03 bo‘limi va K03 tarmoq qarori)

**Interfaces:** Consumes Task 10 `DeviceHost agents`, `classroom_probe fanout`, `sample_host.py` va `campus_report.py`.

- [ ] **Step 1–4:** `run.sh 1|2|4` uchun smoke sinovi yoziladi: har topologiyada 30 agent `online`. Lokal mashq Mac’da 3 000 agent bilan 1/2/4 shlyuzda o‘tkaziladi. B01 dagidek bo‘linish yoziladi (HTTP 202, kadr yoki poll, bazadagi ACK). Natija `lab`.
- [ ] **Step 5: Commit** — `feat(migration): compare one, two and four gateways under 3 000 devices`

**K03 tarmog‘i:** B01 da Mac’da 100 xona p95 2,8–3,3 s chiqqan edi, chegara 250 ms. F03 C08 dan keyin, Nest’siz Go bilan maqsadli serverda qayta o‘lchanadi. p95 > 250 ms bo‘lsa, `profile-capture.sh` dalili yig‘iladi va variantlar egasiga qaror uchun beriladi: (a) barcha turlar WSS orqali (D qarori 4); (b) nishonlarni partiya bilan yozish; (c) o‘qituvchi API’sini alohida jarayonga ajratish. Qayta o‘lchov o‘tmaguncha `gate F07` yopilmaydi.

**Fizik (S2):** 3 000 agent alohida yuk mashinasidan (kerak bo‘lsa ikkitadan) ulanadi. PostgreSQL haqiqiy. 1, 2 va 4 shlyuz solishtiriladi. Har topologiya uchun yoziladiganlar: K02 (30 oluvchi, 3 000 ulangan), K03, CPU, RAM va PG navbati.

### Task 12: 100 namoyish (F04)

**Files:**
- Create: `tests/migration/NetProbe/{NetProbe.csproj,Program.cs}` (win-x64 single-file. `--echo :<port>` server, `--to <host:port> --rate 50 --seconds N` mijoz. Mikrosekund aniqlikdagi RTT va ketma-ketlik bo‘yicha yo‘qotish. `--self-test`. K01 va K07 qadamlari JSON’da)
- Modify: `native/media/classroom_test.go`, `native/media/test-interop.sh` (`--rooms N` va tashqi LiveKit URL/CA: N nashriyotchi × 30 tomoshabin. Xona bo‘yicha birinchi AU p95, kanal p95 va yo‘qotish. Faqat `classroom` build tegi bilan)
- Modify: `docs/poc/migration-f-load.md` (F04 bo‘limi)

- [ ] **Step 1: Failing test.** `NetProbe --self-test` loopback’da har 100-paket tashlanganda 1 % ± 0,1 yo‘qotish beradi, RTT p95 > 0 va kod 0. `test-interop.sh --classroom --rooms 2` 60 tomoshabinning hammasi kadr olganini tekshiradi.
- [ ] **Step 2–4:** `nsdotnet publish` (NetProbe) va `./native/media/test-interop.sh --classroom --rooms 4` lokal mashq sifatida.
- [ ] **Step 5: Commit** — `feat(migration): probe LAN latency and loss and load many classroom shows`

**Fizik (S2):** 99 ta virtual xona LiveKit’ni yuklaydi. Bitta haqiqiy xonada B02 runbook’i bo‘yicha K04 kamera bilan o‘lchanadi (`show-markers.ps1`, `display-latency.py`). Har haqiqiy PC va o‘qituvchi PC’sida video davomida NetProbe 10 daqiqa ishlaydi (K01, K07). Har LiveKit tugunida `sample_host.py` alohida yurgiziladi. Birinchi kadr, kechikish va tarmoq yuki yoziladi.

### Task 13: Xizmat uzilishi (F05)

**Files:**
- Modify: `scripts/migration/reconnect_watch.py` (`watch` rejimi), `tests/migration/test_reconnect_watch.py`
- Create: `apps/api/load/outage.load.ts` (`OUTAGE=gateway|db|media`. Go shlyuzlari, PG lab, DeviceHost agentlari va LiveKit lab)
- Modify: `docs/poc/migration-f-load.md` (F05 bo‘limi)

**Interfaces:**
- `reconnect_watch.py watch --rooms <fayl> --mark enter|healthz:<origin> --ca <pem> --timeout 60 --scope room|campus --out …`. Skript har 250 ms da `psql` orqali `devices.last_heartbeat_at` ni o‘qiydi. Belgilash paytida `t_restore` bazadagi `now()` dan olinadi. `enter` rejimida operator Enter’ni kabelni ulashdan **oldin** bosadi, shunda o‘lchov konservativ bo‘ladi. `healthz` rejimida birinchi 200 javob olinadi. Belgilash bilan birga har xonaning faol darsiga `classroom_probe` orqali bitta sinov xabari («Tarmoq sinovi») yuboriladi. D Task 10 dagi kabi tiklanish heartbeat ham, poll ham qaytganini bildiradi. Har qurilma uchun tiklanish vaqti = max(`t_restore` dan keyingi birinchi heartbeat, sinov xabarining `acknowledged_at`) − `t_restore`. Natija: p95, maks va qaytmaganlar soni (K05 yoki K06). Belgilashdan oldingi 25 s da har qurilmada kamida 2 ta yozuv bo‘lmasa, kod 2: heartbeat yozuvi siyrak. Xonada faol dars bo‘lmasa ham kod 2.
- `outage.load.ts`: 5 s va 60 s da qaytgan va qolgan agentlar soni. Uzilish paytidagi ulanish urinishlari tezligi HAProxy `show stat` dan olinadi (D10 da 3 000 PC uchun ≈ 4 000/s kutilgan). Faqat `env.sh` dagi lab konteyneri pauza qilinadi, nomi `netschool-` bilan boshlansa sinov to‘xtaydi.

- [ ] **Step 1: Failing tests.** `test_reconnect_watch.py`: `test_sparse_heartbeat_exits_2`, `test_never_returned_counted`, `test_restore_time_from_db_clock`, `test_recovery_waits_for_probe_ack` (heartbeat 0,5 s da, ack 1,8 s da → 1,8 s), `test_no_active_lesson_exits_2`. `outage.load.ts`: 300 agent bilan `gateway` holatida 60 s da qolganlar 0.
- [ ] **Step 2–4:** TDD va uchala uzilish uchun lokal mashq.
- [ ] **Step 5: Commit** — `feat(migration): measure reconnection after gateway, database and media outages`

**Fizik (S2):** har uzilish alohida qilinadi: shlyuz jarayoni yoki quvvati o‘chiriladi; PG xizmati 30 s to‘xtatiladi; LiveKit tuguni to‘xtatiladi. Bir xona kommutator porti uziladi (K05, `enter`). Hub qayta ishga tushiriladi (K06, `healthz`). Har holatda qaytganlar va qolganlar soni yoziladi.

### Task 14: 8 soatlik sinov (F06)

**Files:** Modify `scripts/migration/sample_host.py` (`trend` buyrug‘i), `tests/migration/test_sample_host.py`, `docs/poc/migration-f-load.md` (F06 bo‘limi).

**Interfaces:** `sample_host.py trend <csv> --column rss|outbox_depth --bucket 1h`. Har bo‘lak medianasi hisoblanadi. Mediana ketma-ket ≥ 6 bo‘lakda qat’iy oshsa va oxirgi bo‘lak birinchisidan > 1,10 marta katta bo‘lsa, `failed`.

- [ ] **Step 1–4:** sinovlar: `test_trend_flat_passes`, `test_trend_monotonic_fails`, `test_trend_spike_then_flat_passes`. Lokal mashq: 300 agent bilan 1 soat, `--bucket 10m`.
- [ ] **Step 5: Commit** — `feat(migration): flag steady memory and queue growth in long runs`

**Fizik (S2):** F03 da tanlangan quvvatda 8 soat ishlatiladi. Har soatlik oynada `campus_report.py` yurgiziladi, mezonlar saqlanishi kerak. RSS (har jarayon) va outbox bo‘yicha trend yoziladi.

### Task 15: Kampusga chiqish qarori (F07)

**Files:**
- Create: `docs/poc/templates/f07-decision.md` (zaxiradan tiklash, N−1, resurs jadvali, tarqatish rejasi, auto-update qarori, imzo egasi, imzo maydonlari)
- Modify: `docs/poc/migration-f-load.md` (F07 bo‘limi)
- Lokal shox `prep/f07-rollout` (qo‘llanmaydi): `scripts/auto-update/lib.mjs` va `auto-update.mjs` va ularning testlari:
  - `PC_PATHS` ga `native/dotnet/`, `packaging/windows/`, `scripts/release/` va `scripts/release-dotnet.mjs` qo‘shiladi.
  - `NETSCHOOL_AUTO_UPDATE_PC=off` bo‘lsa, kompyuter relizi yig‘ilmaydi va tarqatilmaydi. Hub yangilanishi davom etadi.
  - `up --build` dan keyin `org.opencontainers.image.revision` maqsad commit bilan solishtiriladi, mos kelmasa qaytariladi (band 11).

**Interfaces:**
- `lib.mjs` ga `pcReleaseEnabled(env) -> boolean` qo‘shiladi. Standart qiymat `false`: tashkilot miqyosidagi tarqatish yoqilmaguncha o‘chiq turadi. `needsPcRelease` .NET yo‘llarini taniydi.

- [ ] **Step 1: Failing tests (prep shoxida).** `lib.test.ts`: `needsPcRelease(['native/dotnet/NetSchool.Service/X.cs']) === true`; `pcReleaseEnabled({}) === false`. `cycle.test.ts`: revision mos kelmasa, oldingi commit tiklanadi va `failedSha` yoziladi.
- [ ] **Step 2–4:** prep shoxida TDD, keyin `pnpm vitest run --project unit scripts/auto-update/test`.
- [ ] **Step 5: Commit (faqat `prep/f07-rollout` da)** — `feat(auto-update): keep PC rollout manual during the campus migration`. Asosiy shoxga merge qilinmaydi.

**Fizik (S3):** maqsadli serverda oflayn zaxira `data-check.sh --environment staging` bilan tiklanadi (`F07.tiklash`, M18). Hub va mijoz N−1 ga qaytariladi (`F07.n-1`). F02, F03 va F06 natijalaridan resurs jadvali tuziladi: yadro, RAM, disk, NIC, LiveKit tugunlari soni (`F07.resurs`). G runbook’i, `prep/f07-rollout` ni qo‘llash va hubni Go’ga o‘tkazish yo‘li egasi bilan tasdiqlanadi (`F07.reja`, `decision`).

### Task 16: Kampusga tarqatish runbook’i (G01–G05)

**Files:** Create `docs/poc/migration-g-rollout.md`, `docs/poc/templates/g-wave-day.md`.

Runbook mazmuni:
- **Oldindan shartlar:** `gate F07` yopilgan. Hub Go’da ishlaydi (F07 qaroridagi yo‘l). G01 dan oldin ikkita imzolangan .NET relizi (N−1 va N) panel paketlarida turadi. Har to‘lqindan oldin qaytaruvchi reliz (E05, 3-yo‘l) imzolab tayyorlanadi. O‘rnatish darsdan tashqari vaqtda bajariladi. IT bilan aloqa belgilanadi. Har to‘lqin kuni ertalab `reconnect_watch.py record --all` ishga tushiriladi.
- **Qaytish hech qachon Electron’ga bo‘lmaydi.** Qaytish nishoni faqat oldingi .NET relizi. PC birinchi o‘tishda .NET egallashidan oldin yiqilsa, eski stek o‘chirilmagan bo‘ladi (D18). Bu Electron’ni qayta o‘rnatish hisoblanmaydi, lekin PC `legacy:found` bo‘lib qoladi va to‘lqin o‘sha xona uchun muvaffaqiyatsiz sanaladi.
- **Tarqatish:** har xona uchun panel → «Dasturlar» → tarqatish. Preview’dagi son xonadagi PC soniga teng bo‘lishi kerak. Go helper’dan o‘tish D18 bo‘yicha.
- **To‘lqinlar:**

| To‘lqin | Xona / PC | Tanlash | Kun davomida | Kun oxirida | Mezonlar |
| --- | --- | --- | --- | --- | --- |
| G01 | 1 / 30 | F01 xonasi | qabul, bir marta kabel uzilishi, yordam | `wave-day.sh G01` | K05, K10–K12 (`partial` miqyos) |
| G02 | 10 / 300 | A01 varag‘idagi kamida 3 xil kommutator segmenti | namoyish, yangilash (N+patch), darslar almashishi | + bitta xonada K04 | K04, K10–K12 |
| G03 | 30 / 900 | + barcha binolar | xona hisobotlari, xato manzil va takror | har xona CSV | K10–K12 |
| G04 | 60 / 1 800 | + eng band segmentlar | tarmoq (NetProbe), baza (`pg`), RAM | + `sample_host`, NetProbe | K01, K07–K09 |
| G05 | 100 / 3 000 | hammasi | barcha kampus ssenariylari | to‘liq yig‘uvchilar | K01–K12 |

- **To‘xtatish (spec, aynan):** «Xato amal yoki ma’lumot yo‘qolishi aniqlansa, tarqatish to‘xtatiladi.» Amallar: keyingi to‘lqin boshlanmaydi, paneldagi tarqatishlar pauza qilinadi, zararlangan xonalar E05 ning 3-yo‘li bilan qaytariladi, voqea bayonnomasi yoziladi. Tuzatilgach o‘sha to‘lqin kuni qayta o‘tkaziladi.
- **H01** (G05 dan keyin): Task 18 qadamlari.

- [ ] **Step 1:** runbook va shablon yoziladi. Har to‘lqin qatoridagi har bir buyruq Task 9–13 yig‘uvchilari va Task 17 dagi `wave-day.sh` ga mos ekani tekshiriladi.
- [ ] **Step 2: Commit** — `docs(poc): plan the 1→100 room campus rollout`

**Fizik (S4–S8):** har to‘lqin kamida bir ish kuni kuzatiladi. Kun oxirida `G0n` qatori `campus` dalili bilan to‘ldiriladi.

### Task 17: Kunlik to‘lqin hisoboti va to‘xtatish qoidasi (G)

**Files:** Modify `scripts/migration/campus_report.py` (`--wave G0n --rooms-file`. Natijada `stop`), `tests/migration/test_campus_report.py`. Create `scripts/migration/wave-day.sh`.

**Interfaces:**
- `campus_report.py --wave …` `"stop": true` qaytaradi va kod 3 bilan chiqadi, agar K10, K11 yoki K12 > 0 bo‘lsa yoki `file-check.sql` yo‘qolgan fayl topsa.
- `wave-day.sh <G0n> <sana> <rooms-file>` `campus-report` (kunlik heartbeat jurnali va `fanout` CSV bilan), `reconnect_watch watch` natijasi (agar uzilish o‘tkazilgan bo‘lsa), `sample_host summarize` va `legacy-report.sql` ni ketma-ket yurgizadi. Heartbeat jurnali bo‘lmasa, skript to‘xtaydi. Natijalar `docs/poc/results/<sana>-<g0n>-*.json` ga yoziladi, bayonnoma skeleti `g-wave-day.md` dan olinadi. `stop` bo‘lsa, birinchi qatorda «TARQATISH TO‘XTATILSIN» chiqadi.

- [ ] **Step 1–4:** sinovlar: `test_stop_on_foreign_delivery`, `test_stop_on_lost_file`, `test_no_stop_when_clean`. `wave-day.sh` Task 9 mashq bazasida `lab` bilan yurgiziladi.
- [ ] **Step 5: Commit** — `feat(migration): stop a rollout wave on wrong-room delivery or data loss`

### Task 18: Eski o‘rnatishlarni tekshirish (H01)

**Files:**
- Modify: `native/dotnet/NetSchool.Service/Windows/LegacyStack.cs`, `native/dotnet/NetSchool.Service/checks/` (`LegacyScanChecks`)
- Create: `scripts/migration/legacy-report.sql`, `scripts/migration/legacy-scan.ps1`
- Modify: `docs/poc/migration-g-rollout.md` (H01 bo‘limi)

**Interfaces:**
- `LegacyStack.Scan() -> LegacyScan { int ElectronProcesses; bool CompanionInstalled; bool UpdaterPresent; bool AutostartPresent; bool HelperService; int WebView2InNetSchoolDirs }`. Companion o‘rnatadigan yo‘llar va autostart qaydlari `pack-win.mjs` va Go `install` dan olinadi. `Present()` shu natijadan hisoblanadi.
- Xizmat `PUT /device/helper/status` dagi mavjud `features` ro‘yxatiga `legacy:none` yoki `legacy:found` ni qo‘shadi. Sxemada qator ≤ 32 belgi, ro‘yxat ≤ 20. Shartnoma o‘zgarmaydi.
- `legacy-report.sql` har xona bo‘yicha `legacy:found`, `legacy:none` va hisobot yo‘q yoki eskirgan (`helper_status_at` C11 dagi `HELPER_STATUS_FRESH_MS` dan eski) qurilmalarni sanaydi.
- `legacy-scan.ps1 -Role Student|Teacher -Out <json>` faqat o‘qiydi: jarayonlar, HKLM/HKCU Uninstall va Run kalitlari, rejalashtirilgan vazifalar, `NetSchoolHelper` xizmati, NetSchool kataloglaridagi `electron*`/`msedgewebview2*`. `Teacher` rejimi Electron o‘qituvchi qobig‘i (`apps/desktop` paketi o‘rnatadigan yo‘llar, yorliq va autostart) ni ham tekshiradi. O‘qituvchi PC’larida SYSTEM xizmati yo‘q, shuning uchun ular hubga o‘zi hisobot bermaydi.

- [ ] **Step 1: Failing tests.** `LegacyScanChecks` soxta portlar bilan: Electron jarayoni → `found`; faqat NetSchool’ga tegishli bo‘lmagan WebView2 → `none`. `legacy-scan.ps1` PowerShell 7 konteynerida `check-signed.ps1` sinovlaridagi kabi soxta ma’lumot bilan ishlaydi: toza profil → 0, Companion uninstall kaliti → 1, `-Role Teacher` da desktop qobig‘i yorlig‘i → 1.
- [ ] **Step 2–4:** TDD (`nsdotnet run … ServiceCheck.csproj -- --portable`).
- [ ] **Step 5: Commit** — `feat(service): report leftover Electron installs to the hub`

**Fizik (S9):** `legacy-report.sql` 3 000 talaba qurilmasi bo‘yicha yurgiziladi. IT har xonadagi kamida bitta talaba PC’sida va barcha 100 o‘qituvchi PC’sida `legacy-scan.ps1` ni ishga tushiradi. `package-scan.sh` hub `packages` volume’i va chiqarilgan relizlar ustida ishlatiladi. Natijalar `H01`, M13 va M14 qatorlariga kiritiladi.

### Task 19: Eski mijozlarni koddan chiqarish, tayyor o‘zgarish (H02)

**Files (lokal `prep/h02-electron-removal` shoxi, `prep/f07-rollout` ustiga qayta asoslanadi):**
- Delete: `apps/companion/`, `apps/desktop/`, `apps/web/src/desktop-bridge.d.ts`. `apps/web/src/classroom/show-control.tsx` dan desktop shoxlari olib tashlanadi. `scripts/migration/companion-vectors.ts` o‘chiriladi.
- Modify: `vitest.config.ts` (`companion-e2e`, `classroom-lab` va `desktop-e2e` olib tashlanadi), `package.json` (`test:e2e:companion`, `test:load:classroom-ui` va `test:e2e:desktop` olib tashlanadi), `pnpm-workspace.yaml`, `pnpm-lock.yaml`
- Modify: `scripts/release.mjs`. Windows → `release-dotnet.mjs`. Unix → `packaging/{linux,macos}/student` va Go helper (D qarori 5: Unix’da Companion yo‘qoladi).
- Modify: `tests/e2e/support/student.ts` va `tests/e2e/overlay.e2e.ts` DeviceHost’ga o‘tadi. `apps/api/load/classroom.load.ts` ham DeviceHost agentlariga o‘tadi. `apps/api/test/migration/companion-vectors.test.ts` faqat fixture’ni tekshiradi, JSON muzlatilgan manba bo‘ladi.
- Saqlanadi: `native/helper` (Unix va Windows manbasi, alohida qaror), `native/media`, `packages/*`, `apps/api`.
- Create (asosiy shoxda): `scripts/migration/apply-gated.sh`, `scripts/migration/test/apply-gated.test.ts`

**Interfaces:** `apply-gated.sh <prep-shox> <darvoza>…` har darvoza uchun `node scripts/poc/criteria.mjs gate <g>` ni chaqiradi. Hammasi 0 bo‘lsagina `git merge --no-ff --no-edit <prep-shox>` bajariladi. Aks holda ochiq qatorlar chiqariladi va kod 1.

- [ ] **Step 1: Failing test.** `apply-gated.test.ts` vaqtinchalik git repoda ishlaydi: ochiq darvozada shox merge qilinmaydi (`HEAD` o‘zgarmaydi), kod 1; yopiq darvozada merge qilinadi.
- [ ] **Step 2: Prep shoxida o‘chirish commitlari.** `feat!: remove the Electron student and teacher apps`.
- [ ] **Step 3: Prep shoxida tekshiruv.** `pnpm install --frozen-lockfile` (lockfile oflayn qayta yaratilmasa, tarmoq kerakligi bayonnomaga yoziladi), `pnpm typecheck && pnpm lint`, `pnpm test`, migration (Go), `pnpm test:e2e` (Go), `pnpm test:e2e:web`, `electron-refs.sh`.
- [ ] **Step 4: Qo‘llamaslik.** `apply-gated.sh prep/h02-electron-removal H01` hozir kod 1 qaytarishi kerak. `git diff --stat feat/dotnet-go-migration...prep/h02-electron-removal` reja hujjatiga yoziladi.
- [ ] **Step 5: Commit (asosiy shoxda faqat skript)** — `feat(migration): apply prepared removals only behind closed gates`

### Task 20: Yig‘ish va CI yo‘llari (H03)

**Files:**
- Create (asosiy shoxda): `scripts/migration/electron-refs.sh`, `tests/migration/electron-refs-allow.txt` (`docs/**` va ADR’lar tarixiy matn sifatida)
- Create (asosiy shoxda): `scripts/migration/clean-build.sh`
- Modify (`prep/h03-ci`, `prep/h02-*` ustida): `.github/workflows/ci.yml` (`companion-e2e` ishi va Electron o‘rnatish qatorlari olib tashlanadi; student MSI takroriyligi `teacher-installer.yml` naqshida qo‘shiladi; python va `criteria.mjs` tekshiruvlari)

**Interfaces:**
- `electron-refs.sh [--evidence …]` `git ls-files` bo‘yicha qidiradi: `electron`, `@electron/`, `electron-builder`, `ELECTRON_`, `test:e2e:companion`, `msedgewebview2|WebView2`. Qidiruv `package.json`, lockfile, workflow’lar, `scripts/`, Dockerfile’lar va `packaging/` da bajariladi. Natija ikki qadam: M15 (workflow bo‘lmagan topilmalar) va M16 (workflow topilmalari). Ruxsat ro‘yxati qatorlari sababi bilan yoziladi.
- `clean-build.sh <rev> --out <json>` `git archive <rev>` ni yangi Docker volume’iga chiqaradi. Workspace artefaktlari ishlatilmaydi. Bosqichlar: `node:24` da `pnpm install --frozen-lockfile`, `build:web` va `typecheck`; `golang:1.26.12` da hub (`GOPROXY=off`, faqat o‘qiladigan modul keshi); SDK 10.0.405 da student va teacher MSI ikki marta yig‘iladi va xeshlar solishtiriladi; oxirida `electron-refs.sh`.

- [ ] **Step 1: Failing test.** `scripts/migration/test/electron-refs.test.ts` vaqtinchalik repoda tekshiradi: `package.json` dagi `"electron"` → M15 = 1; workflow’dagi `xvfb-run -a pnpm test:e2e:companion` → M16 = 1; ruxsat ro‘yxatidagi `docs/adr/x.md` → 0.
- [ ] **Step 2–4:** asosiy shoxda `electron-refs.sh` hozir > 0 beradi (kutilgan). Prep shoxida M15 = M16 = 0. `clean-build.sh prep/h03-ci` ikki MSI xeshini teng chiqaradi. CI YAML `lib.mjs` dagi `ciJobs()` bilan kutilgan ishlar ro‘yxatiga solishtiriladi. Masofaviy CI ishga tushirilmaydi.
- [ ] **Step 5: Commit** — asosiy shoxda `feat(migration): count Electron references and build releases from a clean tree`. Prep shoxida `ci: drop Electron jobs and build the .NET installers`.

**Fizik (S9):** `apply-gated.sh` dan keyin `clean-build.sh` yakuniy reliz commitida toza mashinada bajariladi. Natija M15 va M16 uchun `clean-build` dalili bo‘ladi.

### Task 21: Eski API yo‘li (H04)

**Files:**
- Modify (asosiy shoxda): `apps/hub-go/httpx/route.go` va `route_usage_test.go`. Har 5 daqiqada `route_usage` log qatori yoziladi: yo‘l naqshi, `fallback` bayrog‘i va mijoz sinfi (User-Agent birinchi tokeni, ≤ 32 belgi). Hisob faqat xotirada yuritiladi, DB’ga yozilmaydi.
- Create: `scripts/migration/route_usage.py`, `tests/migration/test_route_usage.py`
- Lokal `prep/h04-nest-removal`: `apps/hub-go/nestproxy`, `HUB_NEST_UPSTREAM`/`HUB_NEST_CA`, compose’dagi Nest `api` xizmati (`hub` qoladi) va B01 `/device/messages/ws` prototipi olib tashlanadi. Prototip faqat `route_usage` da nol bo‘lsa o‘chiriladi. `apps/api` (sxema, drizzle, test support, parity sinovlari) saqlanadi.

**Interfaces:** `route_usage.py <log>… --out …`. Qadamlar: `fallbackHits` (talab 0), har yo‘lga chaqiruvlar soni va faqat Electron mijozi (`node`/`Electron` UA) chaqirgan yo‘llar ro‘yxati.

- [ ] **Step 1: Failing tests.** `TestRouteUsageAggregates`: 3 so‘rovdan bitta qator `count=3` chiqadi, UA kesiladi. `test_route_usage.py`: fallback hisobi va Electron’ga xos yo‘llar.
- [ ] **Step 2–4:** TDD. Prep shoxida N−1 .NET mijozi (`device-recovery.e2e.ts`) va `pnpm test:e2e` Nest’siz hubda o‘tadi.
- [ ] **Step 5: Commit** — asosiy shoxda `feat(hub-go): log route usage to find unused legacy paths`

**Fizik (S8–S9):** G05 kunining loglari `route_usage.py` bilan tahlil qilinadi. Bitta PC’da N−1 mijoz tekshiriladi. Shundan keyin `apply-gated.sh prep/h04-nest-removal G05 H01` bajariladi.

### Task 22: Yakuniy 18 mezon (H05)

**Files:** Create `docs/poc/migration-parity.md`. Unda bitta jadval `| Vazifa | Holat |` bo‘ladi. Qatorlar D rejasidagi ikki inventar va A02 jadvalidan olinadi, katak grammatikasi bir xil. Unix’da yo‘qolgan vazifalar (D qarori 5) jadvaldan tashqarida, ro‘yxat sifatida yoziladi. Modify `scripts/poc/criteria.mjs` (`checkMatrix(parity)` ham chaqiriladi) va `criteria.test.ts`.

- [ ] **Step 1–4:** sinov qo‘shiladi: parity qatori `passed` bo‘lib dalilsiz kelsa, xato. Lokal yurishda `criteria.mjs` 18 ochiq mezon va parity holatini chiqaradi.
- [ ] **Step 5: Commit** — `docs(poc): track feature parity next to the 18 criteria`

**Fizik (S9):** har mezon o‘z dalili bilan qatorga kiritiladi. M17 uchun yakuniy reliz commitida `evidence.py from-vitest` (`release`) ishlatiladi. Natijada `node scripts/poc/criteria.mjs` 18 yopiq va 0 xato chiqarishi kerak. Bayonnomani egasi imzolaydi.

### Task 23: Xizmatni topshirish (H06)

**Files:** Create `docs/handover/{README.md,paketlar.md,tiklash.md,tarmoq.md,qabul-bayonnomasi.md}` va `scripts/poc/test/handover.test.ts` (nisbiy havolalar mavjudligini tekshiradi).

- `paketlar.md`: yakuniy N va N−1 `release-manifest.json` xeshlari, imzolovchi, oflayn saqlash joyi.
- `tiklash.md`: hub zaxirasini tiklash (`data-check.sh`), hub N−1, PC qaytishining uch yo‘li, CA, imzo va yangilash kalitlarini saqlash, qayta ro‘yxatdan o‘tkazish.
- `tarmoq.md`: A01 xona varag‘idagi segmentlar; 443, 8444 va LiveKit UDP portlari; NTP manbai.
- `qabul-bayonnomasi.md`: 18 mezon va darvozalar indeksidan jadval, Unix vazifalari yo‘qolishi bayoni (D qarori 5), imzo maydonlari.

- [ ] **Step 1–4:** havola sinovi yoziladi, avval yiqiladi, keyin hujjatlar yoziladi va sinov o‘tadi.
- [ ] **Step 5: Commit** — `docs(handover): give IT the packages, recovery guide, network map and acceptance record`

**Fizik (S9):** IT mas’uliga paketlar oflayn tashuvchida beriladi. U staging’da `tiklash.md` bo‘yicha tiklash va qaytishni o‘zi bajaradi, so‘ng bayonnomani imzolaydi.

---

## Ochiq savollar (egasiga)

1. **Tarqatish va ADR 0032.** `main` ga merge butun tashkilotga kompyuter relizini yuboradi, bu esa G01 dagi 30 PC bilan zid. Hub kompyuteri token’dagi sertifikat bilan nazoratsiz imzolay olmaydi. **Tavsiya:** merge’dan oldin `prep/f07-rollout` qo‘llanadi. Auto-update faqat hubni yangilaydi. PC relizlari `release-dotnet.mjs` orqali qo‘lda imzolanadi va to‘lqin bo‘yicha paneldan tarqatiladi.
2. **Sertifikat turi va ishonch.** **Tavsiya:** hardware token’dagi ommaviy OV code-signing sertifikati, PKCS#11 va reliz Mac’idagi `osslsigncode`, RFC 3161 vaqt tamg‘asi bilan. Maktab ichki CA’si tanlansa, CA va CRL GPO orqali tarqatiladi va oflayn PC’larda CRL yangi turishi ta’minlanadi.
3. **Hubni kampusga chiqarish yo‘li.** **Tavsiya:** bitta hub. F07 da Nest’dan Go’ga o‘tiladi, Nest obrazi bir qadamli qaytish uchun saqlanadi. v1 mos bo‘lgani uchun Electron va .NET aralash park ishlaydi.
4. **H04 doirasi.** **Tavsiya:** tor talqin. Nest runtime yo‘li (`nestproxy`, compose’dagi Nest xizmati) va ishlatilmagan B01 WSS prototipi olib tashlanadi. `apps/api` sxema, drizzle va parity sinovlari uchun alohida qarorgacha qoladi.
5. **H01 usuli.** **Tavsiya:** .NET xizmati `legacy:none|found` qiymatini mavjud `features` maydonida yuboradi, shartnoma o‘zgarmaydi. IT har xonadagi bitta PC’da `legacy-scan.ps1` ni ishga tushiradi. Ishonch bo‘lmasa, skript GPO orqali barcha PC’larda bajariladi.
6. **K03, 250 ms.** B01 da Mac’da 2,8–3,3 s chiqqan. **Tavsiya:** C08 dan keyin maqsadli serverda alohida yuk manbai bilan qayta o‘lchash. Natija oshib ketsa, G dan oldin barcha turlarni WSS ga o‘tkazish va nishonlarni partiya bilan yozish.
7. **Haqiqiy zaxira (E03, F07).** Unda shaxsiy ma’lumotlar bor. **Tavsiya:** zaxira faqat hub kompyuterida yoki izolyatsiyalangan staging’da tiklanadi. Dev Mac’ga va repoga ko‘chirilmaydi. Dalilda faqat sonlar va xeshlar qoladi.

## Ochiq savollar bo‘yicha qarorlar (2026-12-21)

Egasi «barcha bo‘limlarni yakunlash, fizik sinovlarni oxirida birga o‘tkazish» qarorini bergan. Shu sababli ish to‘xtamasligi uchun savollar tavsiya etilgan javob bo‘yicha hal qilindi. Pul, xarid yoki jonli tizim bilan bog‘liq qarorlar oxirgi birgalikdagi sessiyada egasi bilan tasdiqlanadi.

1. **`main` va avtomatik tarqatish:** `prep/f07-rollout` o‘zgarishi tayyorlanadi. Avtomatik yangilash hubni yangilashda davom etadi, lekin kompyuter relizini faqat aniq yoqilganda yig‘adi va tarqatadi. Relizlar qo‘lda imzolanadi va paneldan xonama-xona tarqatiladi. Bu o‘zgarishni `main` ga qo‘shishni egasi hal qiladi.
2. **Sertifikat:** apparat tokenidagi ochiq OV code-signing sertifikati va RFC 3161 vaqt tamg‘asi tavsiya etiladi. Maktabning o‘z CA si bo‘lsa, u GPO orqali CRL bilan birga tarqatiladi. Xaridni egasi tasdiqlaydi.
3. **Kampus hubi:** F07 da bitta hub Nest’dan Go’ga o‘tkaziladi. Bir qadamda qaytish uchun Nest image saqlanadi. Eski Electron va yangi .NET kompyuterlar birga ishlay oladi.
4. **H04 hajmi:** faqat Nest ishlash yo‘li (proksi, Nest compose xizmati, B01 WS prototipi) olib tashlanadi. `apps/api` sxema, migratsiyalar va parity sinovlari uchun qoladi.
5. **H01 aniqlash:** .NET xizmati mavjud `features` maydonida `legacy:none|found` deb xabar beradi. IT har xonadagi bitta talaba kompyuterida va 100 ta o‘qituvchi kompyuterining hammasida skan skriptini ishga tushiradi.
6. **100 xona xabari (250 ms):** C08 dan keyin 16 yadro/32 GB serverda, alohida yuk mashinasi bilan qayta o‘lchanadi. Mezon bajarilmasa, G bosqichidan oldin barcha buyruq turlari WSS ga o‘tkaziladi va nishon yozuvlari to‘plab qo‘shiladi.
7. **Haqiqiy zaxira:** faqat hub mashinasida yoki ajratilgan staging muhitida tiklanadi. Faqat sonlar va xeshlar yoziladi, zaxira bu Mac’ga yoki repoga ko‘chirilmaydi.
