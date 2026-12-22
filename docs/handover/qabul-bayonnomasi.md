# Qabul bayonnomasi (H06)

Shablon. Topshirishda (S9) to'ldiriladi. **Hozir hech narsa qabul qilinmagan.**

«Holat» ustuni [mezonlar](../poc/migration-criteria.md) va [darvozalar](../poc/migration-gates.md) indekslaridan aynan ko'chiriladi (`scripts/poc/test/handover.test.ts` mosligini tekshiradi). Bu bayonnoma indeks katagini o'zgartirmaydi va dalil o'rnini bosmaydi.

## Umumiy

- Sana va joy:
- Reliz (hub, talaba, o'qituvchi), [`paketlar.md`](paketlar.md) bilan bir xil:
- Qatnashchilar (rol bo'yicha):
- `node scripts/poc/criteria.mjs` chiqish kodi:
- `node scripts/poc/criteria.mjs gate H01` chiqish kodi:

`gate H01` kod 0 bo'lishi M15–M18 ni qamramaydi: 18 qatorning hammasi quyida alohida ko'riladi.

## 18 mezon

| ID | Ko'rsatkich | Chegara | Holat |
| --- | --- | --- | --- |
| `K01` | Simli tarmoq, video faol | p95 ≤ 2 ms | not_tested |
| `K02` | Bir xona xabari, 3 000 ulangan, 30 oluvchi | p95 ≤ 50 ms | not_tested |
| `K03` | 100 xona xabari | p95 ≤ 250 ms | not_tested |
| `K04` | Ekran namoyishi | p95 ≤ 150 ms | not_tested |
| `K05` | Bir xona qayta ulanishi | p95 ≤ 2 s | not_tested |
| `K06` | Kampus qayta ulanishi | p95 ≤ 5 s | not_tested |
| `K07` | Paket yo'qolishi, eng yomon xona | ≤ 0.1 % | not_tested |
| `K08` | Server CPU | p95 ≤ 70 % | not_tested |
| `K09` | Server RAM | maks ≤ 75 % | not_tested |
| `K10` | Yo'qolgan xabarlar | 0 | not_tested |
| `K11` | Takroriy bajarish | 0 | not_tested |
| `K12` | Xona chegarasi buzilishi | 0 | not_tested |
| `M13` | Ishlayotgan Electron/WebView2 jarayonlari | 0 | not_tested |
| `M14` | Electron/WebView2 qolgan paket | 0 | not_tested |
| `M15` | Electron talab qiladigan yig'ish vositasi | 0 | not_tested |
| `M16` | Electron talab qiladigan CI bosqichi | 0 | not_tested |
| `M17` | O'tmagan majburiy API ssenariylari | 0 | not_tested |
| `M18` | Ko'chirishda yo'qolgan yozuv yoki fayl | 0 | not_tested |

## Darvozalar

| ID | Nima | Holat |
| --- | --- | --- |
| `B06.video` | Windows: video | not_tested |
| `B06.xizmat` | Windows: xizmat | not_tested |
| `B06.paket` | Windows: paket | not_tested |
| `E07.imzo` | Imzolangan relizlar | not_tested |
| `E07.migratsiya` | Ma'lumot ko'chirish | not_tested |
| `E07.qaytish` | Qaytish | not_tested |
| `E07.ruxsat` | Ruxsat va maxfiylik | not_tested |
| `E07.p1` | Ochiq P1 qolmadi | not_tested |
| `F07.tiklash` | Zaxiradan tiklash | not_tested |
| `F07.n-1` | N−1 ga qaytish | not_tested |
| `F07.resurs` | Resurs jadvali | not_tested |
| `F07.reja` | Tarqatish rejasi va auto-update qarori | not_tested |
| `G01` | 1 xona | not_tested |
| `G02` | 10 xona | not_tested |
| `G03` | 30 xona | not_tested |
| `G04` | 60 xona | not_tested |
| `G05` | 100 xona | not_tested |
| `H01` | Eski stek skani | not_tested |

## IT mas'uli staging'da o'zi bajargan ishlar

Har bandga sana, natija va og'ish yoziladi.

- [ ] Paketlar xeshi va imzosi tekshirildi ([`paketlar.md`](paketlar.md)):
- [ ] Zaxiradan tiklash ([`tiklash.md`](tiklash.md), 1–3-bo'lim):
- [ ] Hubni N−1 ga qaytarish (4-bo'lim):
- [ ] Talaba va o'qituvchi PC'sini qaytarish (5-bo'lim):
- [ ] Qayta ro'yxatdan o'tkazish (7-bo'lim):
- [ ] Kalitlar oflayn saqlashga olindi (6-bo'lim, qiymatsiz):

## Unix sinf vazifalari yo'qolishi

Egasining qarori (D rejasi, qaror 5; 2026-12-22): Electron Linux va macOS o'quvchi kompyuterlaridan ham olib tashlanadi va quyidagi yo'qotishlar qabul qilinadi. Laboratoriyalarda faqat Windows kompyuterlari bor (egasi, 2026-12-14). Olib tashlash H bosqichida bajariladi.

- Unix'da yangi o'rnatish, ro'yxatdan o'tkazish va yangilash yo'li qolmaydi.
- Heartbeat va imkoniyat hisoboti yuborilmaydi: kompyuter panelda o'chiq ko'rinadi, dars buyruqlari yetmaydi.
- O'qituvchi xabari, yumshoq bloklash overlay'i, yordam so'rovi, dars fayllari, ekran miniaturasi, ekranni ko'rish va ko'rsatish, holat oynasi va tray yo'qoladi.
- Helper vazifalari (web va OS siyosati, dasturlar) faqat allaqachon ro'yxatdan o'tgan va helper o'rnatilgan PC'da qoladi. Mavjud PC'ni «faqat helper» holatiga o'tkazishning tayyor yo'li yo'q.

To'liq ro'yxat va cheklovlar: [Unix README](../../native/dotnet/NetSchool.Student.Unix/README.md).

## Ochiq qolgan bandlar va og'ishlar

- [`README.md`](README.md) dagi «Hali belgilanmagan» ro'yxatidan yopilmaganlari:
- Boshqa og'ishlar:

## Imzolar

| Rol | Imzo yoki tasdiq | Sana |
| --- | --- | --- |
| IT mas'uli (qabul qildi) | | |
| Egasi (topshirdi, Unix yo'qotishlarini tasdiqladi) | | |
| QA | | |
