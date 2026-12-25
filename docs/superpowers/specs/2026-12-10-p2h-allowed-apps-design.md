# P2h — ruxsat etilgan dasturlar (dastur taqiqi istisnolari)

Sana: 2026-12-10 · Holat: egasi talabi ("telegram va shu kabi dasturlar ishlashi kerak o'quvchi uchun foydali va darslarda ishlatiladigan"); qarorlar builder'niki · Bog'liq: [ADR 0022](../../adr/0022-os-restrictions.md), [P2h spec](2026-12-04-p2h-os-restrictions-design.md)

## 1. Muammo
`os.blockAppInstall` yoqilganda hamma (administrator ham, 2026-12-10 dan) faqat `%WINDIR%`, `%PROGRAMFILES%` va o'rnatilgan paketli ilovalarni ishga tushiradi. Telegram Desktop kabi dasturlar foydalanuvchi profiliga (`%APPDATA%`) o'rnatiladi va o'zini o'zi yangilaydi, shuning uchun ular bloklanadi. Darsda kerakli dasturlarni IT admin ruxsat bera olishi kerak.

## 2. Qarorlar
- **Kim boshqaradi:** IT admin, baseline'da (tashkilot va bino qatlamlari). O'qituvchining dars siyosati bunga tegmaydi.
- **Shakl:** baseline `os.allowedApps: { name, publisher, product }[]`. Bu receipt kaliti emas: natija `os.blockAppInstall` receipt'ida (qoidalar qaytib o'qilib mos kelsa `applied`). `blockAppInstall` o'chiq bo'lsa ro'yxat hech narsa qilmaydi.
- **Qoida turi:** har yozuv uchun Everyone `FilePublisherRule` (Exe va Msi kolleksiyalari): `PublisherName` = imzo subyekti (`O=..., L=..., S=..., C=...`, AppLocker shaklida), `ProductName` = mahsulot nomi, `BinaryName="*"`, versiya `*`–`*`. Ruxsat imzo bo'yicha, yo'l bo'yicha emas: `%APPDATA%` kabi yoziladigan papkaga yo'l qoidasi qo'yilmaydi (o'quvchi istalgan exe'ni u yerga nusxalab ishga tushirardi).
- **Chegaralar (zod):** ko'pi bilan 50 yozuv; `name` 1–80, `publisher` 3–400 (`O=` bilan boshlanadi, boshqaruv belgilarisiz), `product` 1–200 (`*` emas — butun nashriyotga ruxsat yo'q: masalan Microsoft yoki Google imzolagan hamma narsa).
- **Qatlamlar:** tashkilot va bino ro'yxatlari birlashadi (`publisher`+`product` bo'yicha takrorsiz, saralangan) — `web.blocked` kabi.
- **Drift:** IT admin ro'yxatni o'zgartirgani tufayli qoidalarni qayta yozish "drift tuzatildi" (`repaired`) emas; faqat mashinada kimdir o'zgartirgan qoidalarni qayta yozish drift.
- **Imzosiz dasturlar** nashriyot qoidasi bilan ruxsat etilmaydi (hash qoidasi kerak bo'lardi) — hozircha yo'q, ADR'da ochiq band.
- **Mashina bo'yicha o'rnatiladigan dasturlar** (Program Files'ga) ro'yxatsiz ham ishlaydi: ularni P2g markaziy o'rnatish bilan qo'yish mumkin.

## 3. Keyingi qadam (bu ishda emas)

**2026-12-25: boshqacha hal qilindi.** Bloklangan urinishlar o'rniga kompyuterlar o'zidagi dasturlar ro'yxatini yuboradi, IT admin undan belgilaydi (ADR 0022, "Ro'yxatdan tanlash"). Quyidagisi qurilmagan.

Kompyuterlar bloklangan urinishlarni (AppLocker 8004 hodisasi, `Fqbn`) hub'ga yuboradi, panelda "Bloklangan dasturlar" ro'yxati va bir bosishda "Ruxsat berish". Shungacha nashriyot satri `Get-AppLockerFileInformation` yoki AppLocker jurnalidan olinadi (runbook).

## 4. Tekshirish
Contracts/domain testlari (chegaralar, birlashtirish), API baseline validatsiyasi, helper `Collections` testlari (deterministik Id, XML escape, Exe+Msi), engine testi (ro'yxat o'zgarishi `repaired` emas), panel. Haqiqiy PC: Telegram ruxsat ro'yxatida ishlaydi, ro'yxatda yo'q dastur bloklanadi — runbook qatorlari.
