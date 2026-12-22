# ADR 0019: dars fayllari (topshiriqlar)

Sana: 2026-12-08 · Holat: qabul qilingan (egasi tekshiruvini kutmoqda) · Kontekst: P2b, spec §8 · Dizayn: [p2b-assignments](../superpowers/specs/2026-12-08-p2b-assignments-design.md)

## Qaror

- Muallif — darsdagi **kompyuter**; o'quvchi hisoblari yo'q.
- Mazmun hub diskida (`FILES_DIR/<id>`), DB'da metadata. Chegaralar: fayl 100 MiB, tashkilot 20 GiB, saqlash 30 kun.
- Tarqatish `file.deliver` buyrug'i bilan (faqat hub yaratadi); Companion fonda yuklaydi, SHA-256 tekshiradi, `Documents\NetSchool`ga ustidan yozmasdan saqlaydi va ochmaydi.
- Qurilma yuklashi ikki qadam: imzolangan e'lon (`lessonId`, `name`, `size`, `sha256`) → ikkilik `PUT`. `PUT` imzosi bo'sh tana ustida (alohida `DeviceUploadGuard`), tana e'longa mos bo'lmasa saqlanmaydi.
- Companion dars ID'sini fayl tanlash oynasi ochilishidan oldin oladi. Hub e'londa va yuklash yakunlanadigan tranzaksiyada shu dars va qurilma a'zoligi faolligini tekshiradi. Eski (dbb4a09) Companion `lessonId` yubormaydi: hub faqat shunda, kalit umuman bo'lmasa, qurilmaning faol darsini oladi (o'sha Companion'ning oldingi oynasidan tanlangan fayl yangi darsga tushishi mumkin, avvalgidek).
- Bir dars va qurilmada nom, hajm va SHA-256 bir xil bo'lsa, mavjud yozuv qaytariladi. O'quvchi o'sha faylni qayta tanlab chala yuklashni boshidan yuborishi yoki e'lonni bekor qilishi mumkin. Tayyor nusxa qayta yuklanmaydi.
- Panelda yuklab olish doim `attachment` + `application/octet-stream`.
- Huquq `command.issue` doirasi: dars egasi yoki bino admini.

## Cheklovlar

- Antivirus tekshiruvi yo'q: topshirilgan fayl o'qituvchi kompyuteriga tekshirilmagan holda tushadi.
- Dars tugagach topshirib bo'lmaydi.
- Umumiy o'quvchi hisobida `Documents\NetSchool` hamma o'quvchiga ko'rinadi.
- Haqiqiy kompyuterda sinalmagan.
