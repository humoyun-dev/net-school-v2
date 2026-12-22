# .NET va Go migratsiyasi · bajarilgan ishlar

[28 haftalik ish jadvali](2026-12-21-dotnet-go-ish-jadvali.md) A01–H06 vazifalari, ularning bog‘liqliklari va 18 ta qabul mezonini beradi. Quyida 2026-12-21 holatidagi bajarilgan tekshiruvlar keltirilgan.

Ish rejasi 2.0 dagi A02 va A04 uchun boshlang‘ich versiya `9e9137c`. PDFdagi `dbb4a09` dan keyin `0043_audit_recovery.sql` va `0044_lesson_recording_grants.sql` qo‘shilgan. 37 ta kontroller faylida HTTP usul dekoratorlari soni 140 dan 141 taga yetgan. Qo‘shilgan amal — `DELETE /api/v1/device/files/:fileId`. WebSocket, fon vazifalari va qo‘lda ro‘yxatga olingan yo‘llar bu hisobdan tashqarida.

## A02. Electron bog‘liqliklari

| Joy | Ko‘chirishda tekshiriladigan ish |
| --- | --- |
| `apps/companion` | `src/main`, `preload` va `renderer` talaba oynasi, ekran namoyishi va IPC uchun ishlaydi. `src/core` dagi dars holati va `src/cli` dagi ro‘yxatdan o‘tish xatti-harakatlari yangi mijozning sinovlari uchun asos. |
| `apps/desktop`, `apps/web/src/classroom/show-control.tsx`, `apps/web/src/desktop-bridge.d.ts` | O‘qituvchi oynasi, tray, oyna tanlash va panel bilan bog‘lanish. Brauzerda mustaqil ishlaydigan panelni ham sinash kerak. |
| `apps/companion/scripts/pack-{win,linux,mac}.mjs`, `pack-common.mjs` | Uch platforma uchun Electron fayllarini yig‘ish va ro‘yxatdan o‘tishda `ELECTRON_RUN_AS_NODE` ishlatish. Ikkala ilova Electron 45.2.1 ga bog‘langan. |
| `scripts/release.mjs`, `scripts/auto-update/`, `native/helper/internal/{install,session,update}` | ZIP va yangilanish paketi, Companion jarayonini ishga tushirish, relizni tanlash va qaytarish. |
| `apps/{companion,desktop}/e2e`, `tests/e2e/support/student.ts`, `tests/e2e/overlay.e2e.ts`, `vitest.config.ts`, `.github/workflows/ci.yml` | Haqiqiy Electron sinovlari va Companion yadrosini bevosita import qiluvchi ssenariylar. |
| `pnpm-lock.yaml`, `docs/poc/spikes/keyboard-hook` | Paketlar grafigi va alohida tarixiy tajriba. Faol yig‘ish va o‘rnatish yo‘llarini H bosqichida toza muhitda qayta tekshirish kerak. |

## A04. Birinchi v1 moslik sinovi

`GET /api/v1/healthz` uchun HTTP kodi va JSON tanasi [yetti namunada](../../../tests/migration/healthz.json) yozilgan. NestJS sinovi haqiqiy HTTPS orqali javob oladi. Go ishlovchisi PostgreSQL bilan shu qiymatlarni qaytaradi. .NET 10 mijozi xuddi shu javoblarni o‘qiydi va HTTP kodi bilan baza holati zid bo‘lsa xatolik beradi.

Baza uzilganda javob `503`, MeshCentral uzilib baza ishlaganda `200`. Kampusning oxirgi sinxronlashuvi 180 soniya oldin bo‘lsa `central: ok`, shu chegaradan bir millisekund o‘tsa `stale`. Bu kesim marshrutning HTTP kodi va tanasini qamraydi. Mustaqil Go serverining korrelyatsiya sarlavhasi va HTTP usullari quyida alohida tekshirilgan.

Repo ildizidan, `TEST_DATABASE_URL` alohida sinov PostgreSQL 17 bazasiga o‘rnatilgan holda:

```sh
pnpm exec vitest run --project unit apps/api/test/health.test.ts
(cd apps/hub-go && go test ./...)
dotnet run --file tests/migration/HealthContract.cs -- tests/migration/healthz.json
```

## Mahalliy sinov dalili

Boshlang‘ich versiya `9e9137c`, 2026-12-20/21. NestJS health sinovlari PGlite va alohida PostgreSQL 17 bazasida o‘tdi. Go 1.26 va .NET 10 bir xil yetti namunadan o‘tdi. Qo‘shimcha jonli tekshiruvda .NET mijozi vaqtinchalik sinov CA orqali Go ishlovchisiga HTTPS bilan ulanib, PostgreSQL ishlayotganini ko‘rdi. Windows paketi hali sinalmagan.

A05 uchun `apps/api/test/{recordings-admin,recordings-device}.test.ts` va `apps/companion/test/{recording,recorder-indicator}.test.ts` to‘plamlaridagi 74 ta test o‘tdi. Ekrandagi belgini haqiqiy darsda ko‘rish alohida qabul dalilini talab qiladi.

## A05. Talaba kompyuteridagi eski arxiv

Pilot Companion ro‘yxat ma’lumotini yoki SQLite keshini o‘qiy olmasa, avvalgi darslardan qolgan arxiv ham tozalanmay qolardi. O‘rnatilgan Windows ilovasi endi hubga ulanmasdan muddat va kvotani tekshiradi. Profil hamda unga tegishli doimiy D: diskdagi arxiv uchun jami 2 GiB chegara amal qiladi. D: mavjud bo‘lmasa, profil alohida tozalanadi. Keyingi soatlik tekshiruv D: dagi manzilni profildagi ko‘rsatkichdan qayta o‘qiydi.

Yozuvga oid beshta to‘plamda 73 ta test o‘tdi. Ishga tushish sinovi ro‘yxat ma’lumoti yo‘q, buzilgan yoki kesh ochilmaydigan holatlarda sakkiz kunlik sun’iy bo‘lak o‘chishini va yangi bo‘lak saqlanishini tekshirdi. C: dan D: ga nusxalash o‘rtasida uzilish berilganda navbatda yarim fayl ko‘rinmadi. Qayta urinishda 150 000 bayt to‘liq ko‘chdi. Nishonda nom band bo‘lsa, ikkala asl fayl ham saqlandi.

```sh
pnpm exec vitest run --project unit apps/companion/test/recording
```

Wine 10 muhitida Electron 45.2.1 tarkibidagi Windows x64 Node 24.22.1 bilan C: va D: ikkita alohida fayl tizimiga ulandi. Muddati o‘tgan ikki bo‘lak va kvotadan oshgan eng eski ikki bo‘lak o‘chirildi. Oltita boshqa fayl saqlandi. Alohida sinovda diskda joy band qilmaydigan 1,1 GB va 1,2 GB fayllarga 2 GiB chegara qo‘llandi. Faqat yangiroq 1,2 GB fayl qoldi. D: dagi foydalanuvchi papkasi yo‘qolganda C: dagi manba saqlandi. Papka qaytarilgach, 200 003 bayt to‘liq ko‘chdi.

Mahalliy PostgreSQL 17.12 bilan 194 fayldagi 2 474 ta unit test o‘tdi. Companion odatiy sozlamalarda yig‘ildi. Fizik Windows qurilmasida NTFS, darsdagi indikator va qayta ishga tushish hali alohida qabul qilinadi.

## A04. Sessiya va faol dars

`GET /api/v1/me` sessiyadagi foydalanuvchi, tashkilot, rollar va xonalarni qaytaradi. `GET /api/v1/rooms/{roomId}/lessons/active` uchun dars tugagach `200` va `{"lesson": null}` keladi. Sessiya yo‘q yoki bekor qilingan bo‘lsa `401 unauthenticated` qaytadi. Parolni almashtirishi kerak bo‘lgan o‘qituvchi profilini o‘qiy oladi, dars so‘rovida `403 password_change_required` oladi.

[Jonli sinov](../../../apps/api/test/migration/classroom.e2e.ts) ikkita maktab, xona a’zoliklari, haqiqiy login sessiyalari va sinov darslarini yaratadi. Go sinov klienti HTTP kodi, sarlavhalar va JSON tanasini tekshirish uchun namunalarni o‘qiydi. [.NET mijozi](../../../native/dotnet/NetSchool.Client/ClassroomClient.cs) xuddi shu NestJS hubidan profil va darsni o‘qiydi. Har biri 11 holatdan o‘tadi. Biriktirilmagan, boshqa maktabdagi va noma’lum xona uchun tashqi javob bir xil `403 scope_denied`; har bir rad etish auditda tegishli aktyor, tashkilot, xona va so‘rov identifikatori bilan tekshiriladi.

Repo ildizidan Go 1.26 va .NET 10 SDK bilan ishga tushiring. CI alohida PostgreSQL 17 bazasini ishlatadi. Lokal muhitda `TEST_DATABASE_URL` berilmasa, sinov PGlite yaratadi.

```sh
pnpm exec vitest run --project migration
```

2026-12-21 kuni bu sinov PostgreSQL 17 va PGlite bilan o‘tdi. .NET mijozida boshqa xonaning darsi, tugagan dars va `lesson` maydoni tushib qolgan javob ham alohida rad etildi.

Bu ikki himoyalangan marshrutga hozir NestJS xizmat qiladi. Go serveridagi sessiya, ruxsat tekshiruvi va o‘qish yo‘llari ko‘chirilgach, ayni ssenariylar yangi serverga ham qo‘llanadi.

## A04. V1 marshrutlari va xonalar ro‘yxati

Ikkita tarixiy hub o‘z commitidagi bog‘liqliklar va alohida PGlite bilan ishga tushirildi. Express ro‘yxatida `dbb4a09` uchun 140 ta, pilot `9e9137c` uchun 141 ta v1 HTTP usuli va yo‘li bor. Yagona qo‘shimcha — `DELETE /api/v1/device/files/:fileId`. [Pilot marshrutlari](../../../tests/migration/v1-routes.txt) va [moslik sinovi](../../../apps/api/test/migration/routes.e2e.ts) eski yo‘l yo‘qolsa yoki bir xil yo‘l ikki marta ro‘yxatga olinsa xato beradi. Yangi yo‘llarni qo‘shish mumkin. WebSocket va javob tanalari alohida sinaladi.

`GET /api/v1/sites` va `GET /api/v1/sites/:siteId/rooms` uchun ikkala tarixiy hubdan o‘nta HTTPS javobi olindi. Sinov UUIDlari nomlar bilan almashtirilgach, HTTP kodlari va JSON tanalari aynan mos keldi. O‘qituvchi boshqa binodagi nomdosh xonani o‘z IDsi bilan oldi. IT xodimi o‘z binosidagi qo‘shimcha xonani ham ko‘rdi. Sessiyasi bekor qilingan foydalanuvchiga `401`, paroli almashtirilishi kerak bo‘lgan foydalanuvchiga xona so‘rovida `403` qaytdi. Begona va mavjud bo‘lmagan bino bir xil `403 scope_denied` javobini berdi.

[Xonalar bo‘yicha 21 ssenariy](../../../apps/api/test/migration/room-directory.e2e.ts) har ikki tarixiy hubda uch yo‘l bilan bajarildi. Bevosita Nest HTTPS javobi, Go sinov mijozi va .NET mijozi bir xil natija berdi. Sinov nomlar tartibini, ichki tab va satr almashishini, `meshDomainId` ning uch ko‘rinishini, bo‘sh ro‘yxatlarni, aralash rollarni va qaysi rad javobi auditga yozilishini tekshiradi. Migratsiya shoxida shu to‘plam va sessiya/faol darsning 11 ssenariysi PGlite va PostgreSQL 17 da ikkitadan takrorlandi. TLS orqali PostgreSQL 17.12 ga ulangan mahalliy muhitda migratsiyaning barcha 17 testi o‘tdi. Bu sinovga HAProxy orqali Go shlyuzini almashtirish ham kirdi. Shu bazada 191 fayldagi 2 430 ta unit test o‘tdi, bittasi o‘tkazib yuborildi.

[Windows o‘qituvchi oynasi](../../../native/dotnet/NetSchool.Teacher/README.md) biriktirilgan xonalarni bino va xona nomi bilan ko‘rsatadi. Bir xil ko‘rinadigan nomlarga xona IDsi qo‘shiladi. Katalog muvaffaqiyatli o‘qilganidan keyin nomi topilmagan eski xona IDsi orqali ko‘rsatiladi. Katalogni yuklash uzilsa, qayta urinish mumkin. Namoyishni tasdiqlashda bino, xona va dars IDlari hamda oluvchilar soni qayta tekshiriladi.

## A04. Darsni boshlash va yakunlash

.NET o‘qituvchi mijozi `POST /api/v1/rooms/:roomId/lessons` orqali darsni boshlaydi va `POST /api/v1/lessons/:lessonId/end` orqali yakunlaydi. Boshlash so‘rovida ekran yozuvi uchun ruxsat berilmaydi. Qo‘lda yakunlash so‘rovi kompyuterlarni qayta yuklashni rejalashtirmaydi. [v1 mijoz amallari](../../../native/dotnet/NetSchool.Client/ClassroomLessons.cs)

2026-12-21 kuni `dbb4a09`, `9e9137c` va migratsiya shoxidagi haqiqiy NestJS hublari PGlite hamda TLS orqali PostgreSQL 17.12 bilan sinaldi. Har bir muhitda bevosita HTTPS, Go sinov mijozi va .NET mijozi 21 tadan javobni tekshirdi. Jami 18 ta testda 378 javob mos keldi. Xona a’zolari, rad javoblari, dars hodisalari va audit yozuvlari ham tekshirildi. Eski mijoz `{}` yuborgan bo‘lsa, yangi mijoz ayni kalit bilan takrorlaganda davomiylik maydonini tashlab ketadi. Standart 90 daqiqani so‘rovga yozib yuborish hubda boshqa so‘rov hisoblanadi. [Dars bo‘yicha moslik sinovi](../../../apps/api/test/migration/lesson-lifecycle.e2e.ts)

Go WSS sinovida .NET mijozi ro‘yxatdan o‘tgan bitta qurilma bilan dars ochdi. Qurilma xabarni oldi va Go hubiga ikkita tasdiq yubordi. O‘qituvchi mijozi muvaffaqiyatli yakunni o‘qidi, darsni yopdi va xona bo‘shaganini tekshirdi. Yopilgan darsga yangi xabar yuborilganda hub `409 conflict` qaytardi. [Dars va yetkazish sinovi](../../../apps/api/test/migration/go-native-message.e2e.ts)

Teacher 0.1.7 oynasida biriktirilgan bo‘sh xonada dars ochish va o‘qituvchining o‘z darsini tasdiq bilan yakunlash tugmalari bor. Uzilishdan keyingi urinish avvalgi kalitni saqlaydi. Oyna holatni hubdan qayta o‘qiydi. Ekransiz sinovlarda qurilmasiz dars, yo‘qolgan javob, xona yoki hisob almashishi va kompyuter soati hub soatidan oldinda bo‘lishi tekshirildi. TLS orqali PostgreSQL bilan 20 ta migratsiya testi va 2 430 ta unit test o‘tdi. Bitta unit test o‘tkazib yuborildi. [O‘qituvchi oynasi](../../../native/dotnet/NetSchool.Teacher/README.md)

## A04. Talaba yordami

Teacher 0.1.8 da «Darsni yangilash» tanlangan xonadagi ochiq yordam so‘rovlarini ko‘rsatadi. So‘rovni faqat darsni ochgan o‘qituvchi yopadi. Yopishdan avval ilova hisob, xona, dars va tanlangan so‘rovni qayta tekshiradi. Talaba eski so‘rovini qaytarib olib yangisini yuborsa, yangi so‘rov ochiq qoladi. [O‘qituvchi oynasi](../../../native/dotnet/NetSchool.Teacher/README.md)

Uchta NestJS talqini (`dbb4a09`, `9e9137c`, `e5d4a31`) PGlite va TLS orqali PostgreSQL 17.12 bilan sinaldi. Har bir muhitda bevosita HTTPS, Go va .NET mijozlarining 17 tadan javobi tekshirildi. Jami 306 javob mos keldi. Sinovga begona xona, bekor qilingan sessiya, eskirgan hodisa kursori va bir so‘rovni takror yopish ham kirdi. [API moslik sinovi](../../../apps/api/test/migration/help-requests.e2e.ts)

Pilot (`9e9137c`) va migratsiya shoxida alohida Linux Xvfb ekrani bilan bir xil sinov bajarildi. Talaba Electron oynasidan yordam so‘radi, uni qaytarib oldi va yangi so‘rov yubordi. 0.1.8 MSI ichidan chiqarilgan .NET mijoz kutubxonasi eski so‘rovni takror yopganda yangi ID saqlanib qoldi. Yangi so‘rov yopilgach, talaba oynasida yordam so‘rash tugmasi yana paydo bo‘ldi. MSI ichidagi 414 fayl asl publish bilan mos keldi. Ikki marta yig‘ilgan MSI va manifest baytma-bayt bir xil chiqdi. [Talaba oynasi sinovi](../../../apps/companion/e2e/native-help.load.ts) · [Windows paketini yig‘ish](../../../packaging/windows/teacher/README.md)

Paketdagi .NET mijoz bilan joriy hubda migratsiyaning 21 ta sinovi o‘tdi, shu jumladan Go shlyuzlari orasida HAProxy orqali qayta ulanish ham. Unit to‘plamida 2 473 ta test o‘tdi. Dastlab o‘tkazib yuborilgan macOS paket sinovi mahalliy yordamchi dastur bilan alohida o‘tkazildi va muvaffaqiyatli yakunlandi.

Wine 10 x64 da paketdagi WPF kirish oynasi o‘zbekcha ko‘rindi. Kirish vaqtida Wine/Rosetta TLS ulanishini yakunlay olmadi. Sinov hubiga HTTP so‘rov yetib bormadi. Fizik Windows x64 da tizimga kirish, talabaning so‘rovini ro‘yxatdan tanlash va yopish ochiq qabul sinovi bo‘lib qoladi.

Go va .NET 10 SDK bilan API sinovini ishga tushiring. Talaba oynasi uchun alohida Linux Xvfb muhiti va oddiy foydalanuvchi kerak.

```sh
pnpm exec vitest run --project migration apps/api/test/migration/help-requests.e2e.ts
NETSCHOOL_COMPANION_TEST_BUILD=1 pnpm --filter @netschool/companion build
NETSCHOOL_A03_XVFB=1 NETSCHOOL_A04_NATIVE_HELP=1 xvfb-run -a pnpm exec vitest run --project classroom-lab apps/companion/e2e/native-help.load.ts
```

## A04. Xonadagi kompyuterlar

Teacher 0.1.9 tanlangan xonaga biriktirilgan kompyuterlarni faol dars bo‘lmaganda ham ko‘rsatadi. «Darsni yangilash» ro‘yxatni qayta oladi. Har bir qatorda Companion’ning oxirgi aloqa holati va MeshAgent holati alohida ko‘rinadi. Masalan, Companion aloqada bo‘lsa ham MeshAgent «bog‘lanmagan» bo‘lishi mumkin. Nomlar takrorlansa, o‘qituvchi qurilmalarni ID orqali ajrata oladi. [O‘qituvchi oynasi](../../../native/dotnet/NetSchool.Teacher/README.md)

`GET /api/v1/rooms/{roomId}/devices` marshruti uchta NestJS versiyasida (`dbb4a09`, `9e9137c`, `5125c69`) PGlite va PostgreSQL 17.12 bilan tekshirildi. Har muhitda HTTPS, .NET va Go mijozlarining 11 tadan javobi mos keldi (jami 198). Sinov 30 soniyalik aloqa chegarasi, MeshAgent’ning to‘rt holati, bo‘sh xona, boshqa filial, bekor qilingan sessiya va hisobdan chiqarilgan qurilmani qamraydi. [V1 moslik sinovi](../../../apps/api/test/migration/room-devices.e2e.ts)

Joriy hubda ham, ikkala tarixiy versiyada ham o‘sha versiyaning Companion dasturi ro‘yxatdan o‘tib, imzolangan aloqa xabarini yubordi. Ro‘yxatni 0.1.9 MSI ichidagi .NET mijoz o‘qidi. Administrator kompyuterni boshqa xonaga ko‘chirgach, avvalgi xonaning ro‘yxati bo‘shadi. Yangi xonaga biriktirilgan o‘qituvchi o‘sha qurilma ID sini ko‘rdi, avvalgi o‘qituvchining yangi xonaga so‘rovi 403 qaytardi. [Ro‘yxatdan o‘tish va xona almashishi](../../../apps/api/test/migration/room-roster-live.e2e.ts)

Windows x64 uchun imzosiz 0.1.9 laboratoriya paketidagi 414 ta fayl asl publish bilan solishtirildi. Ikki yig‘ilishda MSI va manifest bir xil chiqdi, Setup ichidagi MSI xeshi ham mos keldi. MSI dan chiqarilgan mijoz kutubxonasi bilan migratsiyaning 26 ta sinovi o‘tdi. [Paketni yig‘ish](../../../packaging/windows/teacher/README.md)

Wine 10 va Xvfb da WPF oynasiga to‘rtta sun’iy qurilma javobi berildi. Oynadagi nomlar va ikkala aloqa ustuni tekshirildi. Bo‘sh javob eski qatorlarni olib tashladi. Jismoniy Windows x64 da o‘qituvchi hisobi bilan kirib, xonalar orasida o‘tish qabul sinovida tekshiriladi.

Wine 10 da 0.1.8 ustidan 0.1.9 o‘rnatildi. Eski MSI ni yangisi ustidan o‘rnatish 1603 kodi bilan rad etildi. 0.1.9 olib tashlangach, aynan avvalgi MSI 414 ta faylni va yorliqni tikladi. Yakuniy olib tashlashda foydalanuvchining boshqa fayli va registr qiymati saqlandi. Wine dasturlar ro‘yxati yozuvini HKLM64 ga joyladi. Tiklash paytida faol bo‘lmagan mahsulot registratsiyasini alohida o‘qish tekshiruvlaridan biri Rosetta’da uzildi. Windows’dagi HKCU qaydi va imzolangan oflayn o‘rnatish ochiq qoladi.

## A04. Joriy foydalanuvchi profili

Go hubi `GET /api/v1/me` ni NestJS sessiyasi orqali beradi. Ikkala server bir xil profil, rollar va xona a’zoliklarini qaytaradi. ETag, `304`, HEAD, `401`, korrelyatsiya ID va `Cache-Control: no-store` javoblari ham mos keldi. Rol yoki xona o‘zgarsa, ETag almashadi. Sessiyani yangilash 60 soniyalik chegarada, 2 soatlik harakatsizlikda, 12 soatlik muddatda va o‘chirilgan hisobda NestJS bilan bir xil ishlaydi. NestJS `/me` javobiga ham `no-store` qo‘shildi, profil brauzer keshida qolmaydi. [Moslik sinovi](../../../apps/api/test/migration/go-profile.e2e.ts) · [.NET mijozi](../../../apps/api/test/migration/go-profile-client.e2e.ts)

## A01 va A03. Inventar va amaldagi tezlik

[Inventar hisoboti](../../poc/migration-inventory.md) faqat o‘qish tranzaksiyasida ishlaydi. 2026-12-21 kuni Mac pilot hubida bitta bino va bitta sinov xonasida ikkita Windows qurilmasi ro‘yxatda edi. Birining heartbeat’i yangi, ikkinchisiniki eski edi. Jismoniy joylashuv, o‘qituvchi ish joylari va tarmoq topologiyasi kampusda tekshiriladi.

PostgreSQL 17.12 laboratoriyasida 2 tashkilot, 4 bino va 100 xonaga 30 tadan sun’iy talaba qurilmasi kiritildi. Faqat o‘qish huquqidagi rol bilan bino, xona, OS va platforma kesimlarining har biri 3 000 tani berdi. Eski hisobotning 1 204 qatori dastlabki 12 ustun bo‘yicha mos keldi. Yangi 1 500 qator OS versiyasi, arxitektura va grafik sessiyani birga ko‘rsatdi.

[Xona varag‘i](../../poc/migration-inventory.md#xonani-joyida-sanash) shu eksportdan 100 qator yaratdi. Har biriga 30 ta talaba, bitta o‘qituvchi PC va sinov tarmoq yo‘li kiritilganda 100 ta xona soni mos keldi. Ikkinchi sinovda ikki xonada son farqi, ikkitasida chala ma’lumot va hubda yo‘q bitta qo‘shimcha xona aniqlandi. Fizik xatlov ochiq.

[Mahalliy yuk sinovi](../../../apps/api/load/classroom.load.ts) alohida PostgreSQL 17 bazasiga ulangan NestJS hubi va 30 ta Companion yadrosida o‘tdi. Har biriga 20 tadan xabar yetdi. 600 ta tasdiqdan yo‘qolgani 0, sinov oynasi chaqiruvlarida takror 0. O‘qituvchi so‘rovi boshlanishidan hubdagi qabul tasdig‘igacha p95 **441 ms**, p99 **645 ms**, eng kech javob **669 ms**. Sintetik miniatura oqimida 30 ta mijoz ko‘rindi. Sinov Windows oynasining haqiqiy chizilish vaqtini o‘lchamaydi.

```sh
pnpm exec vitest run --project load apps/api/load/classroom.load.ts -t '30 computers'
```

Bu buyruq uchun `TEST_DATABASE_URL` alohida PostgreSQL bazasiga ishora qilishi kerak. Kampusning 50 ms talabi 3 000 ta ulangan qurilma va bir xonadagi 30 ta oluvchi bilan o‘lchanadi.

### A03. Xabar talaba oynasida qachon ko‘rinadi?

Pilot `9e9137c` da xabar sahifasining yuklanishi to‘xtatib turildi. Oyna bo‘sh turganida ham hub `succeeded` yozdi. Tuzatilgan Companion avval `acknowledged` yuboradi. Oyna yuklangach, talaba oynasining o‘zi tegishli matn joylanganini ikki animatsiya kadridan keyin tasdiqlaydi. Shundan keyin hubga `succeeded` yuboriladi. Sahifa yuklanmasa, natija `failed/error`. [Qayta tekshirish sinovi](../../../apps/companion/e2e/companion.e2e.ts)

Linux ARM64 laboratoriyasida haqiqiy React panelidan bitta Electron 45.2.1 talabaga to‘rt marta 20 tadan xabar yuborildi. Xvfb konteyneriga 4 CPU va 3 GiB xotira ajratildi. 80 ta xabarning har biriga bitta buyruq, bitta talaba oynasi va bitta yakuniy natija to‘g‘ri keldi. Jadvaldagi p95 — panel tugmasidagi dasturiy `click` hodisasidan boshlab o‘lchangan yuqori vaqt chegaralarining 95-persentili. Pilot ikkala yurishda ham `9e9137c`. Birinchi tuzatilgan yig‘ma kadr tasdig‘ini, yakuniy `fa73e9e` esa chiqish paytida natijani saqlash va xabar muddatini tekshirishni ham qamraydi. [80 ta o‘lchov](../../poc/results/a03-xabar-2026-12-21.csv)

| Panel tugmasidan boshlab, p95 | Pilot 1 | Tuzatilgan 1 | Pilot 2 | Yakuniy |
| --- | ---: | ---: | ---: | ---: |
| Hubda qabul tasdig‘i saqlanishi | 151,7 ms | 120,1 ms | 147,2 ms | 119,0 ms |
| Matn talaba sahifasiga joylanishi | 178,0 ms | 153,2 ms | 174,2 ms | 162,5 ms |
| Matnli ko‘rinadigan oynada ikkinchi animatsiya kadri | 204,9 ms | 186,1 ms | 206,6 ms | 195,6 ms |
| Hubda yakuniy natija saqlanishi | 162,3 ms | 199,8 ms | 158,4 ms | 207,2 ms |

Pilotda 40 holatning barchasida yakuniy natija matndan oldin, tuzatilgan ikkala yig‘mada 40 holatning barchasida matndan keyin saqlandi. Eng sekin kadr jadvaldagi ustunlar tartibida 225,1 / 343,1 / 229,4 / 226,4 ms bo‘ldi. PostgreSQL 17 dagi tasdiqlar 10 ms tanaffus bilan so‘raldi. Yakuniy yig‘mada 18 holatda yakuniy tasdiq va ikkinchi kadrning vaqt oraliqlari ustma-ust tushdi, ikkitasida tasdiq keyin saqlandi. Monitor piksellarining yangilanishi va 30 ta fizik PC hali alohida o‘lchanadi.

Teacher 0.1.7 MSI ichidagi `NetSchool.Client.dll` ikkala hubga bir xil kalit bilan ikki marta xabar yubordi va muvaffaqiyatli natijani o‘qidi. Har ikki talqinda bittadan oyna ochildi. Alohida Xvfb sinovida shu oyna tasviridan ikkita harf va o‘rtadagi bo‘shliq tekshirildi. [Aralash versiyalar sinovi](../../../apps/companion/e2e/native-teacher.load.ts)

`b3d1ee6` talqinida talaba oynasi xabar chizilishidan oldin odatiy tartibda yopildi. Companion `failed/error` natijasini SQLite keshida saqladi. Qayta ishga tushgach ayni natijani hubga yubordi va keyingi buyruqni bajardi. Birinchi xabar oynasi qayta ochilmadi. Yakuniy yig‘mada 30 ta sintetik talaba uchun 20 ta xabarning 600 ta qabul tasdig‘i ham yetib keldi.

Takrorlash uchun Linux muhitida oddiy foydalanuvchi, Playwright Chromium, Electron, Xvfb, OpenSSL va NSS `certutil` kerak. `TEST_DATABASE_URL` ni alohida sinov PostgreSQL bazasiga yo‘naltiring. Sinov vaqtinchalik CA ni faqat o‘z Chromium profiliga kiritadi. Tarixiy pilotni o‘lchashda sinov yordamchisiga vaqtinchalik sertifikatni qabul qilish qo‘shildi. Hub, panel va talaba ilovasi pilot kodidan yig‘ildi. [O‘lchash kodi](../../../apps/companion/e2e/message-latency.load.ts)

```sh
NETSCHOOL_A03_XVFB=1 NETSCHOOL_A03_VISIBLE=1 xvfb-run -a pnpm test:load:classroom-ui
```

Shu buyruqqa `NETSCHOOL_A03_NATIVE_TEACHER=1` qo‘shilsa, .NET 10 SDK bilan o‘qituvchi mijozining sinovi ham bajariladi. Har bir o‘lchovning quyi va yuqori chegaralari `A03_MESSAGE_LATENCY` satrida chiqadi.

## A04 va B01. Xabar, tasdiq va hodisalar

[.NET mijozi](../../../native/dotnet/NetSchool.Client/ClassroomMessages.cs) darsga matnli xabar yuboradi va natijani buyruq IDsi bilan o‘qiydi. Bitta yuborishga bitta `Idempotency-Key` beriladi. Ikki talaba qurilmasi bilan [moslik sinovi](../../../apps/api/test/migration/message.e2e.ts) birining muvaffaqiyati, ikkinchisining xatosi, yakuniy tasdiqni takrorlash va boshqa xonadan murojaatni qamraydi. Go va .NET mijozlari kursordan so‘ng bir xil yettita hodisani ko‘rdi. Yangilangan kursordan so‘ralganda ro‘yxat bo‘sh qaytdi. PostgreSQL 17 va PGlite sinovlarida bu marshrutlarga NestJS xizmat qildi.

## B01. Go orqali dars xabari

2026-12-21, `002810b`, PostgreSQL 17.12. .NET 10 o‘qituvchi mijozi faol darsga xabar yubordi. NestJS o‘qituvchining ruxsatini tekshirib xabarni saqladi. Go hubi matnni WSS orqali yetkazdi va qurilmadan imzolangan HTTPS tasdiqlarini saqladi. .NET mijozi o‘sha buyruq ID si bilan yakuniy natijani o‘qidi. O‘qituvchi bir xil so‘rovni takrorlaganda qurilma bitta kadr oldi. [Sinov](../../../apps/api/test/migration/go-native-message.e2e.ts)

Tasdiqdan oldin uzilgan qurilma qayta ulanganda avvalgi ID ni oldi. Boshqa xonaga, almashtirilgan kalitga va darsdan chiqarilgan qurilmaga navbatdagi matn yetkazilmadi. Bekor qilingan tranzaksiya xabar yoki hodisa qoldirmadi. PostgreSQL uyg‘otish ishorasi o‘chirilganda hub commit qilingan xabarni davriy tekshiruvda topdi. [Qayta ulanish sinovi](../../../apps/api/test/migration/go-messages.e2e.ts) · [Tranzaksiya va tiklanish sinovi](../../../apps/api/test/migration/go-message-recovery.e2e.ts)

Bitta Mac’da bitta Go hub, NestJS, Docker’dagi PostgreSQL va 30 sintetik WSS qurilmasi ishladi. Har bir o‘lchovda 20 ta xabar berildi. Vaqt o‘qituvchi so‘rovini yuborishdan Go tasdiq uchun bazaga yozgan vaqtgacha hisoblandi. Har uch o‘lchovda ham 600 ta yakuniy natija saqlandi va har bir qurilma 20 ta kadr oldi. [Yuk sinovi](../../../apps/api/load/go-message.load.ts)

| O‘lchov | Tasdiqlar | p95 | p99 | Eng kech tasdiq |
| --- | --- | --- | --- | --- |
| 1 | 600 / 600 | 135 ms | 156 ms | 196 ms |
| 2 | 600 / 600 | 133 ms | 154 ms | 196 ms |
| 3 | 600 / 600 | 131 ms | 149 ms | 188 ms |

Go 1.26.12 uchun `go vet` va `go test -race` o‘tdi. Migratsiyaning 7 faylidagi 9 ta test, TypeScript, Biome va imkoniyatlar jadvali tekshiruvi o‘tdi. PostgreSQL bilan umumiy unit to‘plamida uchta ishchi ishlatildi, 2 430 ta test o‘tdi, bittasi o‘tkazib yuborildi. Dastlab yuqori parallellikda MeshAgent faylidagi uchta sinov xato berdi. Fayl alohida qayta bajarilganda 12/12 o‘tdi.

### Ikki shlyuz va 3 000 ta sintetik qurilma

Apple M2 Pro (12 yadro, 32 GB) da NestJS, ikkita Go jarayoni va 3 000 ta alohida kalitli WSS mijozi ishladi. Har shlyuzga 1 500 ta mijoz ulandi. 30 ta oluvchi faol sinfda xabar va tasdiq almashdi. Boshqa xonadagi 2 970 ta mijoz imzolangan WSS ulanishini ochiq saqladi. Video va barcha qurilmalarning davriy heartbeat trafigi bu yuklamaga kirmadi. O‘qituvchi avval 20 ta sinf xabari, shlyuzlardan biri to‘xtatilganda bitta va uzilgan yarmi qaytgach yana 20 ta yubordi. [Yuk sinovi](../../../apps/api/load/go-two-gateways.load.ts)

PostgreSQL 17.12 ikki usulda ishga tushirildi. Docker ichidagi baza vaqtinchalik xotirada, macOS jarayoni esa mahalliy diskda ishladi. Ikkalasida ham `fsync`, `synchronous_commit` va `full_page_writes` yoqilgan edi. Jadval har muhitdagi uch yurishning eng kichik va eng katta qiymatlarini ko‘rsatadi.

| O‘lchov, ms | PostgreSQL Docker ichida | PostgreSQL macOS jarayonida |
| --- | ---: | ---: |
| Ikki shlyuzda xabar → bazadagi ACK vaqti, p95 | 83–89 | 25–45 |
| Ikki shlyuzda xabar → bazadagi ACK vaqti, p99 | 94–107 | 46–54 |
| Ikki shlyuzda xabar → HTTP 204 javobi, p95 | 112–122 | 34–64 |
| Uzilish paytidagi xabar → bazadagi ACK vaqti, p95 | 2 202–2 326 | 1 069–1 105 |
| 1 500 ta mijozning WSS qayta ulanishi, p95 | 2 406–2 535 | 1 221–1 250 |
| 3 000 mijoz bitta shlyuzga yig‘ilganda xabar → bazadagi ACK vaqti, p95 | 106–149 | 27–28 |

Har yurishda 1 230 ta kadr, shuncha qabul tasdig‘i va muvaffaqiyatli yakun qayd etildi. Olti yurishdagi 7 380 ta kadr orasida yo‘qolgan, takroriy yoki begona qurilmaga borgan kadrlar soni 0. Ikki shlyuzdagi barqaror yukda 50 ms mezoni bazada saqlangan tasdiq vaqti bo‘yicha macOS sinovida bajarildi. Docker natijasi chegaradan yuqori. HTTP 204 vaqti tranzaksiya tugab, javob sinov mijoziga qaytishini ham qamraydi. [Olti yurishning to‘liq natijalari](../../poc/results/b01-ikki-shlyuz-2026-12-21.json)

Bitta shlyuzdagi PG ulanishlari chegarasi 16. Bo‘sh ulanishlar chegarasi 8 dan 16 ga ko‘tarilganda mos Docker sinovida butun sinov bazasiga ochilgan jami PG sessiyalari 1 362 tadan 44 taga tushdi. Xona xabarlari orasida shlyuz endi oldingi ulanishlarni qayta ishlatadi.

Alohida sinovda HAProxy 3.5.0 ortidagi mijoz bitta TLS manziliga qaytib, tasdiqsiz xabarni avvalgi buyruq ID si va tartib raqami bilan oldi. Boshqa sinovlar bir xil kalit bilan ikki faol ulanishni rad etishni, kalit yangilanishini va faqat PostgreSQL nazorat ulanishi uzilganda egani almashtirishni tekshirdi. [Umumiy manzil sinovi](../../../apps/api/test/migration/go-ingress.e2e.ts) · [Sessiya va takroriy tasdiq sinovlari](../../../apps/api/test/migration/go-two-gateways.e2e.ts)

`f5e11dd` holatida migratsiyaning 13 ta testi o‘tdi. Unit to‘plamida 191 ta fayldan 2 430 ta test o‘tdi, bittasi o‘tkazib yuborildi. Go uchun `go vet` va `go test -race`, TypeScript, Biome va imkoniyatlar jadvali tekshiruvlari ham o‘tdi.

3 000 mijozli sinov ikkita shlyuz manzilini bevosita ishlatadi. Vaqt o‘qituvchining HTTP so‘rovidan olinadi. WSS qayta ulanishi to‘liq qurilma holati sinxronlanganini bildirmaydi. F03 da alohida yuk manbai va 1/2/4 shlyuzli topologiyalar, B06 da haqiqiy Windows x64 oynasi, video va o‘rnatish natijalari talab qilinadi. [Mahalliy ishga tushirish](../../../apps/hub-go/README.md)

### 100 xonaga bir vaqtda xabar

Har bir xonada odatiy o‘qituvchi sessiyasi orqali alohida dars ochildi. 100 o‘qituvchi bir vaqtda 100 xil matn yubordi. Har bir xonaning 30 ta qurilmasi ikki Go shlyuziga teng taqsimlandi. Qurilma o‘z darsi, nishon ID si, matni va muddatini tekshirishi bilan imzolangan qabul tasdig‘ini yubordi. Keyin yakuniy tasdiqni yubordi. Sinov HTTP 202 dagi nishonlarni, WSS kadrlarini va bazadagi har ikkala tasdiqni qurilma bo‘yicha solishtirdi. [Sinovni ishga tushirish](../../../apps/hub-go/README.md#bir-vaqtda-100-xonaga-xabar)

M2 Pro (12 yadro, 32 GB) da PostgreSQL 17.12 mahalliy diskda `fsync`, `synchronous_commit`, `full_page_writes` va tekshirilgan TLS bilan ishladi. Ikki Go jarayoni alohida, NestJS va sintetik mijozlar bitta Node jarayonida ishladi. Qurilmalar WSS ulanishini oldindan ochdi. Qurilmalarning davriy heartbeat trafigi, videoyuk va ekran chizish o‘lchovga kirmadi.

Vaqt har bir o‘qituvchining HTTPS so‘rovi boshlanishidan hisoblanadi. `acknowledged_at` — Go qurilmani tekshirib, tasdiq tranzaksiyasini boshlash oldidan olgan va muvaffaqiyatli saqlagan vaqt. HTTP 204 o‘lchovi commit va mijozga javob qaytishini ham qamraydi. Har xona va kampus uchun p95 va p99 oluvchilar vaqtlarini saralab hisoblanadi.

Go nishon holatini o‘zgartirish va tasdiq yozuvini kiritishni bitta SQL so‘roviga birlashtirdi. Nishon navbatdan chiqqanda xabarnoma yuboriladi. Qabul qilingan xabarga keyin kelgan yakuniy tasdiq navbatdagi xabar uchun yana ishora yubormaydi. Alohida WSS sinovida birinchi xabarning tasdig‘i ikkinchisini uyg‘otdi. Tasdiq yoki outbox yozuvi rad etilgan holatlarda tranzaksiya to‘liq qaytarildi.

Quyidagi oraliqlar har bir versiyaning beshta yurishidan olindi. O‘nta yurishda 30 000 ta kadr, 30 000 ta qabul va 30 000 ta yakuniy tasdiq mos keldi. Javobsiz qurilma, takroriy kadr va boshqa xonaga yetkazilgan xabarlar soni 0. **100 xonada p95 ≤ 250 ms talabi bajarilmadi.** [Kampus va har bir xonaning p95, p99, eng kech javobi va sanog‘i (CSV)](../../poc/results/b01-kampus-xabarlari-2026-12-21.csv)

| Yuborishdan boshlab, ms | `20d2562` | Tuzatish bilan |
| --- | ---: | ---: |
| O‘qituvchi HTTP 202 oldi, p95 | 1 547–3 113 | 1 410–3 226 |
| Qurilma WSS kadrini oldi, p95 | 2 872–3 383 | 2 438–3 231 |
| Bazada saqlangan qabul tasdig‘i, p95 | 3 364–3 836 | 2 812–3 322 |
| Bazada saqlangan qabul tasdig‘i, p99 | 3 525–4 075 | 2 879–3 450 |
| Beshta yurishdagi eng kech qabul tasdig‘i | 4 409 | 3 524 |
| Qurilma qabul uchun HTTP 204 oldi, p95 | 3 444–4 124 | 2 839–3 643 |

CSV’dagi 1–10-yurishlar beshta juft o‘lchov, 11 va 12 esa yangi kodning 2 va 10 xonali tekshiruvi. Bu ikki kichik sinovda jami 60 va 300 ta qurilma qatnashdi, qabul tasdig‘i p95 mos ravishda 84 va 398 ms bo‘ldi. CSV’dagi `room` xona tartib raqami, `fleet` qatori butun kampus natijasi.

`pg_stat_statements` hisobida nishonni yangilash va tasdiqni saqlash uchun 100 xonali yurishdagi 12 000 SQL chaqiruvi 6 000 taga tushdi. Navbat boshini o‘qish 9 000–9 079 tadan 6 000 taga tushdi. Hodisa va outbox yozuvchi so‘rov har safar 9 000 marta bajarildi. Bunda to‘liq taqqoslanadigan beshta eski va to‘rtta yangi hisob ishlatildi. Oxirgi yangi yurish davomida PostgreSQL so‘rovlar statistikasidan yozuvlar chiqargani uchun uning SQL farqi hisobga olinmadi.

Oxirgi juftlikda o‘qituvchi yuborishidan Nest buyruqqa `issued_at` qo‘yishigacha p95 eski kodda 2 203 ms, yangi kodda 2 094 ms bo‘ldi. Nest bu vaqtni qurilma imkoniyatlarini tekshirish va buyruqni saqlashdan oldin belgilaydi. `issued_at` dan Go tasdiq vaqtigacha p95 mos ravishda 1 348 va 854 ms bo‘ldi. Birinchi ko‘rsatkich 100 ta buyruqdan, ikkinchisi 3 000 ta tasdiqdan hisoblangan.

CSV’dagi 13–16-yurishlar yuk manbai ta’sirini tekshiradi. 13 va 16 da NestJS mijozlar bilan bitta jarayonda ishladi. 14 va 15 da faqat o‘qituvchining o‘lchanayotgan HTTPS so‘rovlari alohida Node jarayonidagi ayni NestJS ilovasiga yo‘naltirildi. Unda o‘zining 10 ulanishli PostgreSQL puli bor edi. Darslar, sessiyalar, sertifikat, qurilmalar, sinov kodi va hub versiyasi bir xil edi.

| Yangi kodda p95, ms | Bitta Node jarayoni | Alohida o‘qituvchi API jarayoni |
| --- | ---: | ---: |
| O‘qituvchi HTTP 202 oldi | 1 578 / 2 848 | 1 065 / 1 333 |
| Qurilma WSS kadrini oldi | 2 541 / 3 024 | 1 859 / 1 826 |
| Bazada saqlangan qabul tasdig‘i | 3 475 / 3 155 | 3 405 / 3 560 |

To‘rtta yurishda ham 3 000 tadan kadr va ikkala tasdiq to‘liq yetdi. API ajratilganda kadr ertaroq yetib bordi, qabul tasdig‘i p95 izchil yaxshilanmadi. Ikki jarayon hamon bitta Mac resurslarini bo‘lishdi. F03 uchun alohida yuk mashinasida yuboruvchi, shlyuz va bazani mustaqil o‘lchash kerak.

Shlyuz uzilishi alohida tekshirildi. 3 000 WSS mijozidan 1 500 tasi qolgan shlyuzga qaytdi, qayta ulanish p95 1 364 ms bo‘ldi. Faol bitta xonada ikki shlyuz ishlaganda qabul tasdig‘i p95 27 ms, uzilish paytida 1 232 ms, qayta ulangach 32 ms bo‘ldi. 1 230 ta kadrning barchasi aniq bir martadan yetdi. HAProxy orqali qayta ulanish, .NET mijozlari va Go shlyuzlari bilan migratsiyaning 22 ta testi ham o‘tdi.

## A06. Auditdan qolgan ishlar

[24 bandli jadval](2026-12-21-migratsiya-audit-dalillari.md) 11 ta P1 va 13 ta P2 bo‘yicha mas’ul rolni, avvalgi regressiya sinovini va yangi tizimda talab qilinadigan dalilni ko‘rsatadi. E01 da har bir P1 uchun yangi relizdagi natija tekshiriladi.

## Go va Windows prototiplari

- [Mustaqil Go hubi](../../../apps/hub-go/README.md) TLS orqali sog‘liq holatini beradi. PostgreSQL uzilganda `503`, qaytganda `200` berdi. GET va HEAD, ETag, korrelyatsiya identifikatori va tanasiz boshqa HTTP usullarining javoblari NestJS bilan solishtirildi. O‘qituvchi sessiyasi va darsni boshqarish marshrutlariga NestJS xizmat qiladi.
- [B04 profil tekshiruvi](../../../native/dotnet/NetSchool.Setup.Preflight/README.md) eski Companion profilini va qurilma ID sini o‘rnatishdan avval taniydi. Imtiyozsiz, tarmoqsiz .NET 10 konteynerida 51 ta tekshiruv o‘tdi. Oflayn o‘rnatish, yangilash va qaytish imzolangan paket bilan Windows x64 da sinaladi.
- [O‘qituvchi uchun WPF prototipi](../../../native/dotnet/NetSchool.Teacher/NetSchool.Teacher.csproj) HTTPS orqali kirish, biriktirilgan xonani tanlash, faol darsga xabar yuborish va tasdiqlar sonini yangilashni bajaradi. .NET 10 SDK Windows x64 Release yig‘ilishini xatosiz tugatdi. HTTPS sessiyasida login, cookie ajratilishi, redirect rad etilishi va logout sinaldi. Dastlabki framework-dependent yig‘ilma .NET 10 Windows Desktop Runtime talab qilgan. Quyidagi `publish` paketi muhitni o‘zi bilan olib keladi.

## 2026-12-21 regressiya natijasi

`470026b` holatida PostgreSQL 17 bilan 191 ta unit sinov fayli bajarildi. 2 424 ta test o‘tdi, bittasi o‘tkazib yuborildi. Ikkita migratsiya faylidagi uchta test PostgreSQL 17 va PGlite bilan alohida o‘tdi. `pnpm typecheck`, `pnpm lint`, `go vet ./...`, `go test ./...` va imkoniyatlar jadvali tekshiruvi ham o‘tdi. Go buyruqlari `apps/hub-go` ichida bajarildi. Imzolangan reliz, Windows CI va kampus qabuli alohida tekshiriladi.

## B02. O‘qituvchi namoyishi

[Windows o‘qituvchi ilovasi](../../../native/dotnet/NetSchool.Teacher/README.md) avval OS tanlash oynasini ochadi va tanlangan manbani mahalliy ko‘rsatadi. Sinfga uzatish alohida tasdiq talab qiladi. O‘qituvchi dars, xona va oluvchilar sonini ko‘radi. Mijoz oluvchilar tarkibi va dars ruxsatini qayta tekshiradi. Yo‘l 720p/15 BGRA → [Media Foundation H.264](../../../native/dotnet/NetSchool.Media.Windows/README.md) → mahalliy kanal → [Go va LiveKit](../../../native/media/README.md) tartibida ishlash uchun yig‘ildi.

- **Dars va ruxsat.** Haqiqiy NestJS hubi bilan .NET mijozining boshlash, yangilash va to‘xtatish so‘rovlari sinovdan o‘tdi. Eski namoyish ID si bilan yangilash `409` berdi. Eski ko‘rsatuvni to‘xtatish yangi ko‘rsatuvni yopmadi. Boshqa o‘qituvchi `403` oldi. Sinov PostgreSQL 17 va PGlite bilan o‘tdi.
- **Tasvir va transport.** Kadr formati va rang konversiyasiga oid 25 ta tekshiruv o‘tdi. `./native/media/test-interop.sh --nest` bitta LiveKit serverida 11 ta holatni tekshirdi. Sinov proksisi orqali 720p/15 da 60 kadrdan 46 tasi, 1080p/30 da 120 kadrdan 90 tasi yetdi. Jarayonlar orasidagi p95 kechikish mos ravishda 34 va 40 ms bo‘ldi.
- **Hub orqali namoyish.** NestJS darsida o‘qituvchi namoyishni boshladi. Imzolangan so‘rov yuborgan sintetik qurilma `/rtc` orqali 720p/15 oqimga ulandi. Dastlabki 14 kadr o‘tdi, keyingi 46 tasi tartib bilan yetib keldi va dekodlandi. Birinchi kadrgacha 1,081 soniya, qabul qilingan kadrlar uchun kanal → kanal p95 33 ms. O‘qituvchi namoyishni yopgach, navbatdagi tomosha so‘rovi `409` oldi. Windows’da tasvir olish va monitorga chizish bu o‘lchovga kirmaydi.
- **Windows x64 paketi.** WPF ilovasi, `NetSchool.Media.exe` va .NET Desktop Runtime 10.0.16 bir katalogga yig‘ildi. Dasturiy H.264 enkoderi ulandi. Windows’da haqiqiy kodlash, apparat enkoderini tanlash, talaba oynasida dekodlash va eng sust PC da 1 → 30 kechikishi bo‘yicha dalil kerak.

## B03 va B05. Xizmat va Unix oynasi

[B03 o‘lchagichi](../../poc/migration-service-idle.md) bir xil Windows x64 mashinasida LocalService ostida ikkita 15 daqiqalik o‘lchovni bajarishga tayyor. Linux ARM64 da self-contained xizmatni ishga tushirish, besh intervalli namuna olish va toza to‘xtatish tekshirildi. Windows SCM, AOT bog‘lash va 1% CPU / 80 MB chegaralari ochiq.

Windows x64 o‘lchagichi CPU ulushini hisoblashda Windows qaytargan barcha faol mantiqiy protsessorlar sonini oladi. Wine 10 x64 sinovida bitta jarayon kuzatildi. Eski o‘lchagichda `DOTNET_PROCESSOR_COUNT=1` berilganda hisobot 12 o‘rniga 1 protsessor ko‘rsatdi. Tuzatilgan yig‘mada tinch va band jarayon uchun sakkizta qisqa yurish bo‘yicha taqqoslashda yangi natija har ikkala sozlamada ham 12 bo‘ldi. Wine band jarayonning CPU vaqtini Linux hisoblagichidan farqli qaytardi. Shu sinov protsessor soni va JSON yozilishini tasdiqlaydi. CPU/RAM limitlari haqiqiy Windows o‘lchovida tekshiriladi.

B05 dastlab Linux ARM64/Xvfb oynasida va macOS ARM64 buyruq satrida helper versiyasini o‘qidi. Keyingi grafik va paket sinovlari quyida keltirilgan.

B02/B03/B05 o‘zgarishlaridan so‘ng PostgreSQL 17 da 191 ta unit sinov fayli bajarildi. 2 428 ta test o‘tdi, bittasi o‘tkazib yuborildi.

## B02. Talaba monitoriga chiqarish

[NetSchool.Student.exe](../../../native/dotnet/NetSchool.Student.Windows/README.md) Windows x64 uchun .NET 10.0.16 bilan yig‘ildi. Talaba namoyishni mahalliy tugma bilan ochadi. [Go brokeri](../../../native/helper/cmd/netschool-watch/README.md) qurilmaning darsi, namoyish ID si va qulf holatini hubdan tekshiradi. `2bdce73` yoki mos yangiroq hub talab qilinadi. Ko‘ruvchi oynasi oxirgi dekodlangan kadrni xotirada saqlaydi. Windows sessiyasi qulflansa yoki uzilsa uni yopish yo‘li qo‘shildi. Bularning haqiqiy Windows ish stolidagi tekshiruvi ochiq.

- **Hub va video.** Vaqtinchalik PGlite bazasida ro‘yxatga olingan sintetik qurilma haqiqiy Go brokeri bilan faqat o‘z namoyishiga ulandi. NestJS va LiveKit orqali 720p/15 profilida dastlabki 14 kadr o‘tgach, qolgan 46 tasi tartib bilan dekodlandi. Yakuniy 1 → 1 sinovida birinchi kadr 1,082 s, kanal → kanal p95 38 ms bo‘ldi. O‘qituvchi namoyishni yopgach, broker navbatdagi tekshiruvda chiqdi.
- **Dekoder va oyna.** Format, profil, rang, satr qadami va bufer chegaralari bo‘yicha 88 ta portativ tekshiruv o‘tdi. Kechikkan callback, 20 soniyalik jimlik va navbatda faqat eng yangi kadr qolishi tekshirildi. Windows uchun sintetik kodlash → dekodlash, rasm chizish va qulf sinovlari yig‘ildi.
- **Talaba oynasi.** Wine 10 x64 va Xvfb’da ikkala video profiliga mos sintetik BGRA kadrlarining rangi, yo‘nalishi va qora hoshiyasi tekshirildi. Tugma, Esc, sintetik Windows xabarlari, sessiya xatosi va haqiqiy 20 soniyalik jimlik bilan jami yetti ssenariy bajarildi. Joriy yig‘ma 7/7, 505 fayli manifestga mos kelgan Student 0.1.3 MSI ichidagi oyna va media kutubxonalari ham 7/7 natija berdi. Fizik Windows sessiyasi va monitor kechikishi ochiq. [Oyna sinovi](../../../native/dotnet/NetSchool.Student.Windows/README.md#sinov)
- **Tomosha kanali.** 2026-12-21 kuni .NET SDK 10.0.405 bilan yig‘ilgan `WatchPipeCheck` Wine 10 ARM64’da OpenH264 orqali 720p yashil kadr ortidan 1080p qizil kadrni bir sessiyada dekodladi. Ikkala yordamchi jarayon yopildi. 1080p kadr ataylab boshqa rangda yuborilganda sinov kod 1 bilan tugadi. x64 Wine/Rosetta’da ikkala kadr o‘tdi, standart .NET rejimida yopilishda 133 chiqdi. Bir vaqtda ishlovchi GC hamda bosqichli JIT faqat sinov jarayonida o‘chirilganda ayni x64 dastur kod 0 bilan tugadi. [Sinov va emulyatsiya natijalari](../../../native/dotnet/NetSchool.Student.Windows/README.md#sinov)
- **Bitta sinf.** Alohida LiveKit va sinov WSS proksisida bir nashriyotchi va 30 ta mustaqil tomoshabin ishga tushdi. 720p/15 oqimida har biriga 90 kadrdan 76 tasi yetdi. Dastlabki 14 kadrdan keyin takror, tartib buzilishi yoki yo‘qotish kuzatilmadi. Birinchi kadrgacha p95 1 267 ms, 30 tomoshabin orasida eng katta kanal → kanal p95 70 ms. Oxirida 31 jarayon yopildi va xonada ishtirokchi qolmadi. [Har bir oluvchining natijasi](../../../native/media/README.md)
- **Regressiya.** PostgreSQL 17 da 191 faylda 2 430 ta unit test o‘tdi, bittasi o‘tkazib yuborildi. Hubning media testlari PGlite’da ham o‘tdi. [Jismoniy kechikish sinovi](../../poc/migration-display-latency.md) ikkala monitordagi bir xil raqamni bitta kamera soati bilan o‘lchaydi. Bu sinov bo‘yicha kampus o‘lchovi hali yo‘q.

### Talaba oynasida yangi kadr

Student 0.1.3 oynasi yangi kadrni 33 ms taymer orqali tekshirardi. 0.1.4 da dekoder oynaga yangi kadr kelganini bildiradi. Oyna band bo‘lganda bitta bildirishnoma navbatda qoladi. Oyna bo‘shagach, darhol eng yangi kadrni chizish so‘raladi. 64 kadr ketma-ket topshirilganda birinchi chizilgan kadr oxirgisi bo‘ldi. 20 soniya kadr kelmasa, sessiya avvalgidek tugaydi. [Oyna va sinov buyrug‘i](../../../native/dotnet/NetSchool.Student.Windows/README.md#sinov)

0.1.3 va 0.1.4 MSI fayllaridan olingan kutubxonalar bilan tayyor BGRA kadrini topshirishdan oynaning markazida kutilgan rang ko‘ringuncha vaqt o‘lchandi. Har bir profil uchun 4 ta qizdirish kadridan keyin 64 ta namuna olindi. Muhit Wine 10 x64, Rosetta, Xvfb va ikkita vCPU edi. Dastlabki 1080p yurishda Rosetta standart .NET sozlamalarida `SIGTRAP` bilan to‘xtadi. Quyidagi ikki yurishda ham `DOTNET_gcConcurrent=0` va `DOTNET_TieredCompilation=0` ishlatildi.

Ikkala paket teskari tartibda ham sinab ko‘rildi. Jadvalda kadr topshirilishidan chizilishigacha p95 millisekundda berilgan. [512 ta o‘lchov](../../poc/results/b02-talaba-oynasi-2026-12-21.csv)

| Paketlar tartibi | Kadr o‘lchami | 0.1.3, ms | 0.1.4, ms |
| --- | --- | ---: | ---: |
| Avval 0.1.3 | 1280 × 720 | 78,433 | 49,982 |
| Avval 0.1.3 | 1920 × 1080 | 53,867 | 26,856 |
| Avval 0.1.4 | 1280 × 720 | 72,051 | 53,411 |
| Avval 0.1.4 | 1920 × 1080 | 55,764 | 27,198 |

Alohida Xvfb sinovida har bir MSI dagi `NetSchool.Student.exe` ikki marta namoyish ochdi. Ikkita sinov jarayoni Watch va Media kanallari orqali sintetik video berdi. Haqiqiy dekoder bilan oynaning uch nuqtasida avval yashil 720p, keyin qizil 1080p tasvir ko‘rindi. Har safar Esc ko‘ruvchini yopdi va ikkala jarayon tugadi. Kampusdagi o‘qituvchi monitoridan talaba monitorigacha bo‘lgan 150 ms mezoni kamera bilan alohida tekshiriladi. [Fizik qabul tartibi](../../poc/migration-display-latency.md)

## B02. Namoyishga kech qo‘shilish

O‘qituvchi ulashishni tasdiqlashdan oldin 720p/15 yoki 1080p/30 ni tanlaydi. Standart profil 720p/15. Go transporti faol trek uchun yangi tayanch kadr so‘rovini C# jarayoniga qaytaradi. O‘qituvchi ilovasi uni keyingi ruxsatli kadrni kodlashdan oldin Media Foundation enkoderiga uzatadi. Kodek so‘rovni rad etsa odatdagi kodlash davom etadi.

Nest bilan birga ishga tushirilgan lokal sinovda avval bitta tomoshabin jonli tasvir oldi. Unga yana bir tomoshabin qo‘shilgach, mustaqil dekodlanadigan yangi kadr 222 ms da yetdi va 232 ms da FFmpeg bilan ochildi. So‘rovdan kadr yetguncha 42 ms o‘tdi. Oddiy tayanch kadrlar oralig‘i 12 s edi. Hub orqali namoyishni to‘xtatish sinovi va Go transportining ikkala profili ham o‘tdi.

29 ta tomoshabin birga qo‘shilganda ayrimlari dastlabki tayanch kadrni o‘tkazib yubordi. Talaba transporti dekodlash boshlanmaguncha ayni trekdan yangi kadr so‘raydi. Tuzatishdan so‘ng 29/29 jarayon beshtadan ketma-ket kadrni manba bilan tekshirdi. Ishga tushishdan birinchi mustaqil dekodgacha p95 **1 895 ms**, tayanch kadr so‘rovidan to‘liq kadr kelguncha p95 **87 ms**. Ekrandan ekrangacha 150 ms mezoni uchun haqiqiy Windows sinovi kerak. [Sinf sinovi va o‘lchov chegaralari](../../../native/media/README.md#kech-qoshilgan-tomoshabinlar)

Talaba `0.1.3` oldingi kadrning oxirgi belgisi kelmaganda ham ketma-ket yetgan keyingi to‘liq tayanch kadrni qabul qiladi. Uchta sintetik sinf sinovida har safar 29/29 talaba mustaqil dekodladi. Ulanishdan birinchi kadr yetguncha p95 **770–827 ms**, mustaqil FFmpeg dekodigacha **842–912 ms** bo‘ldi. Oldingi talaba bilan ayni uch sinovda birinchi kadrgacha p95 **1 886–2 168 ms** edi.

### 720p va 1080p da darsga kech qo‘shilish

Mahalliy LiveKit sinovida bitta talaba namoyishni ko‘rib turgan paytda yana 1 yoki 29 talaba qo‘shildi. 720p/15 va 1080p/30 profillarining ikkalasida ham har bir yangi talaba mustaqil ochiladigan birinchi kadrni va keyingi beshta kadrni to‘g‘ri o‘lcham va tartibda oldi. 29 talaba qo‘shilganida birinchi kadrni olish vaqti p95 bo‘yicha 720p da **693 ms**, 1080p da **1 026 ms** bo‘ldi. Birinchi kadrni FFmpeg bilan mustaqil ochishgacha p95 mos ravishda **961 ms** va **1 316 ms**. [Sinov buyrug‘i, sharoiti va o‘lchovlar](../../../native/media/README.md#kech-qoshilgan-tomoshabinlar)

Sinf sinovi takrorlanganda kech qo‘shilgan bitta oluvchining kanalidan har profil uchun oltita kadr saqlandi. Student `0.1.4` MSI ichidagi `NetSchool.Media.Windows.dll` 720p da 43–48, 1080p da 74–79 raqamli kadrlarni Wine 10 x64 va OpenH264 bilan ochdi. Har kadrda 144 katak tekshirildi, rang kanallaridagi eng katta farq 255 birlikdan 1 bo‘ldi. Kutilgan kadr raqamini o‘zgartirish tekshiruvda xato berdi.

Rosetta barcha holatlarni bitta jarayonda bajarganda keyingi dekoderni ochishda `SIGTRAP` bilan to‘xtadi. Har bir profilning birinchi kadri, oltita kadrdan iborat ketma-ketligi va kutishni bekor qilish amali alohida jarayonlarda o‘tdi (6/6). Sinovda `DOTNET_gcConcurrent=0` va `DOTNET_TieredCompilation=0` qo‘llandi. O‘qituvchi monitoridagi o‘zgarish talaba monitorida ko‘ringuncha p95 ≤150 ms bo‘lishi fizik Windows sinovida tekshiriladi. [Kamera bilan tekshirish tartibi](../../poc/migration-display-latency.md)

Student `0.1.5` da katta tayanch kadrni qayta yig‘ish tuzatildi. 2 096 624 baytli 1080p kadrning RTP sarlavhalari oldin 2 MiB limitiga noto‘g‘ri qo‘shilardi. Tuzatilgan Go oluvchisi barcha bo‘laklar kelganda kadrni va keyingi ikki tasvirni dekoderga yetkazdi. Eski o‘qituvchi bilan uchta LiveKit yurishidan ikkitasida barcha kadrlar yetdi. [Katta kadr sinovi va chegaralari](../../../native/media/README.md#katta-1080p-tayanch-kadri)

Kech qo‘shilgan talaba 2 MiB ga yaqin 1080p tayanch kadrni so‘raganda eski o‘qituvchi paketlarni birdan jo‘natardi. Yangi Go nashriyotchisi yuborishni vaqt bo‘yicha taqsimlaydi. Mahalliy LiveKit sinovida ikkita alohida ulanishning har birida talaba 1 770 paketning hammasini oldi va keyingi ikki kadr bilan tasvirni tikladi. [Tiklanish vaqti va takrorlash buyrug‘i](../../../native/media/README.md#kech-qoshilgan-talabaga-katta-kadr-yuborish)

Teacher `0.1.10` va Student `0.1.5` uchun Windows x64 paketlari mahalliy yig‘ildi. Avvalgi versiyalar bilan solishtirilganda har ikkala paketda faqat media jarayoni o‘zgardi. Ruxsatli Nest namoyishida kanal bo‘yicha p95 720p/15 da 44 ms, 1080p/30 da 64 ms bo‘ldi. Har profilda 29 ta kech qo‘shilgan oluvchi birinchi tayanch kadr va keyingi beshta kadrni ochdi. Fizik monitordagi kechikish B06 da o‘lchanadi. [Teacher paketini yig‘ish va tekshirish](../../../packaging/windows/teacher/README.md)

## B02. Apparat enkoderini tanlash

O‘qituvchi dasturi 720p/15 va 1080p/30 uchun avval Windows apparat H.264 enkoderini ochadi. U ishlamasa dasturiy kodek hali yuborilmagan kadrlar bilan davom etadi. Almashgandan keyingi birinchi tasvir mustaqil ochilishi kerak. O‘qituvchi oynasida ishlayotgan enkoder ko‘rinadi. Navbat, kodek almashishi va rozilik qaytarilishi mahalliy sinovda tekshirildi. [Enkoder va Windows diagnostikasi](../../../native/dotnet/NetSchool.Media.Windows/README.md#tekshiruv)

ARM64 Wine 10 va OpenH264 yordamida Windows uchun yig‘ilgan enkoder va dekoder ikkala profilda avtomatik va dasturiy rejimlardan o‘tdi. Har to‘rt holatda barcha raqamlangan kadrlar tartib bilan ochildi. Standart Wine x264 enkoderi 16 kadr chegarasidan oshdi. Wine’da apparat MFT topilmadi. Haqiqiy Windows drayveri bilan majburiy apparat sinovi ochiq.

DXGI kirish yo‘li Wine va Mesa dasturiy grafikasida alohida tekshirildi. Sinov MFT si orqali ayni dastur kodi ikki o‘lchamda NV12 sirtini to‘ldirdi. 720p uchun 1 382 400 va 1080p uchun 3 110 400 bayt satrma-satr mos keldi. 17 ta sirt band bo‘lganda 18-so‘rov rad etildi, bittasi bo‘shatilgach sirt qayta ajratildi.

Shu enkoderning sun’iy oqimlari mahalliy Go media jarayoni va LiveKit orqali uzatildi. Barcha oluvchilar birinchi IDR ni olgach, har bir oqim ikki soniya davomida o‘z kadr tezligida yuborildi. Har bir oluvchining oqimi FFmpeg bilan mustaqil ochilib, kadrning olti bitli raqami tekshirildi.

| Manba | 1 oluvchida tartibli kadrlar | 30 oluvchida tartibli kadrlar |
| --- | ---: | ---: |
| 1280×720, 15 kadr/s | 31/31 | 930/930 |
| 1920×1080, 30 kadr/s | 61/61 | 1 830/1 830 |

Sinov qabul qiluvchilar ulanib bo‘lgach boshlandi. Monitorlar orasidagi 150 ms kechikish mezoni uchun fizik o‘lchov kerak. [Kamera bilan o‘lchash](../../poc/migration-display-latency.md)

Kamera hisoblagichi vaqt aniqligini p95 qaroriga qo‘shadi. 240 kadr/s da 36 kadr farq uchun 145,83–154,17 ms oraliq chiqadi va 150 ms mezoni ochiq qoladi. Buyruq satri orqali uchta kamera tezligi va to‘qqizta ma’lum kechikish bilan 1 620 ta sun’iy kadr jufti tekshirildi. 27 ta sinovning har birida haqiqiy berilgan kechikish hisoblangan oraliqqa tushdi. Hisobotda tanlangan profil va jami faol oluvchilar sonini ko‘rsatish mumkin.

## B04. O‘qituvchi paketi

Windows x64 uchun [C# Setup va MSI retsepti](../../../packaging/windows/teacher/README.md) tayyorlandi. O‘qituvchi paketi joriy foydalanuvchiga o‘rnatiladi. MSI tarkibida WPF ilovasi, media jarayoni va .NET kutubxonalari bor. Setup ichki MSI va o‘zining Authenticode imzosini, noshirni, mahsulot ID si hamda versiyani tekshiradi. O‘rnatish yakunida MSI qaydi va fayllar manifest bilan solishtiriladi.

`0.1.3` laboratoriya nusxasida MSI’dan chiqarilgan 412 faylning yo‘li va SHA-256 xeshi publish katalogiga mos keldi. Ikkinchi yig‘ishda MSI va manifest aynan takrorlandi. Self-contained x64 Setup ichidagi 87 867 904 baytli MSI alohida fayl bilan baytma-bayt mos. Tashkilot imzosi, haqiqiy Windows’da oflayn o‘rnatish, yangilash va qaytish hali qabul qilinmagan. Talaba uchun alohida paketning keyingi sinovi quyida keltirilgan.

`0.1.4` laboratoriya paketiga ikkala namoyish profili va tayanch kadr so‘rovini qabul qiladigan Go jarayoni kirdi. MSI’dan chiqarilgan barcha 412 fayl win-x64 publish bilan mos. Ikkinchi yig‘ishda MSI va manifest aynan takrorlandi. Setup ichidagi MSI 87 900 672 bayt, SHA-256 `96b58257eeaf41007b769e8a6eb08589a703aa96604da0984c0d23686ff6c5c3`. Wine’da `--verify-only` ichki MSI xeshini chiqardi, ikkala Authenticode imzosi uchun `0x800B0100` qaytdi va o‘rnatgich 3 kodi bilan yopildi.

`0.1.5` o‘qituvchi paketiga apparat enkoderini tanlash, dasturiy zaxira va WPF oynasidagi enkoder belgisi kirdi. MSI ichidagi 414 fayl win-x64 publish bilan xesh bo‘yicha mos. Ikki yig‘ishda MSI va manifest aynan takrorlandi. Setup ichidagi MSI 88 060 416 bayt, SHA-256 `1ea3ea2920a16ea4f11b94f646a1ee0ec78b77093486191deb2f150edac5f796`. Tarmoqsiz Wine’da `--verify-only` shu xeshni tasdiqladi va ikkala imzosiz faylni rad etdi (kod 3). Paket mahalliy laboratoriya uchun yig‘ildi.

`0.1.6` o‘qituvchi paketida xona tanlash va namoyishni tasdiqlash yangilandi. 414 faylning xeshlari win-x64 publish bilan mos keldi. `0.1.5` bilan solishtirganda faqat `NetSchool.Client` va `NetSchool.Teacher` DLL va PDB fayllari o‘zgardi. Ikki yig‘ishda MSI va manifest baytlari takrorlandi. Setup ichidagi MSI 88 058 368 bayt, SHA-256 `2df2c08517a8b21318ab7866eadd5cfa2b9d51cfe292c3066439539f3abad4f0`. Oflayn Wine’da `--verify-only` xeshni tasdiqlab, imzosiz juftlikni rad etdi (kod 3). WPF’ni ishga tushirishda Wine/Rosetta paketda mavjud `System.Runtime.dll` kutubxonasini yuklay olmadi. Ro‘yxat xatti-harakatlari portativ sinovda tekshirildi, interaktiv Windows x64 sinovi ochiq.

`0.1.7` mahalliy yig‘ilmasida 414 ta fayl asl publish bilan mos keldi. Ikki mustaqil MSI yig‘ilishida MSI va manifest baytlari bir xil chiqdi. Setup ichidagi MSI 88 082 944 bayt, SHA-256 `0e8cf94f8f98c05ffd15d3643e8caa0baaa6c70de08207d5d37f93a53807a257`. MSI’dan chiqarilgan `NetSchool.Client.dll` bilan dars amallari va Go WSS orqali xabar yetkazish to‘plamlaridagi to‘rtta test ham o‘tdi. Wine’da `--verify-only` ichki MSI xeshini chiqardi va imzosiz juftlikni 3 kodi bilan rad etdi. Yangi tugmalarning fizik Windows x64 dagi interaktiv qabuli ochiq.

## B04. Windows talaba paketi

`0.1.1` talaba Setup.exe va MSI mahalliy yig‘ildi. MSI ichidan chiqarilgan 505 fayl asl publish bilan xesh bo‘yicha teng chiqdi. Ular orasida talaba oynasi, Watch, Media va alohida .NET xizmati bor. Bir xil manbadan ikkinchi marta yig‘ilganda MSI va manifest baytlari takrorlandi. X64 Setup ichida aynan 117 499 904 baytli MSI bor. [Yig‘ish va tekshirish](../../../packaging/windows/student/README.md)

- **Oflayn o‘rnatish.** Tarmoqsiz Wine 10 x64 konteynerida avvalgi `0.1.0` o‘rnatildi, so‘ng `0.1.1` ga yangilandi. O‘rnatilgan fayllar publish bilan bir xil chiqdi. Eski versiyani ustidan o‘rnatish rad etildi. Yangi paket olib tashlangach uning xizmati va katalogi qolmadi, test profilidagi ikkala fayl baytlari saqlandi.
- **Xizmat egaligi.** Birinchi sinovda Wine xizmat yo‘lini qo‘shtirnoqsiz saqlagani uchun paket o‘z xizmatini olib tashlay olmadi. MSI yangilash va olib tashlashda shu mahsulot oilasiga tegishli aniq yo‘l va argumentlarni taniydi. Haqiqiy Windows uchun Setup va sinov xizmati konfiguratsiyasida qo‘shtirnoqli yo‘lni talab qiladi.
- **Imzo va identifikator.** Wine’da imzosiz Setup va ichki MSI ikkalasi ham rad etildi (chiqish kodi 3). Profil bo‘yicha 56 ta .NET sinovi o‘tdi. Alohida tranzaksiya sinovida Wine muvaffaqiyat kodini berdi, lekin N−1 fayli qaytmadi. Tashkilot imzosi, Windows SCM orqali LocalService ishga tushishi, haqiqiy Windows’dagi tranzaksiya orqali qaytish va hub qabul qilgan qurilma tasdig‘i ochiq. [Windows sinovi](../../../packaging/windows/student/check-windows.ps1)

`0.1.2` talaba paketida tayanch kadrni takror so‘raydigan Go transporti bor. U o‘qituvchi `0.1.4` paketidagi `NetSchool.Media.exe` bilan baytma-bayt bir xil. MSI’dan chiqarilgan 505 fayl publish bilan mos. Setup ichidagi MSI 117 556 736 bayt, SHA-256 `dd6b87a7ebdadf7bf475757c78ac21968ac2447e164c21aa5bece176fb1bb5c3`. Tarmoqsiz Wine sinovida `--verify-only` kutilgan xeshni chiqardi va ikkala imzosiz faylni rad etdi (kod 3).

`0.1.3` talaba paketi bilan `0.1.2` orasida faqat `NetSchool.Media.exe` o‘zgardi. 505 fayl yangi publish bilan tekshirildi. Win-x64 Setup ichidagi 117 580 288 baytli MSI xeshi `1dd8eb8d79290b2d782e5795240a12e9b05af13c8dad875814008cc6ef9688e0`. O‘qituvchi `0.1.4` nashr yo‘li va yangi talaba transporti birga ikki marta sinaldi. Birinchi kadrgacha p95 825 va 827 ms bo‘ldi. Tarmoqsiz Wine’da `0.1.3` Setup ikkala imzosiz faylni ham rad etdi (kod 3).

## B04. Yangilanishdan keyin tiklash

Yangilanish muvaffaqiyatli tugagach quyi versiyani bevosita o‘rnatish bloklanadi. Tiklash uchun operator joriy mahsulotni olib tashlaydi va aynan saqlangan avvalgi paketni qayta o‘rnatadi. Relizda ikkala versiya uchun tashkilot imzolagan Setup va MSI oldindan oflayn tekshiriladi. Student va Teacher qabul skriptlari tiklangan fayllarni avvalgi manifest bilan solishtiradi. [Student sinovi](../../../packaging/windows/student/README.md#mahalliy-tekshiruv) · [Teacher sinovi](../../../packaging/windows/teacher/README.md)

| Mahalliy x64 Wine 10 sinovi | Kuzatilgan natija |
| --- | --- |
| Student 0.1.3 → 0.1.4 → 0.1.3 | Avvalgi 505, yangi 507, tiklangan 505 fayl mos. Profil va paketga tegishli bo‘lmagan fayl saqlandi. |
| Teacher 0.1.7 → 0.1.8 → 0.1.7 | Har o‘rnatishda 414 fayl tekshirildi. Eski MSI yangisi ustidan 1603 kodini qaytardi. Yorliq tiklandi, foydalanuvchining fayli va HKCU qiymati saqlandi. |

Sinov har safar yangi mahalliy Nest HTTPS hub bilan bajarildi. Companion CLI bitta vaqtinchalik qurilmani ro‘yxatdan o‘tkazdi. O‘qituvchining birinchi xabariga qurilma tasdiq berdi. N−1 tiklangach Windows profilidagi `device.json`, `device.key` va `hub-ca.pem` asl baytlar bilan mos keldi. Shu profildan yangidan ochilgan Companion mijozi ikkinchi xabarni oldi. Hub ikkala xabar uchun ham o‘sha qurilma ID si bilan `acknowledged` qaytardi. [Takrorlanadigan sinov](../../../apps/companion/e2e/student-recovery.e2e.ts)

Dastlab yangi Wine muhitida ikkita `services.exe` ishlagan. MSI o‘chirish muvaffaqiyatini qaytargan bo‘lsa ham, xizmat qaydi qolgan. Sinov endi Wine muhitini bir marta yaratadi va paketlar tekshirilguncha Xvfb’da bir foydalanuvchi sessiyasini ochiq saqlaydi. Olib tashlangach Windows xizmat menejeri 1060 kodini qaytarishi, xizmatning registr qaydi ham yo‘qolishi shart. Mac foydalanuvchisining UID/GID qiymatlari konteynerga berilgan ikki takrorda Wine/Rosetta o‘rnatilgan xizmatni topolmadi. Hub sinovi Wine obrazidagi oddiy `tester` hisobidan foydalanadi. Bu muhitdagi SCM natijasi fizik Windows qabulini ochiq qoldiradi.

Alohida ARM64 Wine 10 muhitida ham o‘zgartirilmagan Student x64 MSI paketlari 505 → 507 → 505 fayl bilan tekshirildi. Bitta xizmat menejeri barcha bosqichlarda ishladi. O‘rnatilgan xizmatni `sc query` topdi, ikkala olib tashlashdan keyin 1060 qaytdi. Bu sinovda xizmat ishga tushirilmadi.

Teacher uchun Windows Installer API har o‘rnatishda versiyani joriy foydalanuvchi doirasida qaytardi. Wine dasturlar ro‘yxati yozuvini faqat `HKLM` ning 64 bitli bo‘limiga qo‘ydi. Kutilgan `HKCU` yozuvi fizik Windows qabulida tekshiriladi. Student uchun muvaffaqiyatsiz MSI tranzaksiyasini avtomatik qaytarish ham alohida Windows sinovi bo‘lib qoladi.

## B04. Imzolangan paketlarning mahalliy sinovi

2026-12-21 kuni har bir rol uchun vaqtinchalik sinov noshiri bilan MSI imzolandi. `stage-msi.py` asl MSI ichki oqimlari va chiqarilgan fayllarni tekshirdi. Shundan keyin imzolangan MSI va yangilangan manifest bilan self-contained win-x64 Setup qayta yig‘ildi. Har bir Setup o‘z MSI si bilan bir xil sertifikat yordamida imzolandi.

| Paket | Asl publish bilan mos fayllar | Imzolangan ichki MSI hajmi | Tekshirilgan imzolar |
| --- | ---: | ---: | --- |
| Teacher 0.1.6 | 414 / 414 | 87 482 368 bayt | Setup va MSI |
| Student 0.1.3 | 505 / 505 | 116 789 248 bayt | Setup va MSI |

`osslsigncode 2.16` to‘rtta imzoni tegishli sinov CA si va kutilgan barg sertifikati izi bilan tekshirdi. `check-bundle.py` ikkala yakuniy Setup ichidan tegishli imzolangan MSI baytlari va yangi manifestni topdi.

`check-signed.ps1` uchun Linux ARM64 va PowerShell 7.6.11 da imzo javoblari sinov ma’lumotlari bilan berildi. Fayl xeshlarini, bola jarayonning chiqish kodini va hisobotini solishtirishga oid 38 ta tekshiruv o‘tdi. Windows PowerShell 5.1 va tashkilot imzosi bilan ishga tushirish reliz qabulida bajariladi.

Tarmoqsiz Wine 10 x64 profiliga sinov CA sertifikati va uning amaldagi bekor qilish ro‘yxati kiritildi. Teacher `--verify-only` kutilgan ichki MSI xeshini chiqardi. `WinVerifyTrust` ikkala fayl uchun ham 0 qaytardi. Keyingi tekshiruv tasdiqlangan noshirning sertifikat izini ololmadi. Setup 3 kodi bilan yakunlandi. Sinov kalitlari va ular bilan imzolangan paket nusxalari olib tashlandi. Tashkilot imzosi hamda fizik Windows x64 da oflayn tekshiruv, o‘rnatish, yangilash va qaytish qabuli ochiq. [Windows’da relizni tekshirish](../../../packaging/windows/teacher/README.md#windowsda-oflayn-tekshiruv)

## B05. Unix talaba ilovasi

.NET oynasi Go helper’ning versiyasi va tizim xizmatining joriy holatini alohida ko‘rsatadi. Imtiyozsiz foydalanuvchi Linux’da `systemctl show`, macOS’da `launchctl print` orqali faqat NetSchool xizmatini so‘raydi. Helper versiyasi, fayl yo‘qligi, o‘qish xatosi, noma’lum format va javob kechikishi oynada tekshirildi. Xizmat javoblarini talqin qilish uchun systemd bo‘yicha 21, launchd bo‘yicha 23 va jarayon chegaralari bo‘yicha 4 tekshiruv o‘tdi. [Oyna va tekshiruvlar](../../../native/dotnet/NetSchool.Student.Unix/README.md)

- **macOS 15.8.3, Apple Silicon.** Aqua sessiyasida `b05-aqua.1` versiyasi va ro‘yxatda yo‘q xizmat uchun «topilmadi» ko‘rindi. Dastlabki PKG ichidagi ilova o‘z runtime’ini topolmadi. Paketda runtime va DLL fayllarini bitta katalogga joylagach, Launch Services orqali ochilgan nusxa .NET o‘rnatilmagan fizik Mac’da 420 × 217 oyna ochdi. Tizimga PKG o‘rnatish, yangilash, Developer ID imzosi va notarizatsiya alohida qabul qilinadi. [PKG va Aqua sinovi](../../../packaging/macos/student/README.md)
- **macOS 15.8.3, x64 dastur.** `0.1.0` Intel paketi Apple M2 Pro’da Rosetta 2 bilan sinab ko‘rildi. Paketdan chiqarilgan x86_64 ilova o‘zining .NET 10.0.16 kutubxonalarini yukladi. Launch Services ochgan jarayon uchun WindowServer 420 × 217 oynani qayd etdi. Ekran qulflangan edi, oyna foydalanuvchiga ko‘rinishi sinalmadi. Alohida x64 Go helper bilan beshta NSWindow holati va xizmat javoblariga oid 48 ta tekshiruv o‘tdi. Jismoniy Intel Mac qabuli ochiq. [Intel paketini yig‘ish va tekshirish](../../../packaging/macos/student/README.md)
- **Ubuntu 24.04.5, ARM64.** Weston 13 va XWayland bilan beshta oyna sinovi o‘tdi. Weston oyna nomini, X11 esa xuddi shu jarayon ID sini va oynaning ko‘rinishini tasdiqladi. XWayland va `DISPLAY` bo‘lmagan alohida Weston sessiyasida dastur oyna ochishdan oldin `XOpenDisplay failed` bilan tugadi. Bu versiya uchun X11 yoki XWayland kerak. [Wayland sinovi](../../../scripts/migration/test-student-wayland.sh)
- **DEB va RPM.** Ubuntu 24.04 va Fedora 44 konteynerlarida ARM64 hamda emulyatsiyadagi x64 paketlari tayyor mahalliy qaramliklar bilan, tarmoq uzilgan holda o‘rnatildi. Har to‘rt muhitda `0.1.0 → 0.1.1` yangilanishi, menyudan oynani ochish va paketni olib tashlash o‘tdi. Go helper va Companion sinov faylining xeshlari saqlandi. [Paketlar va sinov natijalari](../../../packaging/linux/student/README.md)

### B05. Talabaga hub hisobotining natijasini ko‘rsatish

Unix Student 0.1.2 oynasida talaba mahalliy Go helper yuborgan oxirgi hisobotning natijasini ko‘radi. NetSchool v1 hubi hisobotni saqlagach `PUT /api/v1/device/helper/status` uchun HTTP 204 qaytaradi. Go mijozi shu kodni tekshiradi. Oddiy foydalanuvchi `netschool-helper hub-status` orqali bitta qiymatni o‘qiydi. Eski helper, buzilgan fayl yoki 75 soniyadan eski hisobot «noma’lum» natijasini beradi. Oyna so‘rov tugaganidan 30 soniya o‘tib holatni qayta tekshiradi. Ochiq holat fayliga qurilma IDsi, manzil, kalit va xato matni yozilmaydi. [Oyna, to‘rt natija va tekshiruvlar](../../../native/dotnet/NetSchool.Student.Unix/README.md)

Alohida tarmoq muhitidagi `9e9137c` pilot hubi Linux ARM64 uchun yig‘ilgan `0.1.2-b05.2` helper’ning imzolangan HTTPS hisobotini qabul qildi. PostgreSQL 17 da qurilmaning versiyasi va hisobot vaqti paydo bo‘ldi, UID 65534 bilan o‘qilgan mahalliy qiymat `online` edi. Qurilma sinov ro‘yxatidan chiqarilgach yangi hisobot rad etildi va qiymat `report_failed` bo‘ldi. Enrollment ma’lumotlari berilmagan yangi daemon `config_unavailable` qaytardi.

macOS ARM64 va x64 paketlaridagi kutubxona to‘rt javobni bitta oynada ko‘rsatdi. Vaqtida tugamagan helper so‘rovi va kutilayotgan so‘rov vaqtida oynani yopish ham tekshirildi. Har ikkala arxitekturaning takroriy yig‘masida `.app` tarkibi bir xil chiqdi. [PKG fayllari va Aqua sinovi](../../../packaging/macos/student/README.md#012-paketidagi-hub-holati)

Ubuntu 24.04 va Fedora 44 konteynerlarida ARM64 hamda emulyatsiyadagi x64 uchun Student paketini oflayn o‘rnatish, 0.1.1 dan 0.1.2 ga yangilash, 0.1.1 ga qaytarish va olib tashlash o‘tdi. To‘rtta muhitda ham 0.1.2 oynasi oddiy foydalanuvchi nomidan ochilib, barcha holatlar tekshirildi. Ubuntu ARM64 sikli yakuniy `0.1.2-b05.2` helper bilan ham takrorlandi. Yangilash va qaytarishda helper hamda sinov qurilmasi profillari saqlandi. [DEB va RPM sinovlari](../../../packaging/linux/student/README.md#012-paketida-hub-holatini-tekshirish)

Student paketi va Go helper alohida tarqatiladi. Helper’ni repo ildizidan `NETSCHOOL_HELPER_OSES=linux,darwin NETSCHOOL_HELPER_VERSION=0.1.2-b05.2 pnpm build:helper` bilan yig‘ish mumkin. Standart natijalar `native/helper/dist/` ichiga yoziladi. Ushbu sinovning to‘rtta binari va `SHA256SUMS` fayli mahalliy nusxada `native/helper/dist/b05/0.1.2-b05.2/` ichida saqlangan.

Haqiqiy Linux ish stoli, fizik Intel Mac va kampus qurilmasida dars amallari alohida qabul qilinadi.

## C. Go serveri: NestJS bilan moslik natijalari

2026-12-22 da `feat/dotnet-go-migration` tarmog‘ida (macOS, PostgreSQL 17, pinlangan MeshCentral) tekshirildi. Tarmoqqa hech narsa yuborilmagan.

### C08. Tekshiruv natijalari

| Tekshiruv | Natija |
| --- | --- |
| `TestRouteCoverage` | `go-routes.txt` = `v1-routes.txt` = 141 amal; Go `mux`’ida shu 141 ta va 4 ta WebSocket yo‘li |
| Rad etish javoblari (`routes.e2e.ts`, zaxira proksisiz) | 141 amal, 535 solishtirish, 0 farq. So‘rovchilar: anonim, maktab admini, o‘qituvchi, `Origin`siz va imzolangan qurilma; mavjud bo‘lmagan ID va bo‘sh tana |
| `vitest --project migration` | 35 fayl, 119 o‘tdi, 0 yiqildi, 0 o‘tkazib yuborildi |
| `E2E_HUB=go vitest --project e2e` (§15.1, NestJS jarayonisiz) | 5 fayl, 29/29; uch marta yugurildi, har safar 29/29 |
| `vitest --project contract` | 8 fayl, 72/72 (Go adapteri va shlyuzi ham) |
| `go test -race ./...` va `go vet` | 376 o‘tdi (329 yuqori daraja), 0 yiqildi; 8 paketda test fayli yo‘q |
| `vitest --project unit` (PG 17) | 201 fayl, 2503 o‘tdi, 1 o‘tkazib yuborildi |
| `pnpm typecheck`, `pnpm lint` | xatosiz |
| `E2E_HUB=go vitest --project web-e2e` | 7/7, **ammo NestJS zaxira proksisi bilan**: quvvat, dasturlar va mesh yo‘llarini NestJS berdi |

O‘tkazib yuborilgan yagona test: `apps/companion/test/pack-mac.test.ts` (haqiqiy macOS paketi), chunki bu nusxada `native/helper/dist/netschool-helper-darwin-arm64` yig‘ilmagan. Beqaror test kuzatilmadi. Zaxira proksi ataylab yoqilgan yagona migratsiya fayli `go-fallback.e2e.ts`: u proksining o‘zini sinaydi.

To‘liq regressiya `b203f55` da yugurildi. Shundan keyin faqat ikkita solishtirish sinovi qo‘shildi (`07ad42e`: oboi va tarqatishni davom ettirishning muvaffaqiyatli javoblari), `migration` to‘plami shu commit holatida qayta yugurildi.

Tuzatishdan keyin (`e0233d7`: quvvat jadvali vaqt zonalari) faqat tegishli qismlar qayta yugurildi: `go test -race` (`power`, `workers`, `cmd/hub`), `go vet ./power`, migratsiyaning `routes`, `go-admin-actions`, `go-workers` fayllari, `power-vectors` sinovi, `pnpm typecheck`, `pnpm lint` — hammasi o‘tdi. Yuqoridagi jadvaldagi sonlar `b203f55` holatiga tegishli.

### C08. Mezon

«Majburiy ssenariylardan o‘tmaganlari 0»: yugurilgan §15.1, migratsiya va shartnoma ssenariylarida yiqilgani **0**. Bu NestJS va Go to‘liq bir xil degani emas: quyidagi farqlar bor va C bosqichida tuzatilmadi. Muvaffaqiyatli javob 141 amalning hammasida ham yonma-yon solishtirilmagan ([amallar jadvali](#c08-har-amal-boyicha)).

### C08. Farqlar jadvali

So‘rov yoki chaqiruv bilan tasdiqlangan:

| № | So‘rov yoki holat | NestJS | Go | Sabab |
| --- | --- | --- | --- | --- |
| 1 | `GET /API/V1/ME` (admin cookie) | 200 | 404 | Express registrni farqlamaydi, Go `ServeMux` farqlaydi |
| 2 | `GET /api/v1/%6De` (admin cookie) | 404 | 200 | Go yo‘lni dekodlab moslaydi |
| 3 | `POST /api/v1/auth/login`, `Content-Encoding: gzip`, tana `{"username":"nobody","password":"x"}` | 401 | 500 `internal` | Go siqilgan tanani ochmaydi (`httpx/body.go`) |
| 4 | Shu tana UTF-16LE baytlarda, `Content-Type: application/json; charset=utf-16` | 401 | 500 `internal` | Go faqat UTF-8 o‘qiydi |
| 5 | `GET /api/v1/device/messages/ws` (imzosiz) | 404 | 400 | C05 WSS yo‘li faqat Go’da (ataylab) |
| 6 | `America/Havana` va `Cuba` ning 2026-11-01 dan keyingi offseti (HTTP emas, `LoadZone` Node bilan 637 nomda 2026–2030 yillar har soatda solishtirilgan) | Node 24.24.0 (tzdata 2026e) bo‘yicha | 1 soat katta: quvvat jadvali UTC bo‘yicha 1 soat oldin ishlaydi; NestJS’ga qaytishda bir kechada ikki marta ishlashi mumkin | Go image’i Alpine `tzdata` 2026f ni o‘qiydi, NestJS Node ICU 2026e ni |
| 7 | `уб` va `ўа` nomlarini saralash (HTTP emas, ikkala funksiya to‘g‘ridan-to‘g‘ri) | `ўа`, `уб` | `уб`, `ўа` | `x/text` CLDR eski |
| 21 | JSON satrida uzilgan ko‘p baytli UTF-8: `E2 82`; `F0 9F 98` (HTTP emas, `encoding/json` va `Buffer.toString`) | bitta `U+FFFD`; bitta | ikkita; uchta | Dekoderlar uzilgan ketma-ketlikni boshqacha sanaydi |
| 22 | So‘rov satrida ketma-ket yaroqsiz baytlar: `%FF%FE` (HTTP emas, `querystring.parse` va `strings.ToValidUTF8`) | ikkita `U+FFFD` | bitta | `httpx/query.go` ketma-ket yaroqsiz baytlarni bitta belgiga yig‘adi |

Oldingi 6-farq (`PST`, `IST`, `SystemV/*` kabi ICU taxalluslarini Go 400 bilan rad etardi; bazadagi shunday jadval Go ishchisida hech qachon ishlamasdi va 20 tasi hamma jadvalni to‘sardi) `e0233d7` da tuzatildi: Go endi Node 26.13.1 qabul qiladigan 637 nomning hammasini qabul qiladi (NestJS image’idagi Node 24.24.0 ro‘yxati ham aynan shu; jadval Node’dan `scripts/migration/gen-zones.mjs` bilan olinadi). Go egaligiga o‘tishdan oldin [Compose qo‘llanmasidagi](../../../infra/compose/README.md#go-hub-hub_implgo) `power_schedules` tekshiruvi bajarilsin.

6-farqning oldingi holati: Go image’ida `zoneinfo` bo‘lmagani uchun binar ichidagi tzdata 2025c ishlatilardi va shu o‘lchovda 13 nom farq qilardi (`Africa/Casablanca`, `Africa/El_Aaiun` 2026-09-20 dan; `America/Vancouver`, `America/Edmonton`, `America/Winnipeg`, `America/Inuvik`, `America/Yellowknife`, `America/Rainy_River`, `Canada/Central`, `Canada/Mountain`, `Canada/Pacific` 2026-11-01 dan; `Europe/Chisinau`, `Europe/Tiraspol` yozgi vaqtga o‘tish kechalarida), o‘tish kechasida esa `America/Vancouver`, `America/Edmonton`, `America/Winnipeg` jadvali ikki marta ishlardi. `hub-go.Dockerfile` ga `apk add tzdata` qo‘shilgach shu 13 nomning hammasi mos keldi. O‘lchov `alpine:3` + `tzdata` image’ida qilingan; to‘liq hub image’i yig‘ilmagan.

Kodda o‘qilgan yoki oldingi hisobotlardan olingan, **bu tekshiruvda so‘rov bilan qayta ko‘rsatilmagan**:

| № | Holat | Farq |
| --- | --- | --- |
| 8 | Arxiv belgi fayli yo‘q, bazada esa fayl qatorlari bor | Go yozishni 503 `upstream_unavailable` bilan rad etadi va qatorlarni tozalamaydi; NestJS’da bu himoya yo‘q (ataylab) |
| 9 | Markaz paneli: `actions` so‘rovida bo‘sh kalit (`?=1`) | Go qabul qiladi, NestJS 400 |
| 10 | Maktab hubiga markaz javobi | Go 32 MiB va 10 000 qavat JSON bilan cheklaydi (ataylab) |
| 11 | Kampus yuklashi davomida admin shu faylni katalogga qo‘shadi | Go mavjud paket bilan davom etadi, NestJS rad etadi |
| 12 | Panel statik fayllari (v1 emas) | Go HTTP sanasini qat’iyroq o‘qiydi; papka yo‘naltirishida `Location` qayta kodlanmaydi |
| 13 | Veb-siyosat domeni | IDNA kutubxonasi boshqa; ayrim `xn--` yorliqlari faqat Node’da o‘tadi |
| 14 | Dastur nashriyotchisi kaliti | `strings.ToUpper`, JS `toUpperCase()` emas (`ß` kabi belgilar) |
| 15 | `audit-events` cursor’i qo‘lda buzilgan | Go base64url’ni qat’iy o‘qiydi |
| 16 | MeshCentral’dan 10 000 qavatdan chuqur boshqaruv kadri | Go shlyuzi uni faqat xom sizish tekshiruvidan o‘tkazib uzatadi |
| 17 | `campus-join` CLI’da ortiqcha argument | Go argumentni qaytarib yozmaydi (ataylab) |
| 18 | URL’da buzuq foiz-kodlash (`/%zz`) | Go server ishlovchigacha 400 matn beradi |
| 19 | Sozlama | `MESHCENTRAL_URL` faqat `HUB_WORKERS_OWNER=go` bilan; `PUBLIC_ORIGIN` va bo‘sh `SOFTWARE_MAX_BYTES` talqini biroz boshqa |
| 20 | Eski tarixiy sanalardagi vaqt zonasi | Go vaqt bazasi ICU’dan farq qilishi mumkin |
| 23 | Keyingi vaqti hisoblanmaydigan quvvat jadvali (bazada qo‘lda buzilgan mintaqa) | Go amal yaratmaydi, `next_run_at` ni `NULL` qiladi va logga yozadi (audit yozuvi yo‘q; `enabled` o‘zgarmaydi; NestJS’ga qaytilsa ham ishlamaydi). Tiklash: `PATCH` da to‘g‘ri mintaqali `rule` yoki panelda o‘chirib qayta yaratish (panel qoidani tahrirlamaydi). NestJS har tikda qayta urinadi, 20 ta shunday qator boshqa jadvallarni to‘sadi. Ataylab; Go tomoni PG sinovida tekshirilgan |
| 24 | `GATEWAY_PUBLIC_ORIGIN` berilgan, `MESHCENTRAL_URL` yo‘q | Panel CSP’si: NestJS `frame-src 'none'`, Go `frame-src <origin>`. Yaroqsiz qiymatda Go ishga tushmaydi, NestJS e’tiborsiz qoldiradi |

Tekshirilib, farq emasligi aniqlangan: 60 ta emoji’li xona nomi (ikkalasi 201), `E2 28 A1 F0 80 80` baytli xona nomi (almashtirish belgilari bir xil; uzilgan ketma-ketliklar — 21-farq), `GET /users` da takrorlangan `siteId` (ikkalasi 403).

### C08. Har amal bo‘yicha

«Rad etish» — 141 amalning hammasida yuqoridagi so‘rovlarga holat kodi, `Content-Type`, `Cache-Control`, `ETag` va tana bir xil (vaqt belgilari niqoblangan; boshqa sarlavhalar solishtirilmagan). «Muvaffaqiyatli javob» ustuni:

- **ikkalasi** (130): yugurishda har ikki serverdan 2xx kuzatildi. Bu muvaffaqiyatli javob tanalari baytma-bayt solishtirilgan degani emas;
- **ikkalasi (xulosa)** (2): `campus/claim` va `campus/packages`. NestJS’ning 2xx javobi kuzatuvga tushmagan (so‘rovni Go jarayoni yuborgan), o‘tgan aralash juftlik kampus sinovidan xulosa qilindi;
- **Go + MeshCentral** (5): 2xx faqat Go hubida haqiqiy MeshCentral bilan ko‘rildi, NestJS bilan yonma-yon emas;
- **Go PG sinovi** (4): muvaffaqiyatli yo‘l faqat soxta MeshCentral’li Go testida o‘tdi; bular HTTP so‘rovi emas, servis chaqiruvlari (`mesh-agent` da ishlovchi to‘g‘ridan-to‘g‘ri).

1, 2 va 18-farqlar hamma amallarga, 3, 4 va 21 tanali amallarga, 22 so‘rov satrli amallarga tegishli; ular jadvalda takrorlanmaydi.

Ikki cheklov:

- 9 ta `/api/v1/device/helper/*` amalida «Rad etish» faqat 401 ni 401 bilan solishtiradi: yurish helper tokenini yubormaydi;
- yonma-yon sinovlarda ikkala server bitta `FILES_DIR` dan foydalanadi, shuning uchun oboi solishtiruvi Go’ning faylni yozish yo‘lini isbotlamaydi (Go o‘qigan faylni NestJS yozgan bo‘lishi mumkin).

<details>
<summary>141 amal</summary>

| Amal | Rad etish | Muvaffaqiyatli javob | Farq № |
| --- | --- | --- | --- |
| `DELETE /api/v1/device/files/:fileId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/device/help-request` | bir xil | ikkalasi | — |
| `DELETE /api/v1/devices/:deviceId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/devices/:deviceId/mesh-binding` | bir xil | Go PG sinovi | — |
| `DELETE /api/v1/enrollments/:enrollmentId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/help-requests/:helpRequestId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/lesson-files/:fileId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/lessons/:lessonId/restart` | bir xil | ikkalasi | — |
| `DELETE /api/v1/lessons/:lessonId/show` | bir xil | ikkalasi | — |
| `DELETE /api/v1/power-schedules/:id` | bir xil | ikkalasi | — |
| `DELETE /api/v1/remote-sessions/:sessionId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/rooms/:roomId/teachers/:userId` | bir xil | ikkalasi | — |
| `DELETE /api/v1/software/packages/:id` | bir xil | ikkalasi | — |
| `DELETE /api/v1/users/:userId/roles/:assignmentId` | bir xil | ikkalasi | — |
| `GET /api/v1/account-actions` | bir xil | ikkalasi | — |
| `GET /api/v1/account-actions/:id` | bir xil | ikkalasi | — |
| `GET /api/v1/account-actions/inventory` | bir xil | ikkalasi | 7 |
| `GET /api/v1/audit-events` | bir xil | ikkalasi | 15 |
| `GET /api/v1/campus-hubs` | bir xil | ikkalasi | — |
| `GET /api/v1/campus-hubs/:id` | bir xil | ikkalasi | — |
| `GET /api/v1/campus-hubs/:id/actions` | bir xil | ikkalasi | 9 |
| `GET /api/v1/campus-hubs/:id/audit` | bir xil | ikkalasi | — |
| `GET /api/v1/campus/packages/:sha256` | bir xil | ikkalasi (xulosa) | — |
| `GET /api/v1/commands/:commandId` | bir xil | ikkalasi | — |
| `GET /api/v1/device/commands` | bir xil | ikkalasi | — |
| `GET /api/v1/device/files/:fileId` | bir xil | ikkalasi | — |
| `GET /api/v1/device/helper/account-action` | bir xil | ikkalasi | — |
| `GET /api/v1/device/helper/lock-state` | bir xil | ikkalasi | — |
| `GET /api/v1/device/helper/packages/:sha256` | bir xil | ikkalasi | — |
| `GET /api/v1/device/helper/policy` | bir xil | ikkalasi | — |
| `GET /api/v1/device/helper/software-action` | bir xil | ikkalasi | — |
| `GET /api/v1/device/mesh-agent` | bir xil | Go PG sinovi | — |
| `GET /api/v1/device/policy` | bir xil | ikkalasi | — |
| `GET /api/v1/device/show` | bir xil | ikkalasi | — |
| `GET /api/v1/device/wallpaper/:sha256` | bir xil | ikkalasi | — |
| `GET /api/v1/devices/:deviceId/recordings` | bir xil | ikkalasi | 7 |
| `GET /api/v1/events` | bir xil | ikkalasi | — |
| `GET /api/v1/healthz` | bir xil | ikkalasi | — |
| `GET /api/v1/lesson-files/:fileId/content` | bir xil | ikkalasi | — |
| `GET /api/v1/lessons/:lessonId` | bir xil | ikkalasi | — |
| `GET /api/v1/lessons/:lessonId/devices/:deviceId/thumbnail` | bir xil | ikkalasi | — |
| `GET /api/v1/lessons/:lessonId/policy` | bir xil | ikkalasi | — |
| `GET /api/v1/me` | bir xil | ikkalasi | — |
| `GET /api/v1/media` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/app-block-suspensions` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/baseline` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/baseline/impact` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/baseline/versions` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/status` | bir xil | ikkalasi | — |
| `GET /api/v1/policies/wallpaper-image/:sha256` | bir xil | ikkalasi | — |
| `GET /api/v1/power-actions` | bir xil | ikkalasi | — |
| `GET /api/v1/power-actions/:id` | bir xil | ikkalasi | — |
| `GET /api/v1/power-schedules` | bir xil | ikkalasi | — |
| `GET /api/v1/recordings/:id/content` | bir xil | ikkalasi | — |
| `GET /api/v1/remote-sessions/:sessionId` | bir xil | ikkalasi | — |
| `GET /api/v1/rooms/:roomId/devices` | bir xil | ikkalasi | — |
| `GET /api/v1/rooms/:roomId/lesson-files` | bir xil | ikkalasi | — |
| `GET /api/v1/rooms/:roomId/lessons/active` | bir xil | ikkalasi | — |
| `GET /api/v1/rooms/:roomId/recordings` | bir xil | ikkalasi | 7 |
| `GET /api/v1/rooms/:roomId/restart` | bir xil | ikkalasi | — |
| `GET /api/v1/rooms/:roomId/teachers` | bir xil | ikkalasi | — |
| `GET /api/v1/sites` | bir xil | ikkalasi | — |
| `GET /api/v1/sites/:siteId/devices` | bir xil | ikkalasi | — |
| `GET /api/v1/sites/:siteId/enrollments` | bir xil | ikkalasi | — |
| `GET /api/v1/sites/:siteId/enrollments/chromeos` | bir xil | ikkalasi | — |
| `GET /api/v1/sites/:siteId/mesh-nodes` | bir xil | Go + MeshCentral | — |
| `GET /api/v1/sites/:siteId/rooms` | bir xil | ikkalasi | — |
| `GET /api/v1/software/actions` | bir xil | ikkalasi | — |
| `GET /api/v1/software/actions/:id` | bir xil | ikkalasi | — |
| `GET /api/v1/software/packages` | bir xil | ikkalasi | — |
| `GET /api/v1/users` | bir xil | ikkalasi | — |
| `PATCH /api/v1/power-schedules/:id` | bir xil | ikkalasi | 6 |
| `PATCH /api/v1/rooms/:roomId` | bir xil | ikkalasi | — |
| `PATCH /api/v1/sites/:siteId` | bir xil | ikkalasi | — |
| `PATCH /api/v1/users/:userId` | bir xil | ikkalasi | — |
| `POST /api/v1/account-actions` | bir xil | ikkalasi | — |
| `POST /api/v1/account-actions/preview` | bir xil | ikkalasi | 7 |
| `POST /api/v1/auth/login` | bir xil | ikkalasi | — |
| `POST /api/v1/auth/logout` | bir xil | ikkalasi | — |
| `POST /api/v1/auth/password` | bir xil | ikkalasi | — |
| `POST /api/v1/campus-hubs/:id/actions` | bir xil | ikkalasi | — |
| `POST /api/v1/campus-hubs/:id/actions/:actionId/cancel` | bir xil | ikkalasi | — |
| `POST /api/v1/campus-hubs/:id/revoke` | bir xil | ikkalasi | — |
| `POST /api/v1/campus-hubs/pairings` | bir xil | ikkalasi | — |
| `POST /api/v1/campus/claim` | bir xil | ikkalasi (xulosa) | — |
| `POST /api/v1/campus/sync` | bir xil | ikkalasi | — |
| `POST /api/v1/device/commands/:commandId/receipt` | bir xil | ikkalasi | — |
| `POST /api/v1/device/files` | bir xil | ikkalasi | 8 |
| `POST /api/v1/device/heartbeat` | bir xil | ikkalasi | — |
| `POST /api/v1/device/help-request` | bir xil | ikkalasi | — |
| `POST /api/v1/device/mesh-binding/auto` | bir xil | Go PG sinovi | — |
| `POST /api/v1/device/recordings` | bir xil | ikkalasi | 8 |
| `POST /api/v1/device/thumbnails` | bir xil | ikkalasi | — |
| `POST /api/v1/devices/:deviceId/remote-sessions` | bir xil | Go PG sinovi | — |
| `POST /api/v1/enrollments` | bir xil | ikkalasi | — |
| `POST /api/v1/enrollments/batch` | bir xil | ikkalasi | — |
| `POST /api/v1/enrollments/chromeos` | bir xil | ikkalasi | — |
| `POST /api/v1/enrollments/chromeos/:tokenId/revoke` | bir xil | ikkalasi | — |
| `POST /api/v1/enrollments/claim` | bir xil | ikkalasi | — |
| `POST /api/v1/lessons/:lessonId/commands` | bir xil | ikkalasi | — |
| `POST /api/v1/lessons/:lessonId/end` | bir xil | ikkalasi | — |
| `POST /api/v1/lessons/:lessonId/files` | bir xil | ikkalasi | 8 |
| `POST /api/v1/lessons/:lessonId/remote-sessions` | bir xil | Go + MeshCentral | — |
| `POST /api/v1/lessons/:lessonId/restart` | bir xil | ikkalasi | — |
| `POST /api/v1/lessons/:lessonId/show` | bir xil | ikkalasi | — |
| `POST /api/v1/lessons/:lessonId/show/renew` | bir xil | ikkalasi | — |
| `POST /api/v1/policies/app-block-suspensions` | bir xil | ikkalasi | — |
| `POST /api/v1/policies/app-block-suspensions/:id/cancel` | bir xil | ikkalasi | — |
| `POST /api/v1/policies/baseline/versions/:id/restore` | bir xil | ikkalasi | — |
| `POST /api/v1/policies/wallpaper-image` | bir xil | ikkalasi | 8 |
| `POST /api/v1/power-actions` | bir xil | ikkalasi | — |
| `POST /api/v1/power-actions/:id/cancel` | bir xil | ikkalasi | — |
| `POST /api/v1/power-actions/preview` | bir xil | ikkalasi | — |
| `POST /api/v1/power-schedules` | bir xil | ikkalasi | 6 |
| `POST /api/v1/remote-sessions/:sessionId/renew` | bir xil | Go + MeshCentral | — |
| `POST /api/v1/remote-sessions/:sessionId/ticket` | bir xil | Go + MeshCentral | — |
| `POST /api/v1/rooms/:roomId/lessons` | bir xil | ikkalasi | — |
| `POST /api/v1/sites` | bir xil | ikkalasi | — |
| `POST /api/v1/sites/:siteId/rooms` | bir xil | ikkalasi | — |
| `POST /api/v1/software/actions` | bir xil | ikkalasi | — |
| `POST /api/v1/software/actions/:id/cancel` | bir xil | ikkalasi | — |
| `POST /api/v1/software/actions/:id/resume` | bir xil | ikkalasi | — |
| `POST /api/v1/software/actions/preview` | bir xil | ikkalasi | — |
| `POST /api/v1/software/packages` | bir xil | ikkalasi | — |
| `POST /api/v1/users` | bir xil | ikkalasi | — |
| `POST /api/v1/users/:userId/password-reset` | bir xil | ikkalasi | — |
| `POST /api/v1/users/:userId/roles` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/capabilities` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/files/:fileId/content` | bir xil | ikkalasi | 8 |
| `PUT /api/v1/device/helper/account-action/:id/result` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/helper/policy/receipt` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/helper/software-action/:id/result` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/helper/status` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/policy/receipt` | bir xil | ikkalasi | — |
| `PUT /api/v1/device/recordings/:id/content` | bir xil | ikkalasi | 8 |
| `PUT /api/v1/devices/:deviceId/mesh-binding` | bir xil | Go + MeshCentral | — |
| `PUT /api/v1/devices/:deviceId/room` | bir xil | ikkalasi | — |
| `PUT /api/v1/lessons/:lessonId/policy` | bir xil | ikkalasi | 13 |
| `PUT /api/v1/policies/baseline` | bir xil | ikkalasi | 13, 14 |
| `PUT /api/v1/rooms/:roomId/teachers/:userId` | bir xil | ikkalasi | — |
| `PUT /api/v1/sites/:siteId/mesh-domain` | bir xil | ikkalasi | — |

</details>

### C bosqichida qilinmagan tekshiruvlar

Fizik Windows, amd64 image yig‘ish, MeshCentral’li Compose to‘plamini ishga tushirish, yuk sinovi va NestJS zaxirasisiz veb-panel sinovi bajarilmadi. Electron Companion (`companion-e2e`), desktop (`desktop-e2e`) va ChromeOS (`chromeos-e2e`) sinovlarida Go rejimi yo‘q: ular Go hubiga qarshi yugurilmagan. Go’da kechikkan audit qatorini markazga qayta yuborish uchun alohida test yo‘q (NestJS’da bor). B06 va 18 ta qabul mezoni ochiq qoladi.

## D. Yangi mijozlar: birga sinash (D09)

2026-12-23, `integration/migration` shoxi (push va merge qilinmagan). `apps/api/test/migration/d09-classroom.e2e.ts` bitta darsda A xonasidagi uchta va B xonasidagi bitta .NET agentini (ekransiz `DeviceHost`) va .NET o'qituvchi mijozini birga yurgizadi. NestJS va Go hubida o'tdi.

| Bo'lim | Tekshirilgani |
| --- | --- |
| Darsga kirish va chiqish | Har qurilma faqat o'z xonasining darsini oladi. Dars tugagach qulf tushadi, miniatura soketi yopiladi, yozuv va namoyish to'xtaydi |
| Yordam | So'rovni faqat dars egasi yopadi; shu xonaga biriktirilgan boshqa o'qituvchi va boshqa xona o'qituvchisi `403` oladi |
| Xabar va fayl | A dagi uch qurilma `succeeded`, material uch papkaga bir xil SHA-256 bilan tushadi, topshiriq A darsiga yoziladi. B o'qituvchisi A darsiga xabar va fayl yubora olmaydi |
| Namoyish | Ruxsatni faqat A qurilmalari oladi |
| Chegara va takror | Boshqa xonaga buyruq nishoni 0. Kvitansiyasi «yo'qolgan» xabar va fayl buyrug'i qayta berilganda qurilma ularni takrorlamaydi |

Sinovning o'zi nuqsonni tutishi uch ataylab buzilgan nusxada tekshirildi (NestJS hubida): yordamni har o'qituvchi yopadigan hub, xabarni hamma qurilmaga yuboradigan hub va qayta berilgan xabarni qayta ko'rsatadigan agent. Uchalasida ham sinov yiqildi. Mahsulot kodida tuzatish kerak bo'lmadi; birinchi yurishdagi yiqilish sinovning o'z xatosi edi (hub `message.show` ni `acknowledged` holatida qayta bermaydi).

Chegaralari: oynalar, ekran olish va video o'rnida `DeviceHost` qatorlari va sintetik kadrlar ishlaydi, LiveKit o'rnida soxta xona xizmati. Windows kodi va haqiqiy SFU bu sinovda yo'q. Bu Mac'dagi mashq: hech bir mezonni yopmaydi.

**Topilgan, hal qilinmagan:** o'qituvchi yozuvli darsni muddatidan oldin tugatsa, dars tugashidan keyin tugaydigan bo'lakni hub `403` bilan rad etadi va qurilma uni o'chiradi (hub bo'lak boshidan oxirigacha dars va ruxsat ichida bo'lishini tekshiradi, ADR 0030). Sinov xostining sintetik yozuvchisi bilan o'lchandi: NestJS hubida har agentda 1–2 bo'lak, Go hubida 1 bo'lak yo'qoldi. Ishlab chiqarishda bo'lak 60 s, shuning uchun darsning oxiri shuncha qisqarishi mumkin. ADR 0030 «oxirgi to'liq bo'lmagan segment ham yuboriladi» deydi: yuboriladi, lekin qabul qilinmaydi. v1 hub xatti-harakati D bosqichida o'zgartirilmaydi, qaror egasida ([runbook](../../poc/migration-d-windows.md), 7.10).

Fizik Windows tekshiruvlari [bitta runbook'ga](../../poc/migration-d-windows.md) yig'ildi. Hammasi ochiq.

## E. Reliz va migratsiya: S1 tayyorgarligi

2026-12-23, `integration/migration` shoxi (push va merge qilinmagan). E01–E06 ning lokal qismi shu shoxda birlashgan. Haqiqiy uskunada hech narsa bajarilmadi: `node scripts/poc/criteria.mjs gate E07` kod 1 beradi, `B06.*` va `E07.*` ning hammasi `not_tested`.

### Lokal regressiya

Birlashgan daraxt (`303a57e`), bitta Mac, lab PostgreSQL 17 va pinlangan MeshCentral. Bu mashq: hech bir mezon yoki darvozani yopmaydi.

| Tekshiruv | Natija |
| --- | --- |
| `pnpm typecheck`, `pnpm lint` | xatosiz |
| `vitest --project unit` | 217 fayl, 2753 o‘tdi, 1 o‘tkazib yuborildi (haqiqiy macOS paketi) |
| `go test -race` va `go vet`, `apps/hub-go` | 395 o‘tdi, 0 yiqildi, 0 o‘tkazib yuborildi |
| `vitest --project migration`, hamma `MIGRATION_*` berilgan | 53 fayl, 150 o‘tdi, 9 o‘tkazib yuborildi (E01 ning hali yozilmagan yoki shartli bandlari); majburiy 51 faylda o‘tmagani 0 |
| `pnpm test:e2e`, Go va NestJS hubida | 29/29 va 29/29 |
| `pnpm test:contract` | 72/72 |
| `check-wine.sh`: standart, `release`, `rollback` (x64 Wine) | uchalasi o‘tdi |
| .NET portable tekshiruvlari va ARM64 Wine | o‘tdi; Wine’da 7 `SKIP` (H.264 kodlovchi, DACL, recovery, quvur bayrog‘i, ishlayotgan xizmat) |
| Python `tests/migration` (14 fayl) | 342 test, hammasi o‘tdi |
| `matrix.mjs`, `criteria.mjs`, `gate E07` | ok, ok, kod 1 (kutilgan) |

### S1 tartibi

Vaqtlar taxminiy, o‘lchanmagan. Tayyorgarlik, qadamlar va har birining dalili: [E runbook, «S1»](../../poc/migration-e-release.md#s1--qoshma-sessiya-tartibi).

| № | Qadam | Taxminiy vaqt |
| --- | --- | --- |
| 1 | B06 | 2 soat |
| 2 | D bosqichining fizik sinovlari ([`migration-d-windows.md`](../../poc/migration-d-windows.md), hammasi ochiq) | 4–6 soat |
| 3 | E01 fizik bandlari | 4 soat |
| 4 | E02 imzolarini Windows’da oflayn tekshirish | 1 soat |
| 5 | E04 (Pro va Home) | 2–3 soat |
| 6 | E05 | 2 soat |
| 7 | E06 | 1 soat |
| 8 | E03 (parallel mumkin) | 1–2 soat |
| 9 | Dalil va `gate E07` | 1 soat |

Ochiq: `E07.p1` hozirgi matn bo‘yicha yopilmaydi, chunki 10 va 11-bandlarning fizik qadami `gate E07` dan keyingi S3 ga bog‘langan. Sessiyadan oldin imzolangan N va N−1 (tashkilot sertifikati hali yo‘q) kerak.

## Navbatdagi qabul

1. A01/A03 uchun fizik xona inventarini tekshirish va 30 ta PC bilan tugmadan tasdiqqacha vaqt, video, CPU hamda RAMni o‘lchash.
2. A05 uchun faqat ruxsatli darsdagi ko‘rinadigan indikatorni, oflayn kirishni, dars tugashini va qayta ishga tushishni pilot Windows qurilmasida tekshirish.
3. B02–B04 uchun fizik Windows x64 mashinasida ekrandan ekrangacha kechikishni, xizmatning 15 daqiqalik CPU/RAM sarfini, imzolangan paketning oflayn o‘rnatilishi va avvalgi versiyaga qaytishini tekshirish.
4. B06 qarori ochiq. Unix oynasi va Linux paketlash sinovlari qayd etildi. Egasining qaroriga ko‘ra C bosqichi bu qabuldan oldin bajarildi; rejadagi video, mijoz va o‘rnatish sinovlarining qabul natijalari hali kerak.
