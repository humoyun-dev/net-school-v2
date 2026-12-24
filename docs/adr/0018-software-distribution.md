# ADR 0018: markaziy dastur o'rnatish

Sana: 2026-12-08 · Holat: qabul qilingan (egasi tekshiruvini kutmoqda) · Kontekst: P2g, spec §7.1, ADR 0007 · Dizayn: [p2g-software](../superpowers/specs/2026-12-08-p2g-software-design.md)

## Qaror

- **Faqat MSI, hub katalogidan.** Paket hub diskida (`PACKAGES_DIR`) SHA-256 nomi bilan; yozuv o'zgarmas. Yuklash — org admin (`software.publish`).
- **Helper ixtiyoriy hech narsa bajarmaydi.** Hub'dan faqat amal turi, SHA-256 va o'lcham keladi. O'lcham, SHA-256 va Authenticode (`WinVerifyTrust`) o'tgandan keyin `msiexec /i|/x <o'z fayli> /qn /norestart`. Imzosiz paket o'rnatilmaydi.
- **Faqat ruxsat berilgan noshirlar** (egasining 2026-12-08 qarori). Ro'yxat hub **server sozlamasida** (`SOFTWARE_PUBLISHERS`, imzo sertifikati thumbprint'lari), paneldan o'zgarmaydi: aks holda paketni yuklay oladigan admin o'ziga noshir ham qo'sha olardi. Har amal bilan helper'ga boradi; helper `WinVerifyTrust`dan tashqari imzolovchi sertifikatni ro'yxatdan tekshiradi (`publisher_not_allowed`), o'rnatishda ham, o'chirishda ham. Ro'yxat bo'sh bo'lsa hech narsa tarqatilmaydi. Hub serverining o'zi egallansa bu to'siq himoya qilmaydi. Sertifikat yangilanganda yangi thumbprint qo'shiladi.
- **Rollout.** Partiyalar; yoqiq kompyuterlar oldin. Oflayn kompyuter navbatni to'xtatmaydi (15 daqiqa). Muvaffaqiyatsizlar ko'p bo'lsa yoki birinchi partiyada muvaffaqiyat bo'lmasa — pauza. Olinmagan amal 24 soatda eskiradi.
- **Yetkazish.** Lock-state ishorasi + `GET /device/helper/software-action`; paketni faqat shu amali kutilayotgan qurilma oladi. Yuklash hub mijozining navbatini ushlab turmaydi, o'rnatish alohida worker'da — dars bloklashi kechikmaydi.

## Cheklovlar

- winget, EXE, MSI parametrlari/transform'lari yo'q. macOS (`.pkg`) va Linux (`.deb`/`.rpm`) qisman qamrab olindi: [ADR 0028](0028-unix-software-restrictions.md) (Linux'da sha256 + hub kanali, GPG yo'q; macOS'da Developer ID, Team ID pinlanmaydi; haqiqiy kompyuterda sinalmagan). Yuqoridagi Authenticode va noshirlar ro'yxati faqat Windows'ga tegishli.
- Sertifikat bekor qilinganligi tarmoqsiz tekshirilmaydi (`WTD_REVOKE_NONE`).
- O'rnatilgan dasturlar inventari yo'q: hub faqat o'z amallari natijasini biladi.
- *(2026-12-24, egasi tasdiqladi)* **Eski NetSchool relizlari o'zi tozalanadi.** Har tashkilot va platformada (`os`, `arch`) oxirgi 10 ta `nsu` qoladi, ro'yxatdagilari oldin sanaladi. Ortiqchasi ro'yxatdan chiqadi (audit `software.package_retire`, `reason: old`), fayli esa 24 soatdan keyin o'chadi: shu paytda yaratilayotgan amal ko'rinib ulguradi. Fayl tugamagan tarqatishda, kutayotgan kompyuterda, kampusga berilgan amalda (ADR 0025 yuklash sharti) yoki boshqa tashkilot katalogida kerak bo'lsa turadi. Qator o'chirilmaydi: o'rnatish tarixi unga bog'langan. Boshqa dasturlar (`msi`, `deb`, `rpm`, `pkg`) fayli avtomatik o'chirilmaydi, ro'yxatdan olingani ham.
- Zaxira rejasiga `packages` volume'i qo'shilsin.
- Katta paketni sekin tarmoqdan yuklash Node'ning so'rov vaqt chegarasiga (5 daqiqa) urilishi mumkin.
- **Haqiqiy Windows kompyuterida sinalmagan** ([runbook](../poc/results/windows-x64-software-manual.md)).
