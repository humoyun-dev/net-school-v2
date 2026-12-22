# Xizmatni topshirish to'plami (H06)

Maktab yoki universitet IT mas'uli uchun. Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 23.

**Holat (2026-12-23): hujjatlar tayyor, topshirish bo'lmagan.** Haqiqiy uskunada hech narsa qabul qilinmagan. [18 mezon](../poc/migration-criteria.md) va [darvozalar](../poc/migration-gates.md) ning hammasi `not_tested`.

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
| .NET ro'yxatdan o'tkazish, yangilanish (`.nsu`), Go helper'dan o'tish va PC'ning o'zi N−1 ga qaytishi haqiqiy PC'da | Kod birlashgan (D Task 17 va 18), faqat Mac va Wine'da sinalgan | QA, IT mas'uli |
| .NET talaba xizmatining `legacy:none` yoki `legacy:found` belgisi | Yuborilmaydi, shuning uchun M13 va `H01` yopilmaydi ([G runbook, 9-bo'lim](../poc/migration-g-rollout.md)) | D oqimi |
| D bosqichining fizik sinovlari ([runbook](../poc/migration-d-windows.md)) | Hech bir qatori o'tkazilmagan; egasi vaqtini aytadi | QA, IT mas'uli |
| Hubni N−1 ga qaytarish haqiqiy hubda | [E05](../poc/migration-e-release.md) va lab sinovi bor, haqiqiy hubda yurgizilmagan | hub mas'uli |
| Zaxira va tiklashni haqiqiy hubda (Windows, WSL2) mashq qilish | Buyruqlar [tiklash](tiklash.md) da, faqat Mac lab'ida yurgizilgan | IT mas'uli, hub mas'uli |
| Rejali zaxira: davriylik va mas'ul | Repoda jadvalli zaxira vazifasi yo'q | egasi, hub mas'uli |
| TLS sertifikatini qayta chiqarish buyrug'i | `init.sh` faqat yangi hubda ishlaydi | hub mas'uli |
| Internetsiz hubni qayta yig'ish | Yig'ish Docker imijlari va paketlarni tarmoqdan oladi | egasi |
| Tashkilot code signing sertifikati va imzolangan N, N−1 | Egasining xaridi va qarori | egasi |
| Media portlari o'zgarishi `main` va maktab hubida | `integration/migration` da bor (7882–7897/udp); `main` va pilot hub hali 50000–50100/udp ni ochadi. Alohida `fix/media-udp-ports` shoxi faqat lokal: push va merge qilinmagan ([tarmoq](tarmoq.md)) | egasi |
| Dars erta tugaganda yozuvning oxiri yo'qolishi | Chora tanlanmagan ([ADR 0030](../adr/0030-screen-recording.md), [D runbook](../poc/migration-d-windows.md) 7.10) | egasi |
| NTP manbai | Repoda sozlanmagan | IT mas'uli |
| Xona segmentlari (A01 varag'i) | Joyida sanalmagan | IT mas'uli |
| Oflayn saqlash joyi | Tanlanmagan | egasi, IT mas'uli |

## Boshqa qo'llanmalar

- Hubni o'rnatish va sozlash: [`infra/compose/README.md`](../../infra/compose/README.md).
- Windows kompyuterni o'rnatish (hozirgi Go helper va Companion): [`docs/install/windows.md`](../install/windows.md).
- Reliz va ko'chirish: [E runbook](../poc/migration-e-release.md). Yuk va F07 qarori: [F runbook](../poc/migration-f-load.md). Kampusga tarqatish va to'xtatish: [G runbook](../poc/migration-g-rollout.md).
