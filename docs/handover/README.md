# Xizmatni topshirish to'plami (H06)

Maktab yoki universitet IT mas'uli uchun. Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 23.

**Holat (2026-12-22): hujjatlar tayyor, topshirish bo'lmagan.** Haqiqiy uskunada hech narsa qabul qilinmagan. [18 mezon](../poc/migration-criteria.md) va [darvozalar](../poc/migration-gates.md) ning hammasi `not_tested`.

| Hujjat | Nima beradi |
| --- | --- |
| [`paketlar.md`](paketlar.md) | Qaysi fayllar beriladi, kim imzolagan, qanday tekshiriladi |
| [`tiklash.md`](tiklash.md) | Zaxira, tiklash, hub va PC qaytishi, kalitlar, qayta ro'yxatdan o'tkazish |
| [`tarmoq.md`](tarmoq.md) | Segmentlar, portlar, soat sinxronligi |
| [`qabul-bayonnomasi.md`](qabul-bayonnomasi.md) | Imzolanadigan bayonnoma |

Buyruqlar migratsiya daraxtida (`integration/migration` shoxi, `main` ga merge qilinmagan). `main` da `scripts/migration/` va `scripts/release-dotnet.mjs` hali yo'q.

Hujjatlarda faqat rollar yoziladi: **egasi**, **IT mas'uli**, **hub mas'uli**, **QA**. Ism, telefon, parol va kalit repoga yozilmaydi.

## Topshirish tartibi (S9)

1. S9 sessiyasi `node scripts/poc/criteria.mjs gate G05` kod 0 bilan boshlanadi. Topshirish shu sessiya ichida, H01 (`gate H01` kod 0; u K01–K12, M13 va M14 ni ham talab qiladi) va H05 (18 mezon) dan keyin bo'ladi. M15–M18 hech bir darvozaga kirmaydi, ular [indeksda](../poc/migration-criteria.md) alohida ko'riladi.
2. Egasi quyidagi ro'yxatni yopadi va `paketlar.md`, `tarmoq.md` dagi bo'sh kataklarni to'ldiradi.
3. IT mas'uliga paketlar oflayn tashuvchida beriladi.
4. IT mas'uli staging'da [`tiklash.md`](tiklash.md) bo'yicha tiklash va qaytishni **o'zi** bajaradi: ajratilgan tarmoqda, jonli IP'siz va kampus ulanishisiz.
5. [Qabul bayonnomasi](qabul-bayonnomasi.md) imzolanadi.

## Hali belgilanmagan

Bu bandlar yopilmaguncha topshirish to'liq emas. Hujjatlarda ular o'rniga taxmin yozilmagan.

| Nima | Sabab | Kim |
| --- | --- | --- |
| .NET mijozida ro'yxatdan o'tkazish buyrug'i | D Task 17 yozilmoqda | D oqimi |
| .NET yangilanishi (`.nsu`), Go helper'dan o'tish, PC'ning o'zi N−1 ga qaytishi | D Task 18 yozilmoqda | D oqimi |
| .NET talaba xizmatining `legacy:none` yoki `legacy:found` belgisi | Yuborilmaydi, shuning uchun M13 va `H01` yopilmaydi ([G runbook, 9-bo'lim](../poc/migration-g-rollout.md)) | D oqimi |
| D bosqichining fizik runbook'i | D Task 20 yozilmoqda | D oqimi |
| Hubni N−1 ga qaytarishning avtomatik sinovi va E05 runbook bo'limi | [E release runbook'ida](../poc/migration-e-release.md) E05 bo'limi yo'q | E oqimi |
| Volume'lar uchun zaxira va tiklash buyruqlari | Repoda skript yo'q, ularsiz yangi serverga tiklash tugamaydi. `meshcentral` bazasining `pg_dump` va `psql` qatorlari [tiklash](tiklash.md) da bor, lekin yurgizilmagan | egasi, hub mas'uli |
| Rejali zaxira: davriylik va mas'ul | Repoda jadvalli zaxira vazifasi yo'q | egasi, hub mas'uli |
| TLS sertifikatini qayta chiqarish buyrug'i | `init.sh` faqat yangi hubda ishlaydi | hub mas'uli |
| Internetsiz hubni qayta yig'ish | Yig'ish Docker imijlari va paketlarni tarmoqdan oladi | egasi |
| Tashkilot code signing sertifikati va imzolangan N, N−1 | Egasining xaridi va qarori | egasi |
| Media portlari o'zgarishi `main` da | `fix/media-udp-ports` merge qilinmagan ([tarmoq](tarmoq.md)) | egasi |
| NTP manbai | Repoda sozlanmagan | IT mas'uli |
| Xona segmentlari (A01 varag'i) | Joyida sanalmagan | IT mas'uli |
| Oflayn saqlash joyi | Tanlanmagan | egasi, IT mas'uli |

## Boshqa qo'llanmalar

- Hubni o'rnatish va sozlash: [`infra/compose/README.md`](../../infra/compose/README.md).
- Windows kompyuterni o'rnatish (hozirgi Go helper va Companion): [`docs/install/windows.md`](../install/windows.md).
- Reliz va ko'chirish: [E runbook](../poc/migration-e-release.md). Yuk va F07 qarori: [F runbook](../poc/migration-f-load.md). Kampusga tarqatish va to'xtatish: [G runbook](../poc/migration-g-rollout.md).
