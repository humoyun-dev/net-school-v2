# NetSchool migratsiyasining 28 haftalik ish jadvali

Maqsad — 100 xonadagi 3 000 talaba va 100 o‘qituvchi kompyuteriga xizmat ko‘rsatish. Go hubi, .NET mijozlari va brauzerdagi React paneli bir xil dars, ruxsat va yetkazish qoidalarini saqlashi kerak. Taklif etilgan sakkiz kishilik jamoa bilan muddat 28 hafta.

Vazifalar va limitlar foydalanuvchi taqdim etgan `NetSchool_DotNet_Go_ish_rejasi.xlsx` kitobidan olindi. Kitob `dbb4a09` uchun tuzilgan. Amaldagi taqqoslash bazasi `9e9137c`. Haftalar ish ketma-ketligini bildiradi. Har bir qatorda vazifani qabul qilish uchun talab etiladigan natija yozilgan. B prototiplarining qabul sinovlari davom etmoqda. [Amaliy natijalar va ochiq tekshiruvlar](2026-12-20-dotnet-go-migratsiya.md)

## A. Tahlil va o‘lchov · 1–2-haftalar

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| A01 | 1 | DevOps | — | **Qurilmalar va tarmoq ro‘yxati.** 100 xona, 3 000 talaba va 100 o‘qituvchi kompyuteri, OS va tarmoq yo‘llari joyida tekshiriladi. Hub inventari va oflayn solishtirish laboratoriyada sinaldi. [Xona varag‘i](../../poc/migration-inventory.md#xonani-joyida-sanash) |
| A02 | 1 | Veb / ko‘chirish | A01 | **Electron ishlatilgan joylarni aniqlash.** Talaba va o‘qituvchi ilovalari, paketlar, yangilash va yig‘ish skriptlari ro‘yxati bor. |
| A03 | 1–2 | QA | A01 | **Amaldagi tezlikni o‘lchash.** Bir xonada tugma bosilishi, qabul tasdig‘i, bajarilish, video, CPU va RAM o‘lchandi. [Bitta talaba oynasida xabar va tasdiq vaqti](2026-12-20-dotnet-go-migratsiya.md#a03-xabar-talaba-oynasida-qachon-korinadi) |
| A04 | 1–2 | Go | A02 | **API va hodisalar formatini saqlash.** dbb4a09 uchun v1 javoblari, ruxsatlar, hodisalar va xatolar namunasi tasdiqlandi. [V1 marshrutlari va xonalar sinovi](2026-12-20-dotnet-go-migratsiya.md#a04-v1-marshrutlari-va-xonalar-royxati) · [Darsni boshlash va yakunlash](2026-12-20-dotnet-go-migratsiya.md#a04-darsni-boshlash-va-yakunlash) · [Talaba yordami](2026-12-20-dotnet-go-migratsiya.md#a04-talaba-yordami) · [Xonadagi kompyuterlar](2026-12-20-dotnet-go-migratsiya.md#a04-xonadagi-kompyuterlar) |
| A05 | 1–2 | .NET | A01 | **Ekran yozuvini dastlab o‘chirish.** Darsdan tashqari va oflayn holatda yozuv boshlanmaydi. [Eski mahalliy yozuvlarni tozalash sinovi](2026-12-20-dotnet-go-migratsiya.md#a05-talaba-kompyuteridagi-eski-arxiv) |
| A06 | 2 | QA | A02, A03, A05 | **24 ta kamchilikni ajratish.** 11 ta P1 va 13 ta P2 uchun mas’ul va sinovlar belgilandi. Xavfli amallar cheklangan. |

## B. Prototiplar · 3–5-haftalar

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| B01 | 3 | Go | A04 | **Yangi protokolni sinash.** Bitta xabarning saqlanishi, qabul tasdig‘i va bajarilishi bitta ID bilan kuzatiladi. [B01 laboratoriya natijalari](2026-12-20-dotnet-go-migratsiya.md#b01-go-orqali-dars-xabari) · [Ikki shlyuz va 3 000 ulanish](2026-12-20-dotnet-go-migratsiya.md#ikki-shlyuz-va-3-000-ta-sintetik-qurilma) · [100 xonaga bir vaqtda xabar](2026-12-20-dotnet-go-migratsiya.md#100-xonaga-bir-vaqtda-xabar) |
| B02 | 3–5 | Media | A03, A05 | **Mahalliy video prototipini tekshirish.** O‘qituvchi ruxsati bilan tasvir uzatiladi. Dasturda Electron va WebView2 ishlamaydi. [1 va 29 talabaning 720p/1080p namoyishiga kech qo‘shilishi](2026-12-20-dotnet-go-migratsiya.md#720p-va-1080p-da-darsga-kech-qoshilish) · [Katta tayanch kadrning tiklanishi](../../../native/media/README.md#kech-qoshilgan-talabaga-katta-kadr-yuborish) · [Enkoder va 1/30 oluvchi sinovi](2026-12-20-dotnet-go-migratsiya.md#b02-apparat-enkoderini-tanlash) · [Talaba oynasida yangi kadr](2026-12-20-dotnet-go-migratsiya.md#talaba-oynasida-yangi-kadr) |
| B03 | 3–4 | .NET | A02 | **Windows xizmatini solishtirish.** .NET 10 xizmatining odatiy va mos bo‘lsa Native AOT talqinida CPU va RAM o‘lchandi. |
| B04 | 3–5 | DevOps | A02 | **Oflayn o‘rnatishni sinash.** Setup.exe va MSI .NET o‘rnatilmagan Windows x64 tizimida ishlashi, yangilashda qurilma identifikatori saqlanishi kerak. [Talaba paketi sinovlari](2026-12-20-dotnet-go-migratsiya.md#b04-windows-talaba-paketi) · [Yangilanishdan keyin tiklash](2026-12-20-dotnet-go-migratsiya.md#b04-yangilanishdan-keyin-tiklash) · [Ikkala paketning imzo sinovi](2026-12-20-dotnet-go-migratsiya.md#b04-imzolangan-paketlarning-mahalliy-sinovi) |
| B05 | 3–5 | .NET | A01, A02 | **Linux va macOS prototipini tekshirish.** Mahalliy .NET oynasi Unix Go Helper bilan ishlaydi. Platforma farqlari qayd etildi. [Paket va platformalar](2026-12-20-dotnet-go-migratsiya.md#b05-unix-talaba-ilovasi) · [Hub hisobotining natijasi](2026-12-20-dotnet-go-migratsiya.md#b05-talabaga-hub-hisobotining-natijasini-korsatish) |
| B06 | 5 | QA | B01, B02, B03, B04, B05 | **Prototip bo‘yicha qaror ochiq.** C bosqichiga o‘tish uchun fizik Windows x64 qurilmasida video kechikishi, xizmatning CPU/RAM sarfi va imzolangan paketni oflayn o‘rnatish hamda avvalgi versiyaga qaytarish qabul qilinishi kerak. [Qolgan sinovlar](2026-12-20-dotnet-go-migratsiya.md#navbatdagi-qabul) |

## C. Go serveri · 6–10-haftalar

Egasining 2026-12-21 dagi qaroriga ko‘ra C bosqichi B06 qabulidan oldin boshlanadi. Fizik Windows sinovlari oxirida birga o‘tkaziladi, ungacha B06 ochiq qoladi. [C bosqichining amalga oshirish rejasi](2026-12-21-c-bosqichi-go-server.md)

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| C01 | 6 | Go | B06 | **Go API asosini yaratish.** v1 so‘rov va javoblari qayta sinovdan o‘tdi. Kirish huquqlari eski tizimga mos. 141 amalning rad etish javoblari NestJS bilan bir xil (535 solishtirish, 0 farq). Siqilgan yoki UTF-16 tana va yo‘l registri bo‘yicha farqlar qolgan. [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) · [Farqlar](2026-12-20-dotnet-go-migratsiya.md#c08-farqlar-jadvali) |
| C02 | 6–7 | DevOps | B06 | **PostgreSQL nusxasini tiklash.** Alohida muhitda zaxira tiklandi. Yozuvlar soni, ID va bog‘lanishlar solishtirildi. `restore-check` alohida bazaga tiklangan nusxada o‘tdi, bitta qator yo‘qolganda xato berdi. U kalitlar va indekslar sonini solishtiradi; kalit bo‘lmagan ustunlar va sequence’lar solishtirilmaydi. Haqiqiy zaxira fayli bilan sinalmagan. [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C03 | 7–8 | Go | C01, C02 | **Dars va xona amallarini ko‘chirish.** Eski dars buyrug‘i yangi darsga o‘tmaydi. O‘zgargan tanlov qayta tasdiqlanadi. Go dars va xona sinovlari o‘tdi (migratsiya to‘plami, §15.1 Go hubida 29/29). [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C04 | 7–8 | Go | C01, C02 | **Buyruq va outbox navbatini saqlash.** Bekor qilingan tranzaksiya xabar yubormaydi. Takroriy xabar bir marta bajariladi. Buyruq va outbox sinovlari Go hubida o‘tdi (`go-commands`, `go-workers`, `go test -race`). [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C05 | 8–9 | Go | C04 | **Ikki WSS shlyuzini ulash.** TCP 443 orqali xona signallari tarqaladi. Uzilib qaytilsa, tartib raqami tiklanadi. Ikki shlyuz va bitta TLS kirish nuqtasi (HAProxy, sinov porti; 443 emas) orqali tasdiqlanmagan xabar qayta yetkazildi. [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C06 | 8–10 | Go | C03, C04 | **Fayllar, siyosat va auditni ko‘chirish.** Fayl o‘z darsiga tegishli. Auditdagi kechikkan yozuvlar qayta tekshirildi. Fayl, siyosat va audit sinovlari o‘tdi. Kechikkan audit qatorini qayta yuborish kodi ko‘chirilgan, ammo Go’da uni tekshiradigan alohida test yo‘q. [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C07 | 8–10 | Veb / ko‘chirish | C01, C03 | **Panel va kengaytmalarni moslash.** React panel brauzerda ochiladi. Brauzer kengaytmalari yangi API bilan sinovdan o‘tdi. Companion va brauzer kengaytmasi kodi Go hubining siyosatini qo‘lladi (`go-extension-policy`, haqiqiy brauzersiz). Veb-panel brauzer sinovi 7/7, ammo quvvat, dasturlar va mesh yo‘llarini NestJS zaxirasi berdi. [Natijalar](2026-12-20-dotnet-go-migratsiya.md#c-go-serveri-nestjs-bilan-moslik-natijalari) |
| C08 | 10 | QA | C05, C06, C07 | **Eski va yangi API javoblarini solishtirish.** Eski mijozning v1 ssenariylari o‘tdi. Har bir amal uchun faqat bitta yozuvchi faol. §15.1, shartnoma va migratsiya ssenariylarida yiqilgani 0; NestJS’dan farqlar ro‘yxati bor. 9 ta MeshCentral amalining muvaffaqiyatli javobi yonma-yon solishtirilmagan. Fon ishchisining yagonaligi `go test` (`TestTwoInstancesRunEachWorkerOnce`) va `go-workers` bilan tekshirildi; `compose.go.yaml` da NestJS API ishlamaydi. [Mezon](2026-12-20-dotnet-go-migratsiya.md#c08-mezon) · [Farqlar](2026-12-20-dotnet-go-migratsiya.md#c08-farqlar-jadvali) |

## D. Yangi mijozlar · 11–15-haftalar

[D bosqichining amalga oshirish rejasi](2026-12-21-d-bosqichi-dotnet-mijozlar.md). Lokal qism `integration/migration` shoxida; [fizik Windows tekshiruvlari](../../poc/migration-d-windows.md) o‘tkazilmagan, shuning uchun D qatorlari ochiq.

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| D01 | 11–12 | .NET | C08, B03 | **Windows xizmatini tayyorlash.** C# xizmati qurilma holatini yetkazadi. Foydalanuvchi oynasi alohida sessiyada ishlaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#profil-xizmat-va-quvur-task-1-3) |
| D02 | 11–13 | .NET | C08, B01 | **Talaba uchun Win32 oynasi.** Talaba xabar, yordam va dars holatini ko‘radi. Ekranda ko‘rinish vaqti o‘lchanadi. [Fizik qatorlar](../../poc/migration-d-windows.md#talaba-oynasi-task-4) |
| D03 | 11–13 | .NET | C08 | **O‘qituvchi uchun WPF oynasi.** Xonalar, a’zolar va buyruq natijalari ishlaydi. Oyna ichida brauzer ishga tushmaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#oqituvchi-wpf-oynasi-task-8) |
| D04 | 11–14 | Media | C08, B02 | **Ekran namoyishini ulash.** O‘qituvchi tasdiqlagan namoyish to‘g‘ri xonaga yetadi. Eski oyna uni uzmaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#ekran-namoyishi-task-9) |
| D05 | 12–14 | .NET | D01, C05 | **Qayta ulanishda holatni tiklash.** Qayta urinishlar vaqt bo‘yicha tarqaladi. Eskirgan buyruqlar bajarilmaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#qayta-ulanish-task-10) |
| D06 | 13–14 | Veb / ko‘chirish | D02, C06 | **Topshiriq va fayl sinovi.** Yarim qolgan uzatish tiklanadi. Dars almashsa, eski topshiriq boshqa xonaga ketmaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#dars-fayllari-va-topshiriqlar-task-11) |
| D07 | 12–15 | .NET | B05, C08 | **Unix mijozlarini moslashtirish.** Qo‘llab-quvvatlanadigan Linux va macOS tizimlarida mavjud vazifalar ro‘yxati tekshirildi. [Windows qatori yo‘q; Linux va macOS E04 da](../../poc/migration-e-release.md#e04--platformalar-boyicha-reliz-sinovi) |
| D08 | 14–15 | DevOps | D01, D05 | **Windows xizmatini almashtirish.** Vazifalar mosligi tasdiqlangach Go Helper o‘rnini .NET egallaydi. Ikkalasi birga ishlamaydi. [Fizik qatorlar](../../poc/migration-d-windows.md#kuchli-bloklash-task-12) · [o‘tish](../../poc/migration-d-windows.md#yangilash-va-go-helperdan-otish-task-18) |
| D09 | 15 | QA | D02, D03, D04, D05, D06, D07, D08 | **Yangi ilovalarni birga sinash.** Darsga kirish, chiqish, ruxsatli yordam, xabar, fayl va namoyish sinovlari o‘tdi. [Lokal natija](2026-12-20-dotnet-go-migratsiya.md#d-yangi-mijozlar-birga-sinash-d09) · [Fizik qator](../../poc/migration-d-windows.md#birga-sinov-task-20-d09) |

## E. Reliz va migratsiya · 16–18-haftalar

E–H bosqichlarining amalga oshirish rejasi: [E–H bosqichlari](2026-12-21-e-h-bosqichlari.md). Mezonlar va darvozalar indeksi: [`migration-criteria.md`](../../poc/migration-criteria.md), [`migration-gates.md`](../../poc/migration-gates.md).

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| E01 | 16 | QA | D09, A06 | **Funksiyalar va kamchiliklarni tekshirish.** 11 ta P1 yopildi. Har bir P2 bo‘yicha tuzatish yoki tegishli funksiyani cheklash qarori bor. [Runbook](../../poc/migration-e-release.md#e01--funksiyalar-va-audit-kamchiliklari) |
| E02 | 16–17 | DevOps | D09, B04 | **Windows paketlarini imzolash.** Talaba va o‘qituvchi Setup.exe paketlari va tarqatish uchun MSI imzosi tekshirildi. [Qadamlar](../../../packaging/windows/teacher/README.md#skript-bilan-e02) |
| E03 | 16–17 | Veb / ko‘chirish | D09, C02 | **Ma’lumotlarni ko‘chirish.** Sinov nusxasida foydalanuvchi, qurilma, siyosat, fayl va audit yozuvlari yo‘qolmadi. [Runbook](../../poc/migration-e-release.md#e03--malumotlarni-kochirish) |
| E04 | 16–17 | .NET | D07, D09 | **Platformalar bo‘yicha reliz sinovi.** Windows hamda mavjud Linux va macOS profillarida o‘rnatish, yangilash va o‘chirish sinaldi. [Runbook](../../poc/migration-e-release.md#e04--platformalar-boyicha-reliz-sinovi) |
| E05 | 17–18 | DevOps | E02, E03, E04 | **Mahalliy relizga qaytishni sinash.** Yangi N talqinidan oldingi N−1 ga qaytildi. Electron qayta o‘rnatilmadi. Qurilma identifikatori saqlandi. [Runbook](../../poc/migration-e-release.md#e05--n1-ga-qaytish) |
| E06 | 17–18 | QA | E01, E03 | **Ruxsat va maxfiylikni tekshirish.** Begona xona, muddati tugagan dars va ruxsatsiz so‘rov rad etildi. Audit saqlandi. [Runbook](../../poc/migration-e-release.md#e06--ruxsat-va-maxfiylik) |
| E07 | 18 | QA | E05, E06 | **Yuk sinoviga ruxsat berish.** Imzolangan relizlar, migratsiya va qaytish dalillari bor. Ochiq P1 qolmadi. [S1 tartibi](../../poc/migration-e-release.md#s1--qoshma-sessiya-tartibi) · [Darvozalar](../../poc/migration-gates.md) |

## F. Yuk va tiklanish · 19–21-haftalar

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| F01 | 19 | QA | E07 | **30 ta haqiqiy PC bilan sinash.** Bitta to‘liq dars, agent sarfi va oxirgi tasdiq vaqti qayd etildi. |
| F02 | 19 | DevOps | F01 | **300 va 1 000 mijozga chiqish.** Har bosqichda baza navbati, band yadro, xotira va uzatish hajmi tekshirildi. |
| F03 | 20 | Go | F02 | **3 000 virtual mijozni sinash.** Haqiqiy PostgreSQL va alohida yuk manbai ishlatildi. 1, 2 va 4 shlyuz solishtirildi. |
| F04 | 20 | Media | F03 | **100 namoyishni sinash.** 100 o‘qituvchi va 3 000 oluvchida birinchi kadr, kechikish va tarmoq yuki qayd etildi. |
| F05 | 21 | DevOps | F04 | **Xizmat uzilishini sinash.** Shlyuz, baza va video tuguni uzilishi alohida sinaldi. Qaytganlar va qolganlar sanaldi. |
| F06 | 21 | QA | F05 | **8 soatlik sinov.** Tanlangan quvvatda mezonlar saqlandi. Xotira va navbat uzluksiz ortib bormadi. |
| F07 | 21 | DevOps | F06, E05 | **Kampusga chiqish qarori.** Oflayn nusxadan tiklash va N−1 ga qaytish sinaldi. Kerakli resurs va tarqatish rejasi tasdiqlandi. |

## G. Kampusga o‘tish · 22–26-haftalar

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| G01 | 22 | DevOps | F07 | **1 xona, jami 30 ta PC.** Bir ish kuni kuzatildi. Qabul, uzilish va yordam bo‘yicha dalillar bor. |
| G02 | 23 | .NET | G01 | **10 xona, jami 300 ta PC.** Har xil segmentlarda namoyish, yangilash va darslar almashishi bir ish kuni sinaldi. |
| G03 | 24 | QA | G02 | **30 xona, jami 900 ta PC.** Xona hisobotlari bir ish kuni tekshirildi. Xato manzil yoki takroriy bajarilish yo‘q. |
| G04 | 25 | DevOps | G03 | **60 xona, jami 1 800 ta PC.** Tarmoq, baza va RAM bir ish kuni tekshirildi. Bartaraf etilmagan jiddiy xato qolmadi. |
| G05 | 26 | QA | G04 | **100 xona, jami 3 000 ta PC.** Barcha xonalarda bir ish kuni o‘tdi. Kampusdagi 12 mezon uchun natija va dalil kiritildi. |

## H. Electronni chiqarish · 27–28-haftalar

| Kod | Hafta | Mas’ul | Oldingi vazifalar | Vazifa va qabul sharti |
| --- | --- | --- | --- | --- |
| H01 | 27 | Veb / ko‘chirish | G05 | **Eski o‘rnatishlarni tekshirish.** NetSchool bilan kelgan Electron jarayoni, yangilovchi yoki o‘rnatmasi qolmadi. |
| H02 | 27 | .NET | H01 | **Eski mijozlarni koddan chiqarish.** Talaba va o‘qituvchi Electron ilovalari, IPC va eski paket sozlamalari olib tashlandi. |
| H03 | 27–28 | DevOps | H02 | **Yig‘ish va CI yo‘llarini yangilash.** Electron paketlari va yig‘ish vositalariga havolalar qolmadi. Toza muhitda reliz yig‘ildi. |
| H04 | 27–28 | Go | G05, H01 | **Eski API zaruratini tekshirish.** v1 foydalanuvchilari qolmagani va N−1 mosligi tasdiqlanganda eski yo‘l o‘chiriladi. |
| H05 | 28 | QA | H03, H04 | **Yakuniy 18 mezonni tekshirish.** Har bir sinov uchun qiymat, reliz va dalil bor. Asosiy vazifalar yo‘qolmagan. |
| H06 | 28 | DevOps | H05 | **Xizmatni topshirish.** IT mas’uli paketlar, tiklash yo‘riqnomasi, tarmoq sxemasi va qabul bayonnomasini oldi. |

## Qabul mezonlari

Har bir natijaga reliz, sana, sinov sharoiti va bayonnoma biriktiriladi. Xabar vaqti o‘qituvchi tugmani bosganidan qurilmaning tasdig‘i hubga yetguncha o‘lchanadi. Har bir xona uchun p99, oxirgi javob va javobsiz qurilmalar soni ham yoziladi. Markaziy server sinovi 16 yadro va 32 GB RAM bilan o‘tkaziladi. LiveKit tugunlari alohida o‘lchanadi.

| Guruh | Ko‘rsatkich | Sinov sharti | Hisob | Yuqori chegara |
| --- | --- | --- | --- | --- |
| Kampus | Simli tarmoq | Xonadan serverga va ortga, video faol | p95 | 2 ms |
| Kampus | Bir xona xabari | 3 000 ta PC ulangan, 30 ta oluvchi | p95 | 50 ms |
| Kampus | 100 xona xabari | Barcha 3 000 ta oluvchi bir vaqtda | p95 | 250 ms |
| Kampus | Ekran namoyishi | Manbadagi o‘zgarishdan ekrandagi kadrgacha | p95 | 150 ms |
| Kampus | Bir xona qayta ulanishi | Tarmoq tiklanishidan holat moslashguncha | p95 | 2 s |
| Kampus | Kampus qayta ulanishi | 3 000 ta PC holati server bilan moslashguncha | p95 | 5 s |
| Kampus | Paket yo‘qolishi | To‘liq video yukida eng yomon xonadagi ulush | Ulush | 0.1 % |
| Kampus | Server CPU yuki | Har bir server p95 qiymatining eng kattasi | p95 | 70 % |
| Kampus | Server RAM sarfi | Har bir serverdagi eng yuqori bandlik | Maks. | 75 % |
| Kampus | Yo‘qolgan xabarlar | Sinov oxirida tasdiqsiz qolgan xabarlar | Jami | 0 ta |
| Kampus | Takroriy bajarish | Bitta buyruq ikkinchi bor bajarilgan holatlar | Jami | 0 ta |
| Kampus | Xona chegarasi | Boshqa xonaga yuborilgan buyruqlar | Jami | 0 ta |
| Migratsiya | Ishlayotgan jarayonlar | NetSchool tarkibidagi Electron yoki WebView2 jarayonlari | Jami | 0 ta |
| Migratsiya | Tarqatilgan paketlar | Electron yoki WebView2 qolgan NetSchool paketi yoki o‘rnatmasi | Jami | 0 ta |
| Migratsiya | Yig‘ish vositalari | Electron talab qiladigan faol paket yoki yig‘ish vositasi | Jami | 0 ta |
| Migratsiya | CI jarayoni | Electron talab qiladigan avtomatik sinov yoki reliz bosqichi | Jami | 0 ta |
| Migratsiya | API mosligi | Tasdiqlangan majburiy ssenariylardan o‘tmaganlari | Jami | 0 ta |
| Migratsiya | Ma’lumot saqlanishi | Ko‘chirishda yo‘qolgan yozuvlar yoki fayllar | Jami | 0 ta |

G bosqichida har kengayishdan so‘ng kamida bir ish kuni kuzatiladi. Xato amal yoki ma’lumot yo‘qolishi aniqlansa, tarqatish to‘xtatiladi. H05 da barcha 18 mezon alohida dalil bilan yopiladi.
