# ADR 0034: kompyuterlar hub bilan birga o'zi yangilanadi

Sana: 2026-12-25 · Holat: qabul qilindi (egasi so'radi) · Kontekst: ADR 0021, ADR 0032

## Muammo

Hub yangilanganda talaba kompyuterlari ham o'zi yangilanishi kerak. Hubdan yangilash ishlaydi, lekin har relizni kimdir panelda yuklab, tarqatishni boshlashi kerak edi. ADR 0032 skripti hali Electron paketini yig'adi. Tarqatish ro'yxati boshlangan paytda tuziladi va 24 soatda tugaydi: dam olish kuni o'chiq turgan yoki keyin ulangan kompyuter eski versiyada qolardi.

## Qaror

Go hub `RELEASES_DIR` papkasini (compose'da `infra/compose/releases`, faqat o'qish) daqiqada bir marta ko'radi (`apps/hub-go/software/releases.go`):

- Har platforma uchun reliz kaliti bilan imzolangan va tartib raqami eng katta `.nsu` katalogga qo'shiladi.
- Yoqiq, dars va imtihonda bo'lmagan, versiyasi eski kompyuterlarga odatdagi `update` amali yaratiladi. O'chiq kompyuter yoqilganda tushadi, shuning uchun 24 soatlik muddat ahamiyatsiz.
- Isbotlanmagan reliz bir vaqtda ko'pi bilan 5 kompyuterga boradi. Har muvaffaqiyat navbatni bittaga kengaytiradi (chegara 50), har xato toraytiradi; xatolar o'rnatganlardan 5 taga ko'p bo'lsa to'xtaydi va log'ga yoziladi. Paketni olib bir soat jim qolgan kompyuter ham xato sanaladi.
- Faqat .NET mijozlarga (`legacy:` belgisi): eski Go mijoz bu paketni o'rnata olmaydi.
- Hisob fayl SHA-256 si bo'yicha: katalogdan olinib qayta yuklangan reliz yangidan boshlanmaydi. Bir kompyuterga bitta reliz bir marta beriladi (muddati o'tgani bundan mustasno). To'xtatilgan yoki bekor qilingan tarqatish, katalogdan olingan paket qayta berilmaydi.
- Amal bazada tashkilotning birinchi faol bosh administratori nomida, auditda `automatic: true` bilan.

Panelda qo'lda yuklangan paket o'zi tarqalmaydi: tanlangan xonada sinash avvalgidek.

## Rad etilgan variantlar

- **ADR 0032 skriptini .NET ga o'tkazish.** MSI imzosi token va PIN talab qiladi, uni hub kompyuterida qarovsiz bajarib bo'lmaydi; o'chiq kompyuterlar muammosi ham qoladi.
- **Kompyuter o'zi hubdan yangi versiya so'rashi.** Partiyalar, to'xtatish va natija hisobi yo'qolardi.

## Oqibatlar

- Papkaga imzolangan fayl qo'yish butun maktabga tarqatish demakdir. Hub egallansa ham begona kod o'rnatilmaydi: imzoni kompyuterning o'zi ham tekshiradi.
- NestJS hub'da bu yo'q. Unga qaytilsa yangilanish avvalgidek paneldan beriladi; baza sxemasi o'zgarmagan.
- ADR 0032 skripti hali Electron paketini yuboradi: .NET mijozlari bor hubda uni yoqishdan oldin kompyuter relizi qismini o'chirish kerak.
- Reliz yig'ish va imzolash qo'lda qoladi (`scripts/release-dotnet.mjs`).
