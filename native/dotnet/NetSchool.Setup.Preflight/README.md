# B04 · Companion profilini o‘rnatishdan oldin tekshirish

`CompanionProfile.InspectWindowsMachine()` Windows’ning umumiy dastur ma’lumotlari katalogidan `NetSchool\companion` yo‘lini oladi. Standart manzil `%ProgramData%\NetSchool\companion`. Sinovlarda `Inspect(absoluteDirectory)` vaqtinchalik katalogni qabul qiladi.

| Natija | Shart | O‘rnatuvchi qarori |
| --- | --- | --- |
| `Clean` | Profil katalogi yo‘q yoki bo‘sh | Companion profili topilmadi. Helper va MeshAgent holati alohida tekshiriladi. |
| `Installed` | `device.json` tanildi, `device.key` oddiy, bo‘sh bo‘lmagan fayl, ixtiyoriy `hub-ca.pem` sintaktik yaroqli | Mavjud fayllar va qaytgan `DeviceId` saqlanadi. |
| `Blocked` | Qisman yozuv, begona fayl, noma’lum sxema, buzilgan ochiq ma’lumot, havola yoki tekshiruv xatosi | O‘rnatish to‘xtaydi. Administrator mavjud holatni tekshiradi. |

[Machine store](../../../apps/companion/src/core/machine-store.ts) va [enroll](../../../apps/companion/src/core/enroll.ts) versiya maydonisiz beshta satr yozadi. `hubOrigin` kanonik HTTPS origin, `deviceId` va `siteId` UUID, `publicKey` Ed25519 ochiq kalitining SPKI DER ko‘rinishi (base64url), `enrolledAt` vaqt mintaqali ISO sana-vaqt. `device.json` oxirida atomik almashtiriladi. Qolgan `.tmp` yoki eski `helper.key` ham tekshiruvni to‘xtatadi. JSON va CA uchun o‘qish chegarasi har biriga 1 MiB. [ADR 0009](../../../docs/adr/0009-companion.md)

`Installed` mahalliy fayllar tuzilishini bildiradi. Setup o‘rnatish oldidan va keyin holatni solishtiradi. Bir xil qurilma IDsi saqlanganda ham `device.json` yoki CA fayli baytlarining almashishi, kalit fayli hajmi yoki oxirgi yozilgan vaqtining o‘zgarishi aniqlanadi. Kalit faylidan faqat metama’lumot olinadi. Kalit juftining mosligini Companion ishga tushganda tekshiradi. Qurilma hubda hali faol ekanini tarmoq qaytganda autentifikatsiyalangan so‘rov tasdiqlaydi. [ADR 0031](../../../docs/adr/0031-one-step-setup.md)

## Sinov

Repo ildizidan ishga tushiring. SDK obrazi mahalliy Docker keshida bo‘lishi kerak. Konteyner imtiyozsiz ishlaydi, repo faqat o‘qish uchun ulangan. Sinov yopiq kalit o‘rniga o‘qish huquqi olib tashlangan sun’iy fayl qo‘yadi.

```sh
docker run --rm --network none --user 65534:65534 \
  -e HOME=/tmp -e DOTNET_NOLOGO=1 -v "$PWD:/src:ro" -w /src \
  mcr.microsoft.com/dotnet/sdk:10.0 \
  dotnet run --artifacts-path /tmp/build --file tests/migration/SetupPreflightContract.cs
```

## B04 paketida foydalanish

Talaba Setup dasturi imzo va mahsulotni tekshirgach, profilni hamda mavjud helper va Mesh Agent qaydlarini o‘qiydi. Bloklangan profil bilan o‘rnatish to‘xtaydi. Ro‘yxatdan o‘tgan kompyuterda Setup’ni (`--verify-only` bilan ham) administrator sifatida ishga tushiring: profil katalogini faqat SYSTEM va administratorlar o‘qiydi, huquqsiz Setup shuni aytib to‘xtaydi. MSI profil katalogiga fayl yozmaydi. O‘rnatish yakunida Setup shu holatlarni takror solishtiradi. [Windows x64 talaba paketi](../../../packaging/windows/student/README.md)

Kalit faylining hajmi va vaqti uning ichidagi kalitni tasdiqlashga yetmaydi. Yangilash va qaytishdan keyin aynan shu qurilma IDsi bilan yuborilgan imzoli xabarni hub qabul qilishi Windows pilotida tekshiriladi.
