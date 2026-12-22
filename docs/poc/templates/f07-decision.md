# Bayonnoma va qaror: F07 · kampusga chiqish · <sana>

Bu shablon. To‘ldirilgan nusxa `docs/poc/results/<sana>-f07-manual.md` ga qo‘yiladi va `F07.*` dalillarining protokoli bo‘ladi. Qadamlar: [`migration-f-load.md`, F07](../migration-f-load.md#f07--kampusga-chiqish-qarori). Mac, Wine yoki lab mashqi bu yerga yozilmaydi.

**Shablon yozilganda hamma darvoza ochiq: haqiqiy uskunada hech narsa o‘lchanmagan.** Ismlar va telefonlar yozilmaydi, faqat rol. Parol, kalit va DSN yozilmaydi.

## Umumiy

- Sana va joy:
- Reliz: hub `…`, talaba `…`, o‘qituvchi `…` (dalil JSON dagi `release` bilan bir xil)
- Muhit: `F07.tiklash`, `F07.n-1`, `F07.resurs` uchun `staging`; `F07.reja` uchun `decision`
- Hostlar va qurilmalar (ID yoki hostname):

## Darvozalar holati

| Qator | Nima | Holat | Dalil | Imzo (rol), sana |
| --- | --- | --- | --- | --- |
| `gate E07` | F07 ning kirish sharti | ochiq | | |
| `F07.tiklash` | Zaxiradan tiklash (M18) | ochiq | | |
| `F07.n-1` | Hub va mijozning N−1 ga qaytishi | ochiq | | |
| `F07.resurs` | Resurs jadvali | ochiq | | |
| `F07.reja` | Tarqatish rejasi va auto-update qarori | ochiq | | |

## 1. Egasi imzolaydigan shartlar

Imzo egasi shartni o‘qiganini va uni yo bajarilganini tekshirganini, yo «Qachon» ustunidagi paytda bajarilishini buyurib, javobgar rolni yozganini bildiradi.

**3, 6 va 10-bandlar `gate F07` gacha muddatli: ularda «buyurildi» o‘tmaydi.** Ular faqat bajarilgan va oxirgi ustunda dalil fayli yoki o‘lchangan qiymat yozilgan bo‘lsa hisoblanadi.

`F07.reja` qadamining `value` si: imzosiz qatorlar va bajarilmagan yoki dalilsiz 3, 6, 10-bandlar soni. 0 bo‘lmaguncha `passed` yozilmaydi. Tekshiruvchi (`criteria.mjs`) bu jadvalni o‘qimaydi: sanashni imzolovchi qiladi.

| № | Shart | Qachon | Holat | Javobgar rol | Egasi imzosi, sana | Dalil yoki o‘lchangan qiymat |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Hub firewall’ida va maktab tarmog‘i qurilmalarida `7882–7897/udp` ochiq. | `main` ga **har qanday** merge’dan oldin (merge hubni qayta deploy qiladi) | ochiq | | | |
| 2 | Saqlangan quvvat jadvallarining vaqt mintaqalari tekshirildi: `SELECT id, timezone, enabled, next_run_at FROM power_schedules` (`infra/compose/README.md`, «Go hub», birlashgan shoxda). | Hubni Go’ga o‘tkazishdan oldin, NestJS ishlab turganda | ochiq | | | |
| 3 | Nishon fayllari **maqsadli serverning o‘zida** tekshirildi. E03 runbook’i manba nusxasini ko‘chiradi, bu maqsadli serverni isbotlamaydi. `data-check.sh` MeshCentral bazasi va volume’larini, sirlarni, sertifikatlarni va kampus hub kalitini **solishtirmaydi**: ular §2 jadvalida alohida tekshirildi. | `F07.tiklash` yopilishidan oldin | ochiq | | | Dalil fayli: … |
| 4 | `compose.go.yaml` avtomatik yangilash xizmatining `COMPOSE_FILE` ida (launchd `EnvironmentVariables` yoki systemd `Environment=`) va `.env` da bor. Xizmat muhiti `.env` dan ustun: bo‘lmasa keyingi yangilanish NestJS’ga qaytaradi. | Hubni Go’ga o‘tkazishda | ochiq | | | |
| 5 | `scripts/release/bundle.mjs` `PC_PATHS` ichida (`scripts/release/`). `prep/f07-rollout` da unit sinovi bor, qo‘llanmaguncha shart ochiq. | `prep/f07-rollout` qo‘llanganda | ochiq | | | |
| 6 | F06 trend qoidasi 3-soatdan keyin boshlangan oqishni `passed` deyishi mumkin (1 soatlik bo‘laklarda ketma-ket 6 ta o‘suvchi mediana yig‘ilmay qoladi). F06 medianalari ko‘zdan kechirildi. Qo‘shimcha «oflayn PC yo‘q» qoidasi (`offlineAtIssue` = 0) bo‘yicha qaror: [ ] F06 sharti bo‘lib qoladi · [ ] olib tashlanadi. | `F07.resurs` yopilishidan oldin | ochiq | | | F06 dalili: … ; medianalar: … |
| 7 | `prep/f07-rollout` ning `compose.yaml` i `org.opencontainers.image.revision: ${NETSCHOOL_REVISION:-}` yorlig‘ini `api` va `api-migrate` ga yozadi. **Har bir** hubda, birlashtirilgan daraxtda va hubning haqiqiy `COMPOSE_FILE` i bilan (overlay’lar, `compose.go.yaml` ham) `NETSCHOOL_REVISION=probe docker compose config` yorliqni ikkala servisda ham ko‘rsatadi (`… config \| grep -c 'org.opencontainers.image.revision: probe'` natijasi 2). Yorliqsiz har bir yangilanish migratsiyalardan keyin orqaga qaytadi. | `prep/f07-rollout` ni qo‘llashdan oldin | ochiq | | | |
| 8 | `prep/f07-rollout` F07 §4 tartibida qo‘llanadi: avtomatik yangilash vazifasi avval to‘xtatilib, o‘chirib qo‘yiladi. Aks holda diskdagi eski skript merge’ni deploy qilib, shu tsiklning o‘zida butun tashkilotga PC relizi yuboradi. | `main` ga merge’dan oldin | ochiq | | | |
| 9 | `NETSCHOOL_AUTO_UPDATE_PC` hech bir hubda `on` emas. `on` bo‘lsa `pnpm release` **Electron Companion** paketini (.NET paketini emas) butun tashkilotga yuboradi va u qamragan kutilayotgan «NetSchool» yangilanishlarini (qo‘lda berilgan .NET to‘lqinlari ham) bekor qiladi. `off` qilish hubda allaqachon yaratilgan amalni bekor qilmaydi: uni paneldan bekor qiling. | `release()` .NET paketini yig‘adigan bo‘lguncha (hozir `pnpm release` Electron yig‘adi; `gate G05` va `gate H01` dan keyin ham) | ochiq | | | |
| 10 | K03 (100 xona) p95 ≤ 250 ms. Oshsa, tanlangan o‘zgarishdan keyin F03 qayta o‘lchandi ([F03, «K03 tarmog‘i»](../migration-f-load.md#k03-tarmogi-qaror-egasida)). | `gate F07` dan oldin | ochiq | | | K03 p95: … ms ; dalil fayli: … |

## 2. Zaxiradan tiklash (`F07.tiklash`, M18)

- Zaxira olingan sana va qayerda saqlanadi (yo‘l emas, tashuvchi turi):
- `data-check.sh --environment staging` chiqish kodi: … ; `lostRows` … ; `lostFiles` … ; dalil: …
- Maqsadli bazada `restore-check.sh` (`RESTORE_CHECK_VERIFY_ONLY=1`, hub ishga tushishidan oldin) chiqish kodi: …

`data-check.sh` qamramaydigan narsalar:

| Narsa | Qanday tekshirildi | Natija |
| --- | --- | --- |
| MeshCentral bazasi (`meshcentral`) | | ochiq |
| `meshcentral-data` volume’i (server va agent sertifikatlari) | | ochiq |
| `meshcentral-files` volume’i | | ochiq |
| `infra/compose/secrets/` va `.env` | | ochiq |
| TLS sertifikati va hub CA (fingerprint) | | ochiq |
| Kampus hub kaliti `secrets/campus/hub.key` (ulangan bo‘lsa) | | ochiq |

## 3. N−1 ga qaytish (`F07.n-1`)

| Nima | N → N−1 | Usul | Natija | Vaqt |
| --- | --- | --- | --- | --- |
| Hub (Go → NestJS, bir qadamli qaytish) | | `compose.go.yaml` siz `up -d --build` | ochiq | |
| Hub (Go N → Go N−1, N sxemasida) | | | ochiq | |
| Talaba PC (bitta) | | | ochiq | |
| O‘qituvchi PC (bitta) | | | ochiq | |

- Qurilma ID si qaytishdan oldin va keyin bir xil: …
- Qaytgandan keyin xabar tasdiqlandi: …
- Electron qaytmagan (`legacy-scan.ps1`): …
- N−1 hub N sxemasida ishlamasa, «N−1 ga qaytish bazani tiklashni talab qiladi» deb shu yerga yoziladi: …

## 4. Resurs jadvali (`F07.resurs`)

F02, F03, F04 va F06 dalillaridan. CPU, RAM va NIC `sample_host.py` hisobotidan; disk yig‘uvchida yo‘q, qo‘lda (`df`) yoziladi.

| Rol | Soni | Yadro | RAM | Disk | NIC | CPU p95 / RAM maks (o‘lchangan) | Dalil |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Markaziy server (hub / Go shlyuzlari) | | | | | | | |
| HAProxy | | | | | | | |
| PostgreSQL | | | | | | | |
| MeshCentral | | | | | | | |
| LiveKit tugunlari (alohida o‘lchanadi) | | | | | | | |

- Tanlangan shlyuz soni (F03):
- LiveKit tugunlari soni (F04):
- F06 (8 soat) natijasi va dalili:

## 5. Tarqatish rejasi (`F07.reja`)

Hub yo‘li: bitta hub NestJS’dan Go’ga o‘tadi, NestJS image bir qadamli qaytish uchun saqlanadi. To‘lqinlar `migration-g-rollout.md` (birlashgan shoxda) bo‘yicha; har kengayishdan keyin kamida bir ish kuni kuzatiladi. Birinchi G01 o‘rnatishidan `gate G05` gacha `main` ga merge qilinmaydi.

| To‘lqin | Xona (kumulyativ) | Rejalashtirilgan sana | Javobgar rol |
| --- | --- | --- | --- |
| G01 | 1 | | |
| G02 | 10 | | |
| G03 | 30 | | |
| G04 | 60 | | |
| G05 | 100 | | |

## 6. Auto-update qarori

- [ ] `prep/f07-rollout` qo‘llanadi (tavsiya): hub avtomatik yangilanadi, kompyuter relizi o‘chiq. Relizlar `release-dotnet.mjs` bilan qo‘lda imzolanadi va paneldan xonama-xona tarqatiladi.
- [ ] Avtomatik yangilash vazifasi kampus davrida butunlay to‘xtatiladi; hub qo‘lda yangilanadi.
- [ ] O‘zgarishsiz qoldiriladi. Tavsiya etilmaydi: `main` ga har merge butun tashkilotga Electron relizi yuborishi mumkin.

Qaror va sababi:

## 7. Imzo egasi

| Savol | Javob |
| --- | --- |
| Code-signing sertifikati (tavsiya: apparat tokenidagi OV, RFC 3161 vaqt tamg‘asi; yoki maktab CA si va GPO + CRL) | |
| Sertifikat xaridini tasdiqlagan rol | |
| Token va PIN egasi (rol) | |
| `release-dotnet.mjs sign --release` ni yurgizadigan rol va mashina | |
| Yangilanish kaliti `~/.netschool/update-signing.key` egasi (rol) va oflayn zaxirasi | |

## Yakuniy qaror

- [ ] G01 boshlanadi (`gate F07` kod 0 bo‘lgandan keyin).
- [ ] G01 boshlanmaydi. Sabab:

Kuzatuvlar va og‘ishlar:

Quyidagi ikki qatorni faqat §1 dagi hamma shart imzolangandan va 3, 6, 10-bandlar bajarilib dalili yozilgandan keyin to‘ldiring: tekshiruvchi shartlar jadvalini o‘qimaydi.

Imzo yoki tasdiq (rol):
QA tasdig‘i (rol):
