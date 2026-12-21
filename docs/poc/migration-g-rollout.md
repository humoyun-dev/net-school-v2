# G01–G05 · Kampusga bosqichma-bosqich tarqatish runbook'i

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 16. Mezonlar va darvozalar: [`migration-criteria.md`](migration-criteria.md), [`migration-gates.md`](migration-gates.md). Kun shabloni: [`templates/g-wave-day.md`](templates/g-wave-day.md). Boshqa runbook'lar: [`migration-e-release.md`](migration-e-release.md) (E05 qaytish), [`migration-f-load.md`](migration-f-load.md) (yig'uvchi buyruqlari), [`migration-display-latency.md`](migration-display-latency.md) (K04).

Tarqatish 1 → 10 → 30 → 60 → 100 xona bo'yicha, har kengayishdan keyin kamida bir ish kuni kuzatiladi. Qo'shma sessiyalar: S4–S8 (har to'lqin), S9 (H01).

**Bu hujjat hech bir darvozani yopmaydi.** U faqat qadamlarni, shablonlarni va yig'uvchilarni beradi. `G01`–`G05` va `H01` qatorlari faqat haqiqiy kampus dalili bilan `passed` bo'ladi: `results/<fayl>.json#<qator ID>`, `environment: campus`, qurilma ID lari, reliz, sana va imzolagan rol. Mac yoki Wine'dagi mashq (`environment: lab`) hech qachon `passed` bermaydi va `docs/poc/results/` ga yozilmaydi.

## 1. Oldindan shartlar

Hammasi bajarilmaguncha G01 boshlanmaydi. Har biri uchun javobgar odam va dalil ko'rsatiladi.

- [ ] `node scripts/poc/criteria.mjs gate F07` kod 0 qaytaradi (egasi tekshiradi). Har keyingi to'lqin oldidan: `node scripts/poc/criteria.mjs gate G0(n−1)` kod 0 (G02 uchun `gate G01` va hokazo). Kod 0 bo'lmasa to'lqin boshlanmaydi.
- [ ] Hub Go'da ishlaydi, yo'li F07 qarorida (`F07.reja`) yozilgan. Hub ishlayotgan reliz raqami bayonnomaga yoziladi.
- [ ] `prep/f07-rollout` F07 qaroriga muvofiq qo'llangan (egasi). Sabab: `main` ga merge qilinsa avtomatik yangilash hub bilan birga PC relizlarini ham yig'ib tarqatadi (ADR 0032). Qo'llanmaguncha tarqatish davomida `main` ga hech narsa merge qilinmaydi. Qo'llangandan keyin `NETSCHOOL_AUTO_UPDATE_PC` o'chiq turadi va PC relizi faqat shu runbook bo'yicha panel orqali tarqatiladi.
- [ ] Ikkita imzolangan .NET relizi panelda: «Dasturlar» → «Katalog» da N−1 va N (student). Imzo tashkilot sertifikati bilan, vaqt tamg'asi bilan (`--release`, egasi token bilan). Lab imzosi yoki TSA'siz reliz katalogga qo'yilmaydi.
- [ ] Qaytaruvchi reliz tayyor (har to'lqin oldidan yangidan): [E05](migration-e-release.md) 3-yo'li. Joriy eng yuqori versiyadan katta versiya bilan, N−1 manbasidan yig'iladi va imzolanadi:
  `node scripts/release-dotnet.mjs prepare --role student --version <X.Y.Z> --source-rev <N−1 rev>`, so'ng `sign`, `stage`, `verify`, `bundle`. Imzolash egasi ishtirokida, PIN faqat token oynasida. Tayyor `.nsu` «Katalogga yuklash» bilan panelga qo'yiladi, hali tarqatilmaydi.
- [ ] O'rnatish darsdan tashqari vaqtga belgilangan (kechqurun yoki dars bo'lmagan kun).
- [ ] IT bilan aloqa belgilangan: ism va telefon bayonnomada. To'lqin kuni IT xonalar kalitlari va kommutatorga kirish bilan yetib kelishi mumkin.
- [ ] Xonalar ro'yxati (`rooms-file`, har qatorda bitta xona, `reconnect_watch.py --rooms` bilan bir xil format) tuzilgan. U kumulyativ: shu to'lqingacha o'tgan hamma xona, ya'ni G02 da 10 xona, G03 da 30 xona. Eski xonalar ham har kuni qayta tekshiriladi.
- [ ] Yig'uvchilar o'z `--help` chiqishi bilan shu runbook buyruqlariga solishtirilgan (bir marta, G01 oldidan). Farq topilsa runbook tuzatiladi, yig'uvchi emas.
- [ ] Mashq: `wave-day.sh` Task 9 mashq bazasida `lab` bilan bir marta yurgizilgan. Mashq natijasi lab katalogida (`~/.netschool/migration-lab/evidence/`), `results/` ga tushmaydi.
- [ ] Soat: fanout mashinasi, hub, shlyuzlar va baza hostlarida `chrony` ishlaydi. Eng katta farq to'lqin kunida o'lchanadi va dalilga yoziladi (K02, K03, K05, K06 uchun ≤ 1 ms, aks holda mezon yopilmaydi).

## 2. Kim nima qiladi

| Qadam | Kim | Qanday |
| --- | --- | --- |
| Imzolangan reliz, qaytaruvchi reliz | Egasi | `release-dotnet.mjs --release`, token |
| Tarqatish, to'xtatish, qaytarish | Operator | Panel → «Dasturlar» |
| Kabel uzish, kommutator, xonaga kirish | IT | Joyida |
| Qurilmalarda `legacy-scan.ps1`, NetProbe, `show-markers.ps1` | IT | Qo'lda yoki GPO. NetSchool API ularni ishga tushirmaydi |
| `reconnect_watch.py`, `campus_report.py`, `sample_host.py`, `wave-day.sh` | Operator | Hub yonidagi mashinada |
| Dalil JSON'ni tekshirish, bayonnomani imzolash | QA va egasi | `node scripts/poc/criteria.mjs`, qo'lda imzo |
| Indeks katagini yangilash | Egasi | Faqat checker qabul qilganda |

## 3. To'lqinlar

Xona va PC soni kumulyativ. «Kun oxirida» ustunidagi ish to'lqin kunida yuriladi.

| To'lqin | Xona / PC | Tanlash | Kun davomida | Kun oxirida | Mezonlar |
| --- | --- | --- | --- | --- | --- |
| G01 | 1 / 30 | F01 xonasi | qabul, bir marta kabel uzilishi, yordam | `wave-day.sh G01` | K05, K10–K12 (`partial` miqyos) |
| G02 | 10 / 300 | A01 varag'idagi kamida 3 xil kommutator segmenti | namoyish, yangilash (N+patch), darslar almashishi | + bitta xonada K04 | K04, K10–K12 |
| G03 | 30 / 900 | + barcha binolar | xona hisobotlari, xato manzil va takror | har xona CSV | K10–K12 |
| G04 | 60 / 1 800 | + eng band segmentlar | tarmoq (NetProbe), baza (`pg`), RAM | + `sample_host`, NetProbe | K01, K07–K09 |
| G05 | 100 / 3 000 | hammasi | barcha kampus ssenariylari | to'liq yig'uvchilar | K01–K12 |

«Mezonlar» ustuni to'lqinda nima o'lchanishini bildiradi, mezon yopilganini emas. G01–G04 da K qadamlari kichik miqyosda o'lchanadi: ular to'lqin bayonnomasi va `G0n` qadami `details` ida turadi. K10, K11, K12 va boshqa mezonlar indeksda `not_tested` qoladi (yoki egasi `partial (results/…json#K10)` yozadi). Ularni `passed` qilish uchun G05 dagi to'liq 100 xona dalili kerak (§8). 30 PC'lik K10 = 0 ni 3 000 PC uchun mezon deb yozish xato.

Xonalarni tanlash:

- G01: F01 da sinalgan xona.
- G02: [`migration-inventory.md`](migration-inventory.md) dagi A01 xona varag'idan kamida 3 xil kommutator segmentidagi xonalar. Tanlov va segmentlar bayonnomada.
- G03: barcha binolardan kamida bittadan xona qo'shiladi.
- G04: eng band segmentlar (bir vaqtda ko'p dars o'tadigan kommutatorlar).
- G05: qolgan hamma xona.

## 4. Bitta to'lqin tartibi

### 4.1. Kengayishdan oldingi kun (darsdan tashqari vaqt)

1. Qaytaruvchi reliz tayyorligini tekshiring (§1) va panelda ko'ring.
2. Panel → «Dasturlar» → «Tarqatish». «Dastur» maydonida N relizini tanlang, tur «O'rnatish yoki yangilash» (N−1 dan yangilash uchun «NetSchool'ni yangilash»).
3. Qurilmalarni faqat shu to'lqinning **yangi** xonalari bo'yicha tanlang. Bir vaqtda faqat bitta xona.
4. Tasdiq oynasidagi «Mos qurilmalar» soni xonadagi PC soniga **teng** bo'lishi shart. Teng bo'lmasa to'xtang: «Helper o'rnatilmagan», «Operatsion tizimi mos emas», «Protsessori mos emas» va «Hozir oflayn» qatorlarini ko'ring, sababini tuzating va qaytadan oching. Teng bo'lmagan holda tarqatmang.
5. «Bir partiyada nechta kompyuter» ni kichik qoldiring (xonadagi PC sonining yarmidan oshmasin). Partiya yiqilsa tarqatish o'zi «To'xtatilgan» bo'ladi.
6. Tarqatishni boshlang va «Tarqatishlar» ro'yxatida kuzating. Hamma qurilma «Bajarildi» bo'lishi kerak. «Yiqildi» va «Muddati o'tdi» qatorlarida xato kodi yoziladi (§6 qoidasi).
7. Go helper'dan .NET xizmatiga o'tish D18 bo'yicha avtomatik bo'ladi. PC'larning har biri 3 daqiqada hubga yetishi kerak, aks holda N−1 o'zi qaytadi (`rolled_back`).
8. Keyingi xonaga o'ting. Hammasi tugagach `legacy-report.sql` bilan (H01 bo'limidagi buyruq) yangi xonalarda `legacy:found` yo'qligini ko'ring.

### 4.2. To'lqin kuni ertalab (dars boshlanishidan oldin)

1. Heartbeat jurnalini yoqing. Bu kun boshida bir marta, dars boshlanishidan oldin:
   `python3 scripts/migration/reconnect_watch.py record --all --interval 5 --out <katalog>/G0n-heartbeat-<sana>.csv`
   Jurnal kun oxirigacha uzluksiz ishlaydi. Uzilsa (qayta ishga tushsa), sabab bayonnomaga yoziladi: uzilish oynani qoplamasa hisobot kod 2 bilan to'xtaydi va to'lqin kuni qayta o'tkaziladi.
2. G04 va G05 da yana ikkita yozuvchi: hub mashinasida `sample_host.py record --source proc --interval 1 --out <katalog>/G0n-host.csv` va baza uchun `sample_host.py record --source pg --interval 1 --out <katalog>/G0n-pg.csv`. Har LiveKit tuguni va yuk mashinasi alohida yoziladi (markaziy serverga qo'shilmaydi).
3. CSV va jurnallar repodan tashqarida turadi (qurilma ID si bor, kadr yo'q).
4. [`templates/g-wave-day.md`](templates/g-wave-day.md) nusxasini oching va «Oldindan tekshiruv» ni to'ldiring.

### 4.3. Kun davomida

Har to'lqinda: dars vaqtida har xonaga kamida 20 ta xabar `fanout` bilan yuboriladi (buyruq va oqim [`migration-f-load.md`](migration-f-load.md) dagi F01 bo'limida). Yuboruvchi o'qituvchilar segmentidagi chrony bilan sinxronlangan mashinada ishlaydi. Xabar vaqti drayver so'rovni yuborgan paytdan (`sent_at_ms`) qurilma tasdig'igacha o'lchanadi, `commands.issued_at` dan emas. Haqiqiy o'qituvchilar yuborgan xabarlar ham hisobotga kiradi.

| To'lqin | Nima qilinadi | Yig'uvchi |
| --- | --- | --- |
| G01 | Qabul: dars boshidan oxirigacha kuzatish. Bir marta kabel uzilishi: IT bitta xonada kommutator portini uzadi va qayta ulaydi. Yordam so'rovi: o'qituvchi «Yordam» yuboradi, javob keladi. | `reconnect_watch.py watch --rooms <fayl> --mark enter --ca <hub-ca.pem> --timeout 60 --scope room --out <fayl>`. Operator Enter'ni kabelni ulashdan **oldin** bosadi. Xonada faol dars bo'lishi shart |
| G02 | Namoyish: bir nechta xonada o'qituvchi ekranini ko'rsatadi. Yangilash: N+patch panel orqali bitta xonada tarqatiladi. Darslar almashishi: ketma-ket ikki dars. | Yangilash: §4.1 dagidek, tur «NetSchool'ni yangilash». K04 kun oxirida |
| G03 | Xona hisobotlari. Xato manzil (K12: boshqa xonaga yetgan xabar) va takror (K11: bir xabar ikki marta bajarilgan) hisobotda sanaladi. | `campus_report.py` xona hisoboti |
| G04 | Tarmoq: video faol paytida NetProbe. Baza va RAM: yozuvchilar ishlab turadi. | NetProbe (F04 bo'limi buyrug'i bilan har haqiqiy PC va o'qituvchi PC'sida 10 daqiqa) |
| G05 | Barcha kampus ssenariylari: yuqoridagilar hammasi, shuningdek K05 (xona kabeli) va K06 (hub qayta ishga tushishi). | `reconnect_watch.py watch … --scope campus` |

K06 uchun hub qayta ishga tushirilishi egasi ruxsati bilan, hamma xonada faol dars bo'lgan daqiqada bajariladi (`--mark healthz:<origin>`). Aks holda skript kod 2 bilan to'xtaydi.

### 4.4. Kun oxirida

1. Heartbeat jurnalini to'xtating. Jurnal kun oynasini to'liq qoplashi shart.
2. Hisobotni yurgizing:
   `scripts/migration/wave-day.sh G0n <sana> <rooms-file>`
   Skript ketma-ket `campus-report` (kunlik heartbeat jurnali va `fanout` CSV bilan), `reconnect_watch watch` natijasi (uzilish o'tkazilgan bo'lsa), `sample_host summarize` va `legacy-report.sql` ni yuritadi. Kirish yo'llari skript sarlavhasidagi izohda. Heartbeat jurnali bo'lmasa skript to'xtaydi.
3. Birinchi qatorda «TARQATISH TO'XTATILSIN» chiqsa, §6 ga o'ting. Boshqa hech narsa qilinmaydi.
4. Qo'shimcha o'lchovlar:
   - G02: bitta xonada K04: [`migration-display-latency.md`](migration-display-latency.md) tartibi (`show-markers.ps1`, `display-latency.py`).
   - G03: har xona uchun CSV: `campus_report.py … --scope room` har xonaga alohida.
   - G04 va G05: `sample_host.py summarize <csv>… --server <nom> --central` va NetProbe natijalari.
5. Natija JSON'lari `docs/poc/results/<sana>-<g0n>-*.json` ga tushadi, faqat haqiqiy `campus` yurishda. Mashq `lab` katalogida qoladi.
6. Kun jadvalini va bayonnomani to'ldiring (§5).

## 5. To'lqin dalili va indeks

`G0n` qadami «bajarilmagan shartlar soni»: `stat: "count"`, `unit: "ta"`, `value`, `limit: 0`. Qadam [`templates/migration-evidence.json`](templates/migration-evidence.json) nusxasidan qo'lda to'ldiriladi (`id: "G0n"`, `environment: "campus"`). Raqamlar `details` ga yoziladi: xonalar, PC soni, kuzatilgan kun, har xona p95 va p99, oxirgi javob, javobsiz qurilmalar, `offlineAtIssue`. Shartlar (har bajarilmagani `value` ni 1 ga oshiradi):

1. Tarqatish oldidan «Mos qurilmalar» soni har xonada PC soniga teng bo'lgan.
2. Hamma qurilma .NET relizida, `legacy:found` yo'q (§7).
3. Kamida bir to'liq ish kuni dars bilan kuzatilgan.
4. `campus_report.py` va `wave-day.sh` kod 0 bilan tugagan (kod 2 va 3 emas). Kod 2 yoki 3 bo'lsa `G0n` `passed` bo'lmaydi.
5. K10, K11, K12 (to'lqin miqyosida) 0, va `observed == expected` (kvitansiyasi yo'q nishon yo'qotish hisoblanadi, `offlineAtIssue` maxrajga kirmaydi).
6. Jadvaldagi to'lqinga xos o'lchovlar o'tkazilgan va chegaradan oshmagan: G01 K05 (≤ 2 s), G02 K04 (≤ 150 ms), G04 K01, K07–K09.
7. Ochiq voqea bayonnomasi yo'q.

`value` 0 faqat hamma shart bajarilganda. Dalil yoziladi, `node scripts/poc/criteria.mjs` xatosiz o'tadi (ya'ni `protocol` fayli to'ldirilgan, reliz mos, qurilma ID lari bor) va faqat shundan keyin egasi [`migration-gates.md`](migration-gates.md) dagi `G0n` katagini `passed (results/<fayl>.json#G0n)` qiladi. Bayonnoma `docs/poc/results/<sana>-<g0n>-manual.md` ga qo'yiladi. U `templates/g-wave-day.md` dan olinadi, «- Reliz:» qatori dalildagi versiyalar bilan, «Imzo yoki tasdiq (rol):» qatori to'ldirilgan bo'lishi shart. Bo'sh shablon nusxasini checker rad etadi.

Keyingi to'lqin: `node scripts/poc/criteria.mjs gate G0n` kod 0 va kuzatuv kuni o'tgan bo'lsa.

## 6. To'xtatish

Spec qoidasi: «Xato amal yoki ma'lumot yo'qolishi aniqlansa, tarqatish to'xtatiladi.»

Qachon: `wave-day.sh` yoki `campus_report.py` «TARQATISH TO'XTATILSIN» (kod 3) bersa, ya'ni K10, K11 yoki K12 > 0 yoki yo'qolgan fayl topilsa. Shuningdek kun davomida o'qituvchi yoki IT xato xonaga amal yetganini ko'rsa.

Qadamlar:

1. Keyingi to'lqin boshlanmaydi. `gate G0n` ochiq qoladi.
2. Panelda davom etayotgan tarqatishlarni to'xtating: «Dasturlar» → «Tarqatishlar» → «Davom etmoqda» (yoki «To'xtatilgan») tarqatishni oching → «Tarqatishni bekor qilish». Panelda alohida «pauza» tugmasi yo'q: bekor qilish qolgan kompyuterlarga o'rnatmaydi, boshlab bo'lganlar natijasini yuboradi.
3. Zararlangan xonalar [E05](migration-e-release.md) ning 3-yo'li bilan qaytariladi (§7). Qaytishdan keyin xabar tasdig'i tekshiriladi.
4. Voqea bayonnomasi yoziladi (`templates/g-wave-day.md` dagi «Voqea» bo'limi): nima bo'ldi, qaysi xona va qurilma ID si, qaysi mezon, sabab, qaror. O'quvchi ismi va kadr yozilmaydi.
5. Tuzatgandan keyin **o'sha to'lqin kuni qayta o'tkaziladi**. Eski kun dalili qayta ishlatilmaydi.

## 7. Qaytish

**Qaytish hech qachon Electron'ga bo'lmaydi.** Qaytish nishoni faqat oldingi .NET relizi (N−1). Electron Companion qayta o'rnatilmaydi, `NetSchool Companion` uninstall qaydi va `electron*.exe` paydo bo'lmasligi kerak.

- Park bo'yicha (E05 3-yo'l): qaytaruvchi reliz (§1) paneldan zararlangan xonalarga tarqatiladi: «Dasturlar» → «Tarqatish», tur «NetSchool'ni yangilash», dastur qaytaruvchi reliz, qurilmalar zararlangan xona.
- Bitta PC (E05 2-yo'l): B04 tartibi, N olib tashlanadi va imzolangan N−1 Setup o'rnatiladi.
- Avtomatik (E05 1-yo'l): N 3 daqiqada hubga yetmasa D18 N−1 ni o'zi qaytaradi (`rolled_back`).

Istisno (D18): PC birinchi o'tishda .NET egallashidan oldin yiqilsa, eski stek o'chirilmagan bo'ladi. Bu Electron'ni qayta o'rnatish hisoblanmaydi, lekin PC `legacy:found` bo'lib qoladi va **to'lqin o'sha xona uchun muvaffaqiyatsiz sanaladi**. Xona bayonnomada ko'rsatiladi, tuzatiladi va to'lqin kuni qayta o'tkaziladi.

Hub'ni N−1 ga qaytarish bazani tiklashni talab qiladi (migratsiyalar faqat oldinga). Bu F07 qarori bo'yicha egasi va hub mas'uli qiladigan ish, G runbook'ining odatiy qadami emas.

## 8. G05 va 12 mezon

G05 da K01–K12 har biri alohida dalil qatori sifatida yoziladi. Qoidalar `migration-criteria.md` dagidek:

- Muhit `campus`, `conditions.devices` yoki `conditions.hosts` to'ldirilgan, reliz haqiqiy, protokol imzolangan.
- K02, K03, K05, K06, K08, K09 uchun `conditions.server` 16 yadro va 32 GiB. K02, K03, K05, K06 uchun `clockSync.maxOffsetMs` ≤ 1 va hostlar ro'yxati (fanout mashinasi, shlyuzlar, API va baza).
- K10, K11, K12: `expected` (hisobot oynasidagi onlayn nishonlar soni, 0 dan katta) va `observed` teng. 100 xona bo'yicha, G01 qiymati qayta ishlatilmaydi.
- K08 va K09 faqat markaziy server (`--central`). LiveKit tugunlari alohida `details.servers[]` ga yoziladi.
- K01 va K07 NetProbe: video faol, eng yomon xona.

`gate G05` faqat `G05` qatori, oldingi darvozalar va K01–K12 hammasi `passed` bo'lganda 0 qaytaradi. Birortasi `not_tested` bo'lsa, `gate G05` ochiq qoladi va ro'yxatda shu ID lar chiqadi. H02/H04 o'chirishlari `G05` va `H01` yopilmaguncha qo'llanmaydi (`apply-gated.sh`).

## 9. H01 (G05 dan keyin, S9)

Maqsad: NetSchool bilan kelgan Electron jarayoni, yangilovchi yoki o'rnatma qolmaganini ko'rsatish. Natija `H01`, `M13`, `M14` qatorlariga kiradi. `gate H01` M13 va M14 ham `passed` bo'lganda yopiladi.

1. Hub bazasidan: `psql --csv -f scripts/migration/legacy-report.sql` (ulanish `sslmode=verify-full`, CA fayl bilan) 3 000 talaba qurilmasi bo'yicha. Har xona uchun `legacy:found`, `legacy:none` va hisobot yo'q yoki eskirgan qurilmalar soni chiqadi.
2. IT har xonadagi kamida bitta talaba PC'sida: `legacy-scan.ps1 -Role Student -Out <json>`. Barcha 100 o'qituvchi PC'sida: `legacy-scan.ps1 -Role Teacher -Out <json>`. O'qituvchi PC'larida SYSTEM xizmati yo'q, ular hubga o'zi hisobot bermaydi. Skript faqat o'qiydi, IT o'z vositasi (GPO yoki qo'lda) bilan ishga tushiradi.
3. `scripts/migration/package-scan.sh` hub `packages` volume'i va chiqarilgan relizlar ustida, `--evidence` bilan (M14).
4. M13: ishlayotgan Electron/WebView2 jarayonlari soni. Hisobot yo'q yoki eskirgan qurilma bor ekan M13 `passed` bo'lmaydi: bilinmagan qurilma «0» emas. Dalilda `expected` = qurilmalar soni, `observed` = hisobot yoki skan natijasi borlar soni (teng bo'lishi shart).
5. M14: qolgan paketlar soni. Muhit `release`.
6. Bayonnoma imzolanadi. Faqat checker xatosiz o'tgandan keyin `H01` katagi yangilanadi.

## 10. Yig'uvchilar va runbook buyruqlari

| Yig'uvchi | Reja vazifasi | Qaerda ishlatiladi |
| --- | --- | --- |
| `reconnect_watch.py record` | Task 9 | §4.2 (kunlik heartbeat jurnali) |
| `reconnect_watch.py watch` | Task 13 | §4.3 (K05 xona, K06 kampus) |
| `campus-report.sql`, `campus_report.py` | Task 9, 17 | `wave-day.sh` orqali (§4.4) |
| `wave-day.sh <G0n> <sana> <rooms-file>` | Task 17 | §4.4 |
| `sample_host.py record`, `summarize` | Task 10 | §4.2 va §4.4 (G04, G05) |
| NetProbe | Task 12 | §4.3 va §4.4 (K01, K07) |
| `show-markers.ps1`, `display-latency.py` | B02 | §4.4 (K04) |
| `legacy-report.sql`, `legacy-scan.ps1`, `package-scan.sh` | Task 18, 3 | §9 |
| `release-dotnet.mjs prepare` | Task 3 | §1 (qaytaruvchi reliz) |
| `evidence.py`, `criteria.mjs` | Task 1 | §5, §8 |

Yig'uvchilar boshqa vazifalarda yoziladi. Ular shu shoxga qo'shilganda `--help` chiqishi shu jadval va buyruqlar bilan solishtiriladi (§1).
