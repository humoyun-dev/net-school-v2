# G01–G05 · Kampusga bosqichma-bosqich tarqatish runbook'i

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 16. Mezonlar va darvozalar: [`migration-criteria.md`](migration-criteria.md), [`migration-gates.md`](migration-gates.md). Kun shabloni: [`templates/g-wave-day.md`](templates/g-wave-day.md). Boshqa runbook'lar: [`migration-e-release.md`](migration-e-release.md) (E05 qaytish), [`migration-f-load.md`](migration-f-load.md) (yig'uvchi buyruqlari), [`migration-display-latency.md`](migration-display-latency.md) (K04).

Tarqatish 1 → 10 → 30 → 60 → 100 xona bo'yicha, har kengayishdan keyin kamida bir ish kuni kuzatiladi. Qo'shma sessiyalar: S4–S8 (har to'lqin), S9 (H01).

**Bu hujjat hech bir darvozani yopmaydi.** U faqat qadamlarni, shablonlarni va yig'uvchilarni beradi. `G01`–`G05` va `H01` qatorlari faqat haqiqiy kampus dalili bilan `passed` bo'ladi: `results/<fayl>.json#<qator ID>`, `environment: campus`, qurilma ID lari, reliz, sana va imzolagan rol. Mac yoki Wine'dagi mashq (`environment: lab`) hech qachon `passed` bermaydi va `docs/poc/results/` ga yozilmaydi.

## 1. Oldindan shartlar

Quyidagilar hammasi bajarilmaguncha G01 boshlanmaydi. Bu ro'yxatdagi hech bir band keyingi darvozaga yoki G01 dan keyin bo'ladigan ishga tayanmaydi. Har biri uchun javobgar odam va dalil ko'rsatiladi.

- [ ] `node scripts/poc/criteria.mjs gate F07` kod 0 qaytaradi (egasi tekshiradi). Kod 0 bo'lmasa G01 boshlanmaydi.
- [ ] Hub Go'da ishlaydi, yo'li F07 qarorida (`F07.reja`) yozilgan. Hub ishlayotgan reliz raqami bayonnomaga yoziladi.
- [ ] **`main` muzlatilgan.** Birinchi G01 o'rnatishidan `gate G05` yopilguncha `main` ga hech narsa merge qilinmaydi (ADR 0032: `main` ga merge = deploy: hub va kompyuterlar avtomatik yangilanadi). Muzlatish faqat §6 dagi to'xtatish qarori bilan bekor bo'ladi: tarqatish to'xtatiladi, egasi tuzatishni darsdan tashqari vaqtda merge qiladi, to'lqin kuni qayta o'tkaziladi.
- [ ] `prep/f07-rollout` F07 qaroriga muvofiq qo'llangan. Uni qo'llash ham merge, ya'ni hub deploy: u G01 o'rnatishidan **oldin**, darsdan tashqari vaqtda, to'lqin kuni bo'lmagan kunda, egasi bilan bajariladi. Keyin hub `/api/v1/healthz` 200 (`status=ok`, `db=ok`) berishi tekshiriladi.
- [ ] **PC avto-tarqatish o'chiqligi tasdiqlangan. Har to'lqin oldidan, egasi.** Sabab: hozirgi avtomatik yangilash `apps/companion/`, `native/helper/` kabi yo'llar o'zgarsa `pnpm release` bilan `.nsu` yig'adi va butun tashkilotga tarqatadi (ADR 0032), ya'ni Electron Companion paketi .NET PC'larga yetsa, Electron qayta o'rnatilish xavfi bor. Tekshiruv:
  1. Hub kompyuteridagi avtomatik yangilash joyida (`launchd` shabloni `scripts/auto-update/uz.netschool.auto-update.plist`dagi `__REPO__`): `grep -n "pcReleaseEnabled" scripts/auto-update/lib.mjs scripts/auto-update/auto-update.mjs`. Natija bo'sh bo'lsa `prep/f07-rollout` qo'llanmagan, to'lqin boshlanmaydi.
  2. `launchctl print gui/$(id -u)/uz.netschool.auto-update`: `environment` blokida PC relizini yoqadigan o'zgaruvchi yo'qligi (yoki o'chiq qiymatda ekani) ko'riladi. Shablon plist'da faqat `PATH` va `COMPOSE_FILE` bor.
  3. Oxirgi tsikl log'ida PC relizi yig'ilgani yoki yuklangani haqida yozuv yo'q. Reliz qatorlari `auto-update.mjs` ning `log()` funksiyasi bilan holat katalogidagi **`~/.netschool/auto-update/auto-update.log`** ga yoziladi (katalog `NETSCHOOL_AUTO_UPDATE_DIR` bilan almashtirilgan bo'lsa o'sha). Ikkinchi darajali: `~/.netschool/auto-update/launchd.out.log` ga faqat `console.log` qarori chiqadi, reliz qatorlari u yerda bo'lmaydi.
  4. Qo'shimcha faqat o'qiydigan tekshiruv: `node scripts/auto-update/auto-update.mjs --dry-run`. U qarorni (`deploy`, `wait` yoki hech narsa) chiqaradi va deploy qilmaydi. Kutish sababi yangi bo'lsa log'ga bir qator yozishi mumkin.
  **Ochiq tekshiruv:** reja Task 15 `pcReleaseEnabled(env)` va `NETSCHOOL_AUTO_UPDATE_PC` (standart `false`) nomlarini beradi, lekin ular faqat lokal `prep/f07-rollout` shoxida bo'lishi kerak. Bu shoxda (`scripts/auto-update/`) ular yo'q. Nomlar va yoqadigan qiymat birinchi to'lqin oldidan prep shoxining `lib.mjs` matnidan o'qib tasdiqlanadi, bu hujjatga taxmin bilan yozilmaydi. Tasdiq bayonnomaga yoziladi: sana, kim, 1–4 natijalari.
- [ ] Ikkita imzolangan .NET relizi panelda: «Dasturlar» → «Katalog» da N−1 va N (student). Imzo tashkilot sertifikati bilan, vaqt tamg'asi bilan (`--release`, egasi token bilan). Lab imzosi yoki TSA'siz reliz katalogga qo'yilmaydi.
- [ ] Qaytaruvchi reliz tayyor (har to'lqin oldidan yangidan): [E05](migration-e-release.md) 3-yo'li. Joriy eng yuqori versiyadan katta versiya bilan, N−1 manbasidan yig'iladi va imzolanadi:
  `node scripts/release-dotnet.mjs prepare --role student --version <X.Y.Z> --source-rev <N−1 rev> --update-pubkey <hub .env dagi UPDATE_PUBLIC_KEY>`, so'ng `sign`, `stage`, yana `sign` (endi `Setup.exe` ham bor), `verify`, `bundle`. Imzolash egasi ishtirokida, PIN faqat token oynasida. Tayyor `.nsu` «Katalogga yuklash» bilan panelga qo'yiladi, hali tarqatilmaydi.
- [ ] Hub `.env` da `SOFTWARE_PUBLISHERS` ga imzo sertifikatining izi yozilgan ([compose README](../../infra/compose/README.md)): bo'sh bo'lsa hub MSI o'rnatishni rad etadi va Go helper'dan o'tish boshlanmaydi.
- [ ] Eski Companion'ning yuborilmagan yozuvlari kerak bo'lsa, mijoz yangilanishidan **oldin** `recordings-spool` papkalari nusxalangan: yangi mijoz ularni yubormaydi ([compose README](../../infra/compose/README.md), «Dars ekran yozuvi»).
- [ ] O'rnatish darsdan tashqari vaqtga belgilangan (kechqurun yoki dars bo'lmagan kun).
- [ ] IT bilan aloqa belgilangan: bayonnomada faqat **rol** (IT navbatchisi, hub mas'uli, ega) yoziladi. Ism va telefon repoga yozilmaydi, ular repodan tashqarida saqlanadi. To'lqin kuni IT xonalar kalitlari va kommutatorga kirish bilan yetib kelishi mumkin.
- [ ] O'qituvchilar to'lqin oldidan xabardor qilingan: shu kuni sinov xabarlari («Tarmoq sinovi»), qisqa uzilish (kabel sinovi) va tarmoq o'lchovlari bo'ladi. `fanout` xabarlari va «Tarmoq sinovi» o'quvchilar ekranida ko'rinadi, NetProbe esa tarmoqni yuklaydi (video faol paytida), shuning uchun ular dars bloklari orasida yoki o'qituvchi ruxsati bilan yuboriladi.
- [ ] Xonalar ro'yxati (`rooms-file`, har qatorda bitta xona, `reconnect_watch.py --rooms` bilan bir xil format) tuzilgan. U kumulyativ: shu to'lqingacha o'tgan hamma xona, ya'ni G02 da 10 xona, G03 da 30 xona. Eski xonalar ham har kuni qayta tekshiriladi.
- [ ] Yig'uvchilar o'z `--help` chiqishi bilan shu runbook buyruqlariga solishtirilgan (bir marta, G01 oldidan). Farq topilsa runbook tuzatiladi, yig'uvchi emas. **Talab `wave-day.sh` ga (Task 17, boshqa oqim):** muhit (`environment`) aniq kirish bo'lishi shart, standart qiymati yo'q. `lab` bo'lsa u faqat repodan tashqari lab katalogiga yozadi va `docs/poc/results/` ga hech qachon yozmaydi. Checker tomonidagi himoya (`results/` ichida `lab` belgisi) Task 22 ga qoldirilgan.
- [ ] Mashq: `wave-day.sh` Task 9 mashq bazasida `lab` bilan bir marta yurgizilgan. Mashq natijasi lab katalogida (`~/.netschool/migration-lab/evidence/`), `results/` ga tushmaydi. Mashq faqat `scripts/migration/nsmig-compose.sh` orqali (loyiha nomi `nsmig-`): jonli `netschool-*` konteynerlariga va to'g'ridan-to'g'ri compose chaqiruviga tegilmaydi (u jonli loyihaga tushadi). `sample_host.py --source pg` (`pg-sampler.sql`) faqat o'qiydi, yozmaydi: birinchi ishga tushirishdan oldin skript matnida tekshiriladi.
- [ ] Soat: fanout mashinasi, hub, shlyuzlar va baza hostlarida `chrony` ishlaydi. Eng katta farq to'lqin kunida o'lchanadi va dalilga yoziladi (K02, K03, K05, K06 uchun ≤ 1 ms, aks holda mezon yopilmaydi).

### G02 oldidan (G01 dan keyin)

G01 boshlanishi uchun shart emas. G02 oldidan quyidagilar bajarilgan bo'lishi kerak:

- [ ] `node scripts/poc/criteria.mjs gate G01` kod 0. Shunday har keyingi to'lqin oldidan: `gate G0(n−1)` kod 0 (G03 uchun `gate G02` va hokazo). Kod 0 bo'lmasa to'lqin boshlanmaydi.
- [ ] Qaytish mashqi G01 xonasida bajarilgan (§4.5).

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
| To'xtatishni talab qilish | Istalgan ishtirokchi (o'qituvchi, IT, operator, QA) | Operatorga aytadi, Operator panelda darhol bajaradi (§6) |
| Qaytarish, sabab, qayta o'tkazish qarori | Egasi | Voqea bayonnomasida yoziladi |
| Tuzatishdan keyin qayta o'tkazishga ruxsat | QA va egasi | Ikkalasi bayonnomada rol bilan imzolaydi |
| Hub tomonidagi nosozlik, hubni N−1 ga qaytarish | Hub mas'uli (DevOps) | Egasi ruxsatida, darsdan tashqari vaqtda. Hub ishlamasa darhol, dars tugashini kutmasdan (§6) |

## 3. To'lqinlar

Xona va PC soni kumulyativ. «Kun oxirida» ustunidagi ish to'lqin kunida yuriladi.

| To'lqin | Xona / PC | Tanlash | Kun davomida | Kun oxirida | Mezonlar |
| --- | --- | --- | --- | --- | --- |
| G01 | 1 / 30 | F01 xonasi | qabul, bir marta kabel uzilishi, yordam | `wave-day.sh G01` | K05, K10–K12 (`partial` miqyos) |
| G02 | 10 / 300 | A01 varag'idagi kamida 3 xil kommutator segmenti | namoyish, yangilash (N+patch), darslar almashishi | + bitta xonada K04 | K04, K10–K12 |
| G03 | 30 / 900 | + barcha binolar | xona hisobotlari, xato manzil va takror | har xona CSV | K10–K12 |
| G04 | 60 / 1 800 | + eng band segmentlar | tarmoq (NetProbe), baza (`pg`), RAM | + `sample_host`, NetProbe | K01, K07–K09 |
| G05 | 100 / 3 000 | hammasi | barcha kampus ssenariylari | to'liq yig'uvchilar | K01–K12 |

«Mezonlar» ustuni to'lqinda nima o'lchanishini bildiradi, mezon yopilganini emas. G01–G04 da K qadamlari kichik miqyosda o'lchanadi: ular to'lqin bayonnomasi va `G0n` qadami `details` ida turadi. K10, K11, K12 va boshqa mezonlar indeksda `not_tested` qoladi (yoki egasi `partial (results/…json#K10)` yozadi). Ularni `passed` qilish uchun G05 dagi to'liq 100 xona dalili kerak (§8). 30 PC'lik K10 = 0 ni 3 000 PC uchun mezon deb yozish xato. Wave-miqyosli qadam mezon qatori sifatida ko'rsatilmaydi: checker hozircha xona soni yoki miqyosni tekshirmaydi (Task 22 ga qoldirilgan), shuning uchun bu qoida qo'lda ushlanadi.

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
6. Tarqatishni boshlang va «Tarqatishlar» ro'yxatida kuzating. Hamma qurilma «Bajarildi» bo'lishi kerak. «Yiqildi» va «Muddati o'tdi» qurilmalarining ID si va xato kodi bayonnomaga yoziladi. Sababi tushuntirilmaguncha keyingi xonaga o'tilmaydi. Sabab noma'lum yoki bir nechta xonada takrorlansa, §6 bo'yicha to'xtatiladi.
7. Go helper'dan .NET xizmatiga o'tish D18 bo'yicha avtomatik bo'ladi. Qaytaruvchi relizni tayyorlash (§1) shu bosqichdan oldin tugagan bo'lishi shart. PC'larning har biri 3 daqiqada hubga yetishi kerak, aks holda N−1 o'zi qaytadi (`rolled_back`).
8. Keyingi xonaga o'ting. Hammasi tugagach `legacy-report.sql` (H01 bo'limidagi buyruq) bilan yangi xonalarning har birida `legacy_found = 0` va `unreported = 0` ekanini ko'ring. Belgi yubormagan qurilma toza deb sanalmaydi. Belgini .NET talaba xizmati yuboradi (`NetSchoolHelper` qaydi, HKLM autostart yoki `%ProgramFiles%\NetSchool` qolmagan bo'lsa `legacy:none`), Go helper bunday belgi yubormaydi.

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

**Oraliq hisobot.** Har dars blokidan keyin (juft dars tugagach, kamida kuniga 3 marta) operator oraliq natijani yuritadi, shunda xato manzil butun kunga cho'zilmaydi:
`psql --csv -f scripts/migration/campus-report.sql -v from=<kun boshi> -v to=<1 daqiqa oldin>` (jurnal hozirgacha yozib bo'lsin) (ulanish `sslmode=verify-full`, CA fayl bilan), so'ng `campus_report.py … --interim --wave G0n --rooms-file <fayl> --out <katalog>/G0n-oraliq-<soat>.json` (`--interim`: hali o'lchanmagan xonalar va hali yozilayotgan heartbeat jurnali ruxsat, K dalili yozilmaydi; jurnal yozuvchisi to'xtatilmaydi). Oraliq hisobot fayl solishtiruvini o'z ichiga olmaydi (u faqat kun oxirida, §4.4). Oraliq natija faqat tezkor tekshiruv: u dalilga kirmaydi va `results/` ga yozilmaydi. Kod 3 («TARQATISH TO'XTATILSIN») bo'lsa §6 ga o'tiladi, kunning qolgan qismi kutilmaydi. Kod 2 oraliq oynada bo'lishi mumkin (jurnal yetmaydi) va bu to'xtatish emas, lekin sababi yoziladi.

**K06 (hub qayta ishga tushishi, G05).** Egasi ruxsati bilan, hamma xonada faol dars bo'lgan daqiqada (`--mark healthz:<origin>`, aks holda skript kod 2 bilan to'xtaydi). Oldin: baza zaxirasi bor, faol darslar soni yozilgan, hub mas'uli joyida. Bekor qilish: hub 3 daqiqada `/api/v1/healthz` 200 (`status=ok`, `db=ok`) bermasa, K06 o'lchovi bekor qilinadi va dalilga yozilmaydi, tarqatish §6 bo'yicha to'xtatiladi, hub mas'uli hubni tiklaydi (ADR 0032 dagi tiklash tartibi). Dars paytida hub qayta ishga tushishi darsni uzadi: shu uchun bu qadam to'lqin kunining oxirgi dars bloklarida o'tkaziladi va o'qituvchilar oldindan ogohlantiriladi.

### 4.4. Kun oxirida

1. Heartbeat jurnalini to'xtating. Jurnal kun oynasini to'liq qoplashi shart.
2. **Fayl solishtiruvi (G01–G05 hammasida majburiy).** Avval `file-check.sql` / `data-check.sh` (E03) bilan hub fayllari (`lesson_files`, `lesson_recordings`, `software_packages`) diskdagi fayllar bilan solishtiriladi va topilgan **yo'qolgan fayllar soni** yoziladi. Shu son `--files-lost` ga, solishtiruv chiqishining o'zi esa saqlanib `--file-check-ref <fayl>` ga beriladi (`campus` da ikkalasi majburiy). **`--file-check-ref` operator keltirgan AUDIT IZI, tekshirilgan dalil emas:** skript uning mazmunini o'qimaydi va `--files-lost` to'g'riligini isbotlamaydi, «bajarildi» demaydi. U faqat bog'laydi: fayl mavjud va kamida 1 bayt, o'zgargan vaqti `--to` dan keyin (tekshiruv jurnal to'xtagach yuradi) va kelajakda emas; sha256 va yo'li dalilda `conditions.fileCheck` ga `source: operator` bilan yoziladi. TODO (Task 22 / E03): `file-check.sql` chiqish formati aniq bo'lgach mazmun tekshiruvi qo'shiladi; keyingi mezon tekshiruvchisi `source: operator` ni tekshirilmagan deb olishi va har to'lqin+kun uchun sha256 noyobligini talab qilishi kerak. Son berilmasa skript «FILE CHECK NOT RUN» bilan kod 2 beradi va hech narsa yozmaydi (tekshirilmagan fayl «yo'qolmagan» emas). `--skip-file-check` faqat `lab` mashqida mumkin: u chiqishda baland ovozda yoziladi va dalilda (`conditions.fileCheck`) qayd etiladi, `campus` da rad etiladi.
3. Hisobotni yurgizing:
   `scripts/migration/wave-day.sh G0n <sana> <rooms-file> --environment campus --dir <katalog> --from <kun boshi> --to <kun oxiri> --clock <chrony.json> --hub <v> --student <v> --teacher <v> --conditions <JSON> --files-lost <son> --file-check-ref <fayl>`
   - `--environment` majburiy, standarti yo'q; mashqda `lab` (natija faqat lab katalogiga). `--dir` ham, lab katalogi ham `docs/poc/results/` ichida bo'lmaydi.
   - `--from`/`--to` mintaqa bilan (masalan `2026-12-21T03:00:00Z`; mahalliy siljishli yozuv ham mumkin, mintaqasiz yozuv rad etiladi), ikkalasining sanasi `<sana>` bilan bir xil va oyna kamida 6 soat (qisqasini faqat `lab` da `--min-span-hours` bilan). Skript oyna uzunligini chiqaradi.
   - `--conditions` da `campus` uchun qurilma ID lari (`devices`) yoki hostname (`hosts`) shart. Mac, Wine, `nsmig` yoki lab belgilari rad etiladi. `PGSSLMODE=verify-full` va `PGSSLROOTCERT` oldindan o'rnatilgan bo'lishi shart (lab da ham).
   - **G05**: `--expect-rooms 100` majburiy va `rooms-file` da aniq 100 xona bo'lishi shart. Boshqa to'lqinlarda `--expect-rooms` berilsa, ro'yxat bilan tekshiriladi.
   - G04/G05 da `--server` ning nomi `sample_host.py record` yozgan `#start` dagi host nomi bo'lishi shart; `--conditions` da `server` kaliti bo'lmasin (u o'lchovdan olinadi). To'liq campus G05 (100 xona) dan boshqa yurishda skript `--stage <G0n>` beradi: K08/K09 `partial` qoladi.
   - **Majburiy qadamlar (`campus`):** G01 da `--watch <K05 natijasi>`, G05 da K05 va K06 (`--watch` takrorlanadi), G04 va G05 da `--server <nom>` (K08, K09). Yo'q bo'lsa kod 2. `lab` da o'tkazib yuborilgan qadamlar chiqishda ro'yxat bo'lib chiqadi va xabarda «TO'LIQ EMAS» deyiladi («to'xtatish qoidasi tekshirildi» yozilmaydi).
   - Hamma kirish `--help` da.
   - **Eski stek qoidasi:** `legacy-report.sql` natijasida `rooms-file` dagi biror xona yo'q bo'lsa yoki uning `legacy_found` yoxud `unreported` soni 0 bo'lmasa, skript kod 2 beradi (to'xtatish emas, hech narsa yozilmaydi). Belgi 90 soniya yashaydi, shuning uchun skript yurayotganda to'lqin xonalarining PC'lari **yoniq** bo'lishi shart: o'chirilgan PC `unreported` sanaladi.
   Skript ketma-ket `campus-report.sql` (kunlik heartbeat jurnali va `fanout` CSV bilan), `campus_report.py`, `sample_host summarize` (G04/G05) va `legacy-report.sql` ni yuritadi; `--watch` natijalari tekshiriladi va nusxalanadi: ularning `date` va `conditions.wave` i `<sana>` va `G0n` bilan bir xil bo'lishi shart (`reconnect_watch.py watch … --date <sana> --conditions '{"wave":"G0n",…}'`). Skript kill -9 dan qolgan `.stage-<pid>-*` fayllarni keyingi yurish boshida o'chiradi (pid tirik bo'lsa, boshqa hisobniki bo'lsa ham, tegilmaydi). Dalil, hisobot va xom CSV (`--dir`) fayllari `umask 077` tufayli 0600: ularni faqat skriptni yurgizgan operator hisobi o'qiydi; QA va qaror egasi ularni operatordan nazorat ostida oladi (kerak bo'lsa operator `chmod g+r` qiladi). To'xtatilgan to'lqin va sana uchun skriptni noto'g'ri argumentlar bilan qayta yurgizish ham «TARQATISH TO'XTATILSIN» (kod 3) beradi; kod 2 faqat to'lqin, sana yoki muhit yaroqsiz bo'lsa. Hisobotda har xonada onlayn nishon soni 0 dan katta bo'lishi shart: 0 yoki yo'q xona o'lchanmagan hisoblanadi (kod 2), «0 yo'qotish» emas. Natijalar avval vaqtinchalik nomga yoziladi: kod 2 da katalogda hech narsa qolmaydi. Heartbeat jurnali bo'lmasa skript to'xtaydi.
4. Birinchi qatorda «TARQATISH TO'XTATILSIN» chiqsa (kod 3), §6 ga o'ting. Boshqa hech narsa qilinmaydi. Skript vakolatli to'xtatish yozuvini repodan tashqarida yozadi: `${NETSCHOOL_STOP_DIR:-~/.netschool/rollout-stop}/<G0n>-<sana>-stop.json` (hamma checkout va worktree uchun bitta; mashqda `lab-` old qo'shimchasi bilan, shuning uchun mashq campus kunini to'smaydi) va dalil yoniga nusxasini `<sana>-<g0n>-stop.json` yozadi. Ikkalasidan biri bor ekan shu to'lqin va sana uchun skript qayta yurmaydi (kod 3). Yozuvni yozib bo'lmasa «STOP RECORD NOT WRITTEN» chiqadi (kod baribir 3, to'xtatish kuchda). Yozuvlarni faqat qaror egasi §6 bo'yicha qo'lda o'chiradi. **Katalog umumiy bo'lishi shart:** hamma checkout va hamma operator bitta hisob yoki umumiy mount orqali bir xil katalogni ko'rishi kerak. `campus` da skript o'lchovdan oldin katalogni yaratadi (0700) va yozishni sinaydi (bo'lmasa kod 2), yo'lini har yurishda chiqaradi va dalilga `conditions.stopRecord` qilib yozadi; `NETSCHOOL_STOP_DIR` ni `/tmp`, repo yoki mktemp ko'rinishidagi katalogga qo'yish rad etiladi. `HOME` va `NETSCHOOL_STOP_DIR` ikkalasi yo'q bo'lsa kod 2.
5. Qo'shimcha o'lchovlar:
   - G02: bitta xonada K04: [`migration-display-latency.md`](migration-display-latency.md) tartibi (`show-markers.ps1`, `display-latency.py`).
   - G03: har xona p95, p99 va oxirgi javob `<sana>-<g0n>-campus-rooms.csv` da (skript yozadi).
   - G04 va G05: NetProbe natijalari (K01, K07). `sample_host.py summarize` ni qo'lda yurgizmang: `wave-day.sh --server <nom>` o'zi yuritadi.
6. Natija JSON'lari `docs/poc/results/<sana>-<g0n>-*.json` ga tushadi, faqat haqiqiy `campus` yurishda. Mashq `lab` katalogida qoladi.
7. Kun jadvalini va bayonnomani to'ldiring (§5).

### 4.5. G01 dan keyin: qaytish mashqi (G02 oldidan)

G01 kuzatuv kunidan keyin, darsdan tashqari vaqtda, G01 xonasida qaytish bir marta haqiqatan sinaladi (E05 3-yo'li): qaytaruvchi reliz (N−1 manbasi, versiya N dan katta) shu xonaga tarqatiladi. Tekshiriladi: hamma PC N−1 ga qaytdi, qurilma ID si o'zgarmagan, qaytishdan keyingi birinchi xabar tasdiqlandi, `legacy-scan.ps1 -Role Student` da Electron yo'q. Mashq natijasi bayonnomaga yoziladi. Keyin xona yangi versiya bilan (N manbasidan, qaytaruvchi relizdan katta versiya) qayta yangilanadi va G02 shu versiya bilan boshlanadi. Shuning uchun G02 dalilidagi reliz G01 dalilidagi relizdan farq qilishi mumkin: har to'lqin dalili o'z relizini yozadi. Mashq o'tmasa G02 boshlanmaydi.

## 5. To'lqin dalili va indeks

`G0n` qadami «bajarilmagan shartlar soni»: `stat: "count"`, `unit: "ta"`, `value`, `limit: 0`. Qadam [`templates/migration-evidence.json`](templates/migration-evidence.json) nusxasidan qo'lda to'ldiriladi (`id: "G0n"`, `environment: "campus"`). Raqamlar `details` ga yoziladi: xonalar, PC soni, kuzatilgan kun, har xona p95 va p99, oxirgi javob, javobsiz qurilmalar, `offlineAtIssue`. Shartlar (har bajarilmagani `value` ni 1 ga oshiradi):

1. Tarqatish oldidan «Mos qurilmalar» soni har xonada PC soniga teng bo'lgan.
2. Hamma qurilma .NET relizida va `legacy-report.sql` da to'lqin xonalarining har birida `legacy_found = 0` va `unreported = 0` (§7).
3. Kamida bir to'liq ish kuni dars bilan kuzatilgan.
4. `campus_report.py` va `wave-day.sh` kod 0 bilan tugagan (kod 2 va 3 emas). Kod 2 yoki 3 bo'lsa `G0n` `passed` bo'lmaydi.
5. K10, K11, K12 (to'lqin miqyosida) 0, va `observed == expected` (kvitansiyasi yo'q nishon yo'qotish hisoblanadi, `offlineAtIssue` maxrajga kirmaydi).
6. Jadvaldagi to'lqinga xos o'lchovlar o'tkazilgan va chegaradan oshmagan: G01 K05 (≤ 2 s), G02 K04 (≤ 150 ms), G04 K01, K07–K09.
7. Ochiq voqea bayonnomasi yo'q.

`value` 0 faqat hamma shart bajarilganda. Dalil yoziladi, `node scripts/poc/criteria.mjs` xatosiz o'tadi (ya'ni `protocol` fayli to'ldirilgan, reliz mos, qurilma ID lari bor) va faqat shundan keyin egasi [`migration-gates.md`](migration-gates.md) dagi `G0n` katagini `passed (results/<fayl>.json#G0n)` qiladi. Bayonnoma `docs/poc/results/<sana>-<g0n>-manual.md` ga qo'yiladi. U `templates/g-wave-day.md` dan olinadi, «- Reliz:» qatori dalildagi versiyalar bilan, «Imzo yoki tasdiq (rol):» qatori to'ldirilgan bo'lishi shart. Bo'sh shablon nusxasini checker rad etadi.

Keyingi to'lqin: `node scripts/poc/criteria.mjs gate G0n` kod 0 va kuzatuv kuni o'tgan bo'lsa.

## 6. To'xtatish

Spec qoidasi: «Xato amal yoki ma'lumot yo'qolishi aniqlansa, tarqatish to'xtatiladi.»

Qachon: `wave-day.sh` yoki `campus_report.py` «TARQATISH TO'XTATILSIN» (kod 3) bersa, ya'ni K10, K11 yoki K12 > 0, `observed` ≠ `expected` yoki `--files-lost` > 0 bo'lsa (oraliq hisobotda faqat K10–K12; u fayl solishtiruvini o'z ichiga olmaydi, §4.3). Shuningdek istalgan ishtirokchi (o'qituvchi IT orqali, IT, QA) xato xonaga amal yetganini yoki ma'lumot yo'qolganini ko'rsa: u Operatorga to'xtatishni talab qiladi, Operator panelda darhol bajaradi, keyin qaror egasida. Hub tomonidagi nosozlik (API xatolari, baza, hub qulashi) bo'lsa Hub mas'uli ham to'xtatishni talab qiladi.

Qadamlar:

1. Keyingi to'lqin boshlanmaydi. `gate G0n` ochiq qoladi. Muzlatilgan `main` (§1) o'zgarmaydi, tuzatish merge qilinsa faqat egasi tomonidan, darsdan tashqari vaqtda.
2. Panelda davom etayotgan tarqatishlarni to'xtating: «Dasturlar» → «Tarqatishlar» → «Davom etmoqda» (yoki «To'xtatilgan») tarqatishni oching → «Tarqatishni bekor qilish». Panelda alohida «pauza» tugmasi yo'q.
3. **Aralash holat.** Bekor qilish tarqatishni to'xtatadi, lekin o'rnatishni to'xtatmaydi. Hub «Navbatda» va «Kutilmoqda» qatorlarini «Bekor qilindi» deb belgilaydi. Paketni allaqachon yuklab olib o'rnatayotgan PC ham «Kutilmoqda» da turadi, ya'ni u ham «Bekor qilindi» bo'ladi. Helper o'rnatishni davom ettiradi, kech kelgan natija hub tomonidan qabul qilinadi va qatorni «Bajarildi» yoki «Yiqildi» ga o'zgartiradi. Demak «Bekor qilindi» qatori keyin «Bajarildi» ga o'tishi mumkin va **«Bekor qilindi» PC N−1 da qolganini isbotlamaydi**. Bekor qilingan tarqatish qayta davom etmaydi. Xona aralash holatda qolishi mumkin: bir PC N da, boshqasi N−1 da. Tartib:
   - Hech narsa qaytarilishidan oldin kuting: bekor qilish bosilgan paytdan **boshlab** (since the cancel) kamida 3 daqiqa o'tsin (D18 qaytish oynasi, `rolled_back`). Hisob bekor qilish vaqtidan boshlanadi, oxirgi qatorning holati o'zgargan vaqtdan emas.
   - Keyin xona bo'yicha ro'yxat tuzing: har PC qurilma ID si bilan va u yerda **haqiqatan o'rnatilgan versiya** (N yoki N−1). Versiya paneldagi «Tarqatishlar» qatoridan olinmaydi: u noto'g'ri bo'lishi mumkin. Manba: har PC'ning o'zi (IT joyida) yoki hubga yetgan hozirgi helper hisoboti. Ro'yxat voqea bayonnomasiga yoziladi.
   - Qaror: aralash xona **butunlay N−1 ga qaytariladi**, qisman N holatida qoldirilmaydi. Nishon faqat oldingi .NET relizi, hech qachon Electron emas (§7).
   - **«Davom ettirish» tugmasini sabab topilmaguncha BOSMANG.** Bu qo'lda bekor qilinganlarga ham, panel yiqilgan partiyadan keyin o'zi qo'ygan «To'xtatilgan» holatiga ham tegishli: «Davom ettirish» yiqilayotgan tarqatishni davom ettiradi. Sabab topilgandan keyin ham tarqatish davom ettirilmaydi: to'lqin yangidan o'tkaziladi (6-band).
   - «Mos qurilmalar» = PC soni qoidasidan (§4.1) istisno: aralash xonada qaytaruvchi relizni tarqatishda son PC sonidan farq qilishi mumkin. Farqning har qurilmasi ID si bilan bayonnomaga yoziladi va Operator hamda egasi tasdiqlaydi. Tushuntirilmagan farq bilan tarqatilmaydi.
4. Zararlangan xonalar [E05](migration-e-release.md) ning 3-yo'li bilan qaytariladi. Qaytishdan keyin har xonada xabar tasdig'i tekshiriladi va `legacy-report.sql` da `legacy_found = 0` va `unreported = 0` ekani ko'riladi.
5. Voqea bayonnomasi yoziladi (`templates/g-wave-day.md` dagi «Voqea» bo'limi): nima bo'ldi, qaysi xona va qurilma ID si, qaysi mezon, sabab, qaror (egasi). O'quvchi ismi va kadr yozilmaydi.
6. **Qayta o'tkazish.** Tuzatish tayyor bo'lgach QA va egasi bayonnomada rol bilan imzolaydi. Shundan keyingina o'sha to'lqin kuni qayta o'tkaziladi. Shu paytda qaror egasi vakolatli to'xtatish yozuvini (`rollout-stop/<G0n>-<sana>-stop.json`) va dalil yonidagi nusxasini qo'lda o'chiradi; qayta o'tkazish kuni boshqa sana bo'lsa yozuv uni to'smaydi, lekin eski kun dalili qayta ishlatilmaydi. Qayta o'tkazish relizi qaytaruvchi relizdan **yuqori** versiya: qaytarish uchun N+1 ishlatilgan bo'lsa, qayta o'tkazish N+2 yoki undan yuqori bilan. Eski kun dalili qayta ishlatilmaydi.
7. **Tizimli xato.** K12 (xato manzil), K11 yoki yo'qolgan xabar G0n da topilsa, xato oldingi to'lqin xonalariga ham tegishli deb olinadi. Oldingi xonalar o'sha kuni `rooms-file` (kumulyativ) bilan qayta hisobotga olinadi. Sabab dastur yoki hubda bo'lsa (bitta xonaning o'ziga xos holati emas), oldingi `G0m` (m < n) dalillari yaroqsiz deb olinadi: fayllar tarix sifatida o'chirilmaydi, lekin egasi ularning indeks katagini `not_tested` ga (yoki yiqilgan dalil faylini ko'rsatib `failed (…)` ga) qaytaradi va keyingi darvozalar ham ochiq bo'ladi. Qaytarilgan xonaning to'lqin dalili ham xuddi shunday tiklanadi: xona qayta o'tkazilmaguncha o'sha to'lqin `passed` hisoblanmaydi.
8. **Hub tomoni.** Sabab hubda bo'lsa (migratsiya, API, baza), hub [E05](migration-e-release.md) «Hubni N−1 ga qaytarish» tartibida qaytariladi: shu juftlikda `hub-rollback.e2e.ts` o'tgan bo'lsa baza N sxemasida qoladi, yiqilgan bo'lsa baza zaxiradan tiklanadi (migratsiyalar faqat oldinga). Egasi Hub mas'uliga topshiradi; ish darsdan tashqari vaqtda bajariladi, hub ishlamayotgan bo'lsa dars tugashini kutmasdan darhol. Bajarilgan vaqt va natija (tiklash bo'lsa, u ham) bayonnomaga yoziladi.

## 7. Qaytish

**Qaytish hech qachon Electron'ga bo'lmaydi.** Qaytish nishoni faqat oldingi .NET relizi (N−1). Electron Companion qayta o'rnatilmaydi, `NetSchool Companion` uninstall qaydi va `electron*.exe` paydo bo'lmasligi kerak.

- Park bo'yicha (E05 3-yo'l): qaytaruvchi reliz (§1) paneldan zararlangan xonalarga tarqatiladi: «Dasturlar» → «Tarqatish», tur «NetSchool'ni yangilash», dastur qaytaruvchi reliz, qurilmalar zararlangan xona.
- Bitta PC (E05 2-yo'l): B04 tartibi, N olib tashlanadi va imzolangan N−1 Setup o'rnatiladi.
- Avtomatik (E05 1-yo'l): N 3 daqiqada hubga yetmasa D18 N−1 ni o'zi qaytaradi (`rolled_back`).

Istisno (D18): PC birinchi o'tishda .NET egallashidan oldin yiqilsa, eski stek o'chirilmagan bo'ladi. Bu Electron'ni qayta o'rnatish hisoblanmaydi, lekin PC eski stekda qoladi: Go helper belgi yubormaydi, shuning uchun hisobotda `unreported` (.NET xizmati yubora olsa `legacy_found`) bo'lib ko'rinadi va **to'lqin o'sha xona uchun muvaffaqiyatsiz sanaladi**. Xona bayonnomada ko'rsatiladi, tuzatiladi va to'lqin kuni qayta o'tkaziladi.

Hub'ni N−1 ga qaytarish: §6, 8-band. Egasi va Hub mas'uli qiladigan ish, odatiy qadam emas.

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

**Shart:** talaba PC'sidagi .NET xizmati `PUT /device/helper/status` ning `features` ro'yxatida `legacy:none` yoki `legacy:found` yuboradi. Belgi yo'q qurilma «hisobotsiz» chiqadi va M13 hamda H01 yopilmaydi: Go helper hali ishlayapti, xizmat holatni aniqlay olmadi yoki mijoz relizi belgi qo'shilishidan eski. Belgi har foydalanuvchining o'z papkasi, yorliqlar va rejali vazifalarni qamramaydi, ularni pastdagi skan ko'rsatadi.

1. Hub bazasidan, PC'lar yoniq paytda (90 soniyadan eski hisobot «hisobotsiz» sanaladi):

   ```
   psql -X -q --csv -f scripts/migration/legacy-report.sql > legacy.csv
   ```

   Ulanish `sslmode=verify-full`, CA fayl bilan. Har xona uchun `legacy_found`, `legacy_none`, `unreported`, qurilma nomlari va so'rov vaqti (`generated_at`) chiqadi. Faqat Chromebook tokeni bilan ro'yxatdan o'tganlar kirmaydi; Windows xona tokeni (`nsk_`) bilan o'tgan PC'lar sanaladi.

2. IT har xonadagi kamida bitta talaba PC'sida va barcha 100 o'qituvchi PC'sida skanni ishga tushiradi. Foydalanuvchi kirgan paytda, administrator sifatida (dars paytida qo'lda) yoki IT'ning SYSTEM vazifasi bilan. GPO startup skripti (hali hech kim kirmagan) va logon skripti (administrator emas) mos kelmaydi: natija «to'liq emas» chiqadi.

   ```
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File legacy-scan.ps1 -Role Student -Out <katalog>\<PC nomi>.json
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File legacy-scan.ps1 -Role Teacher -Out <katalog>\<PC nomi>.json
   ```

   Dastur taqiqi yoqilgan talaba PC'sida skriptni `%ProgramFiles%` ostidagi papkadan yoki SYSTEM vazifasi bilan yurgizing: AppLocker boshqa joydagi skriptni to'sadi (Windows'da tekshirilmagan).

   64 bitli Windows'da 64 bitli PowerShell kerak: 32 bitlisida natija «to'liq emas» chiqadi (32 bitli agentdan `%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe`).

   Skript faqat o'qiydi: hech narsani o'chirmaydi yoki to'xtatmaydi. Kod 0 toza, 1 eski iz topildi, 2 tekshiruv to'liq emas (masalan, administrator emas yoki hech kim kirmagan) yoki skript yiqildi. Mavjud faylni ustidan yozmaydi: qayta skanda eski faylni olib tashlang, har PC uchun bitta natija qoladi. `-Out` fayli yo'q bo'lsa natija yo'q. O'qituvchi PC'larida SYSTEM xizmati yo'q, ular hubga o'zi hisobot bermaydi.

   O'qituvchi qobig'i qanday joylashtirilganini egasi yoki IT S9 dan oldin tasdiqlaydi: repoda uning o'rnatuvchisi yo'q. Skan `%APPDATA%\@netschool\desktop` papkasini va `NetSchool Desktop` / `netschool-desktop` nomli jarayon, yorliq va o'rnatma qaydlarini biladi; boshqa usulda tarqatilgan nusxa ko'rinmasligi mumkin.

3. O'qituvchi PC'lari ro'yxati `teachers.txt` ga yoziladi: har qatorda bitta PC nomi. Hamma xona ID lari `rooms.txt` ga: har qatorda bittadan. Skan natijalari bitta katalogga yig'iladi. `--since` S9 boshlangan vaqt (`Z` yoki mintaqa bilan): undan eski skan yoki `legacy.csv` rad etiladi, shuning uchun eski natijalar qayta ishlatilmaydi. Har sessiya yangi bo'sh katalog bilan boshlanadi. Ikki xonada bir xil nomli PC xonani qoplamaydi (`ambiguousHostnames`): o'sha xonada boshqa nomli PC'ni skan qiling. Keyin:

   ```
   python3 scripts/migration/legacy_collect.py --report legacy.csv --scans <katalog> --teacher-hosts teachers.txt \
     --rooms-file rooms.txt --expect-devices <talaba PC soni> --since <S9 boshlanishi, masalan 2027-01-11T03:00:00Z> \
     --environment campus --protocol results/<sana>-h01-manual.md --out docs/poc/results/<sana>-h01.json \
     --hub <versiya> --student <versiya> --teacher <versiya>
   ```

   Kod 0: ochiq shart yo'q. Kod 1: dalil yozildi, lekin ochiq shart bor (iz, to'liq bo'lmagan skan, yetishmagan yoki hisobotsiz qurilma, skansiz xona yoki o'qituvchi PC'si); `details` da qaysilari ko'rsatiladi. Kod 2: kirish yaroqsiz, hech narsa yozilmaydi (masalan, 100 dan kam xona yoki o'qituvchi PC'si, `--since` dan eski fayl, bitta PC uchun ikki natija). `M13` va `H01` qadamlarida `expected` = qurilmalar (kamida `--expect-devices`) + xonalar + o'qituvchi PC'lari + to'liq bo'lmagan skanlar, `observed` = hisobot yoki skani borlar. Bilinmagan qurilma «0» emas.
4. M14: `scripts/migration/package-scan.sh` hub `packages` volume'i va chiqarilgan relizlar ustida, `--evidence` bilan. Muhit `release`.
5. Bayonnoma imzolanadi (`- Reliz:` va `Imzo yoki tasdiq (rol):` qatorlari to'ldiriladi). `M13`, `M14` va `H01` kataklari faqat checker xatosiz o'tgandan keyin yangilanadi.

### H02 ni qo'llash (`prep/h02-electron-removal`)

Shartlar. Hammasi bajarilmaguncha buyruqni yurgizmang:

- `gate H01` yopiq.
- **D bosqichining 17 va 18-vazifalari qo'llash boradigan shoxda** (`feat/dotnet-clients` va `feat/dotnet-update`): .NET'da ro'yxatdan o'tkazish va bir qadamli o'rnatish, `.nsu` qabul qiluvchi va Companion'dan o'tish. H02 Companion bilan birga eski ro'yxatdan o'tkazish, `setup.cmd` va yangilash yo'lini o'chiradi: bu ikki vazifasiz yangi Windows PC'ni o'rnatib ham, paneldan yangilab ham bo'lmaydi. `apply-gated.sh` buni **tekshirmaydi**: `git log --oneline <D shoxi> --not <qo'llash boradigan shox>` ikkala D shoxi uchun ham bo'sh chiqishini odam ko'radi.
- Hubda `NETSCHOOL_AUTO_UPDATE_PC` o'chiq (H02 dan keyin `pnpm release` PC paketini yig'a olmaydi).

Buyruq: `scripts/migration/apply-gated.sh prep/h02-electron-removal H01`.

### H04 ni qo'llash (`prep/h04-nest-removal`)

Shartlar: `gate G05` va `gate H01` yopiq; `route_usage.py` kampus jurnalida `fallbackHits` = 0 (`apply-gated.sh` buni o'qimaydi, natijani odam ko'radi); hamma hub Go'da. NestJS'da qolgan hubda avval `infra/compose/README.md` dagi «NestJS'li o'rnatishdan yangilash» bajariladi. Merge hubni qayta deploy qiladi: darsdan tashqari vaqtda bajaring.

`prep/f07-rollout` qo'llangan daraxtda `apply-gated.sh` `infra/compose/compose.yaml` konfliktida to'xtaydi va merge'ni bekor qiladi. Darvozani chetlab o'tmang: konfliktni oldindan prep shoxida hal qiling.

1. Prep shoxiga o'ting (`git switch prep/h04-nest-removal`; u boshqa worktree'da ochiq bo'lsa, o'sha yerda) va qo'llash boradigan shoxni unga birlashtiring. Bu faqat prep shoxini yangilaydi: qo'llashning o'zi `apply-gated.sh` orqali.
2. `infra/compose/compose.yaml`: har konflikt blokida prep shoxining (`HEAD`) tomonini qoldiring: `image`, `dockerfile: infra/compose/hub-go.Dockerfile`, `labels`. Yorliq ikkala servisda qolishi shart: usiz avtomatik yangilash har bir yangilanishni orqaga qaytaradi.
3. `infra/compose/test/compose.test.ts`, «release label» sinovi: filtrdagi `'apps/api/Dockerfile'` ni `'infra/compose/hub-go.Dockerfile'` ga almashtiring (aks holda u servis topmaydi va yiqiladi).
4. `pnpm vitest run --project unit infra/compose scripts/auto-update` va `pnpm lint` o'tsin. Boshqa fayllarda ham konflikt chiqqan bo'lsa, ularni hal qilgach `E2E_HUB=go pnpm test:e2e` ni ham yurgizing.
5. `git commit`, qo'llash boradigan shoxga qayting va `scripts/migration/apply-gated.sh prep/h04-nest-removal G05 H01`.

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
| `legacy-report.sql`, `legacy-scan.ps1`, `legacy_collect.py`, `package-scan.sh` | Task 18, 3 | §9 |
| `release-dotnet.mjs prepare` | Task 3 | §1 (qaytaruvchi reliz) |
| `evidence.py`, `criteria.mjs` | Task 1 | §5, §8 |

Yig'uvchilar boshqa vazifalarda yoziladi. Ular shu shoxga qo'shilganda `--help` chiqishi shu jadval va buyruqlar bilan solishtiriladi (§1).
