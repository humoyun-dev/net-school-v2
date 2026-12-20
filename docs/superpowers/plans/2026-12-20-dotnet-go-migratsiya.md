# .NET va Go migratsiyasining boshlanishi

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

Baza uzilganda javob `503`, MeshCentral uzilib baza ishlaganda `200`. Kampusning oxirgi sinxronlashuvi 180 soniya oldin bo‘lsa `central: ok`, shu chegaradan bir millisekund o‘tsa `stale`. Bu kesim marshrutning HTTP kodi va tanasini qamraydi. Umumiy HTTP middleware, jumladan korrelyatsiya sarlavhasi, Go API yig‘ilganda alohida tekshiriladi.

Repo ildizidan, `TEST_DATABASE_URL` alohida sinov PostgreSQL 17 bazasiga o‘rnatilgan holda:

```sh
pnpm exec vitest run --project unit apps/api/test/health.test.ts
(cd apps/hub-go && go test ./...)
dotnet run --file tests/migration/HealthContract.cs -- tests/migration/healthz.json
```

## Mahalliy sinov dalili

Boshlang‘ich versiya `9e9137c`, 2026-12-20/21. NestJS health sinovlari PGlite va alohida PostgreSQL 17 bazasida o‘tdi. Go 1.26 va .NET 10 bir xil yetti namunadan o‘tdi. Qo‘shimcha jonli tekshiruvda .NET mijozi vaqtinchalik sinov CA orqali Go ishlovchisiga HTTPS bilan ulanib, PostgreSQL ishlayotganini ko‘rdi. Windows paketi hali sinalmagan.

A05 uchun `apps/api/test/{recordings-admin,recordings-device}.test.ts` va `apps/companion/test/{recording,recorder-indicator}.test.ts` to‘plamlaridagi 74 ta test o‘tdi. Ekrandagi belgini haqiqiy darsda ko‘rish alohida qabul dalilini talab qiladi.

## A04. Sessiya va faol dars

`GET /api/v1/me` sessiyadagi foydalanuvchi, tashkilot, rollar va xonalarni qaytaradi. `GET /api/v1/rooms/{roomId}/lessons/active` uchun dars tugagach `200` va `{"lesson": null}` keladi. Sessiya yo‘q yoki bekor qilingan bo‘lsa `401 unauthenticated` qaytadi. Parolni almashtirishi kerak bo‘lgan o‘qituvchi profilini o‘qiy oladi, dars so‘rovida `403 password_change_required` oladi.

[Jonli sinov](../../../apps/api/test/migration/classroom.e2e.ts) ikkita maktab, xona a’zoliklari, haqiqiy login sessiyalari va sinov darslarini yaratadi. Go sinov klienti HTTP kodi, sarlavhalar va JSON tanasini tekshirish uchun namunalarni o‘qiydi. [.NET mijozi](../../../native/dotnet/NetSchool.Client/ClassroomClient.cs) xuddi shu NestJS hubidan profil va darsni o‘qiydi. Har biri 11 holatdan o‘tadi. Biriktirilmagan, boshqa maktabdagi va noma’lum xona uchun tashqi javob bir xil `403 scope_denied`; har bir rad etish auditda tegishli aktyor, tashkilot, xona va so‘rov identifikatori bilan tekshiriladi.

Repo ildizidan Go 1.26 va .NET 10 SDK bilan ishga tushiring. CI alohida PostgreSQL 17 bazasini ishlatadi. Lokal muhitda `TEST_DATABASE_URL` berilmasa, sinov PGlite yaratadi.

```sh
pnpm exec vitest run --project migration
```

2026-12-21 kuni bu sinov PostgreSQL 17 va PGlite bilan o‘tdi. .NET mijozida boshqa xonaning darsi, tugagan dars va `lesson` maydoni tushib qolgan javob ham alohida rad etildi.

Bu ikki himoyalangan marshrutga hozir NestJS xizmat qiladi. Go serveridagi sessiya, ruxsat tekshiruvi va o‘qish yo‘llari ko‘chirilgach, ayni ssenariylar yangi serverga ham qo‘llanadi.

## Keyingi dalillar

- **A01 va A03.** Xona inventari hamda real 30 ta PC bilan tugmadan tasdiqqacha vaqt, video, CPU va RAM o‘lchovlari kerak.
- **A04.** Keyingi umumiy namunalar qurilma xabarni olgani, uni bajargani, takroriy tasdiq va xona hodisalarining cursor bo‘yicha tartibini qamrashi kerak. Namunalarda `9e9137c` ruxsat qoidalarini saqlash zarur.
- **A05 va A06.** Ekran yozuvi uchun API va Companion regressiyalari mavjud. Fizik Windows’da ruxsatli dars indikatori, oflayn kirish va qayta ishga tushishni alohida tekshirish hamda 24 bandga dalillarni bog‘lash kerak.
