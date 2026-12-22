# To'lqin kuni: <G01–G05> · <sana>

Bu shablon. To'ldirilgan nusxa `docs/poc/results/<sana>-<g0n>-manual.md` ga qo'yiladi (`wave-day.sh` skeletni shu fayldan oladi). Runbook: [`../migration-g-rollout.md`](../migration-g-rollout.md). Mac, Wine yoki lab mashqi bu yerga yozilmaydi. Bo'sh yoki qisman to'ldirilgan nusxa dalil sanalmaydi: «- Reliz:» qatori va oxirgi «Imzo yoki tasdiq (rol):» qatori odam tomonidan to'ldiriladi.

## Umumiy

- Sana va joy:
- Reliz: hub `…`, talaba `…`, o'qituvchi `…` (dalil JSON dagi `release` bilan bir xil versiyalar)
- To'lqin: `G0n`, xona `…`, PC `…` (kumulyativ), yangi xonalar `…`
- Kuzatuv kuni: o'rnatish sanasi `…`, dars bilan kuzatilgan ish kuni `…`
- Qatnashchilar (rol bo'yicha, ism shart emas): operator, IT, QA, ega
- IT aloqasi (faqat rol; ism va telefon bu yerga yozilmaydi, ular repodan tashqarida):
- Muhit (`environment`, operator o'zi yozadi: haqiqiy kampus yurishida `campus`, mashq bu yerga yozilmaydi):

## Oldindan tekshiruv

- [ ] `node scripts/poc/criteria.mjs gate <oldingi darvoza>` kod 0 (G01 uchun `gate F07`)
- [ ] `main` muzlatilgan: G01 o'rnatishidan beri merge yo'q (oxirgi `main` commit: `…`)
- [ ] `prep/f07-rollout` qo'llangan (to'lqin kunidan oldin, darsdan tashqari vaqtda; F07 qarori)
- [ ] PC avto-tarqatish o'chiqligi tasdiqlangan (runbook §1: `grep`, `launchctl print`, log; sana va kim: `…`)
- [ ] O'qituvchilar sinov xabarlari, kabel sinovi va tarmoq o'lchovlaridan xabardor qilingan
- [ ] Oraliq hisobotlar rejasi (dars bloklari): `…`
- [ ] Imzolangan N−1 va N panel katalogida
- [ ] Qaytaruvchi reliz tayyor, versiyasi `…`, hali tarqatilmagan
- [ ] O'rnatish darsdan tashqari vaqtda bajarilgan
- [ ] Har xonada «Mos qurilmalar» soni PC soniga teng (xona: `…`, son: `…`)
- [ ] `reconnect_watch.py record --all` ishga tushgan, vaqti `…`
- [ ] G04 va G05: `sample_host.py record` (`proc` va `pg`) ishga tushgan
- [ ] Soat: eng katta `chrony` farqi `… ms`, hostlar `…`
- [ ] Yig'uvchi `--help` chiqishi runbook bilan solishtirilgan (birinchi to'lqinda)

## G02 oldidan (faqat G02 uchun, G01 dan keyin)

- [ ] `node scripts/poc/criteria.mjs gate G01` kod 0
- [ ] G01 xonasida qaytish mashqi bajarilgan (runbook §4.5), sanasi `…`

## Kun jadvali

| Vaqt | Nima | Xona | Kim | Izoh |
| --- | --- | --- | --- | --- |
| | Jurnal boshlandi | | | |
| | Dars boshi | | | |
| | | | | |
| | Jurnal to'xtadi | | | |
| | `wave-day.sh` yurdi | | | |

## Hisobot chiqishi

`wave-day.sh` chiqishidan faqat raqamlar ko'chiriladi (o'quvchi ismi, kadr va kalit yozilmaydi).

| Ko'rsatkich | Qiymat |
| --- | --- |
| Chiqish kodi (0 / 2 / 3) | |
| Fayl solishtiruvi: `--files-lost` qiymati va `--file-check-ref` fayli (yo'li va sha256; bu operator audit izi, tekshirilmaydi; `--skip-file-check` faqat lab) | |
| O'tkazib yuborilgan qadamlar (chiqishdagi «TO'LIQ EMAS» ro'yxati; campus da bo'sh bo'lishi shart) | |
| Hisobot oynasi (soat), xonalar soni | |
| To'xtatish yozuvi yozilganmi: `~/.netschool/rollout-stop/<G0n>-<sana>-stop.json` va dalil yonidagi nusxa (o'chirishi faqat qaror egasi) | |
| «TARQATISH TO'XTATILSIN» chiqdimi | |
| Kutilgan (`expected`) / kuzatilgan (`observed`) nishonlar | |
| `offlineAtIssue` | |
| Yo'qolgan (K10) / takroriy (K11) / xona chegarasi (K12) | |
| Javobsiz qurilmalar | |
| Eng sekin xonalar: n, p95, p99, oxirgi javob | |
| `legacy:found` / `legacy:none` / hisobotsiz | |
| K05 (p95, maks, qaytmaganlar) | |
| K04 (p95) | |
| K01, K07 (NetProbe, eng yomon xona) | |
| K08, K09 (markaziy server) | |

## Natija

| Qadam ID | Hisob | Qiymat | Chegara | Holat |
| --- | --- | --- | --- | --- |
| `G0n` | bajarilmagan shartlar soni | | 0 | |

Dalil fayli: `results/<sana>-<g0n>-<nom>.json#G0n`

Shartlar (har bajarilmagani qiymatni 1 ga oshiradi):

- [ ] «Mos qurilmalar» soni har xonada PC soniga teng
- [ ] Hamma qurilma .NET relizida; to'lqin xonalarida `legacy_found = 0` va `unreported = 0` (belgi yubormagan qurilma toza emas)
- [ ] Kamida bir to'liq ish kuni dars bilan kuzatilgan
- [ ] `campus_report.py` va `wave-day.sh` kod 0
- [ ] K10 = K11 = K12 = 0 (`observed == expected`)
- [ ] To'lqinga xos o'lchovlar o'tkazilgan va chegaradan oshmagan
- [ ] Ochiq voqea yo'q

## Kuzatuvlar va og'ishlar

- Yo'qolgan yoki takroriy amal, javobsiz qurilmalar:
- Yiqilgan tarqatishlar va xato kodlari:
- Qaror (keyingi to'lqin boshlanadimi; qaror egasi, rol):

## Voqea (to'xtatish bo'lsa)

- Vaqt va qaysi mezon:
- To'xtatishni talab qilgan (rol) va panelda bajargan (Operator, vaqti):
- Xona va qurilma ID si:
- Tarqatish to'xtatildi (vaqti): `…`
- Bekor qilish vaqti `…`; undan boshlab (since the cancel) 3 daqiqa kutildi (tugash vaqti `…`). «Bekor qilindi» qatori keyin «Bajarildi» ga o'tgan bo'lishi mumkin va PC N−1 da qolganini isbotlamaydi
- Aralash holat: xona bo'yicha qurilma ID si va **haqiqatan o'rnatilgan** versiya (N yoki N−1), PC'ning o'zidan yoki hozirgi helper hisobotidan, panel qatoridan emas:
- «Davom ettirish» bosilmadi (tasdiq, rol):
- Aralash xonada «Mos qurilmalar» farqi va uning izohi (qurilma ID si bilan):
- Qaytarilgan xonalar va usul (E05 3-yo'li), qaytaruvchi reliz versiyasi, xabar tasdig'i:
- Hub tomoni (Hub mas'uli): hubni N−1 ga qaytarish kerakmi, bajarilgan vaqti va tiklash natijasi:
- Tizimli xato (oldingi to'lqinlarga ta'siri), qaysi `G0m` kataklari qaytarildi:
- Sabab:
- Tuzatish tayyor, qayta o'tkazishga ruxsat (QA va egasi, rol, sana):
- Qayta o'tkazish relizi (qaytaruvchi relizdan yuqori) va sanasi:

Imzo yoki tasdiq (rol):
