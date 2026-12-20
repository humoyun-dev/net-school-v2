# B04 · Companion profilini o‘rnatishdan oldin tekshirish

`CompanionProfile.InspectWindowsMachine()` Windows’ning umumiy dastur ma’lumotlari katalogidan `NetSchool\companion` yo‘lini oladi. Standart manzil `%ProgramData%\NetSchool\companion`. Sinovlarda `Inspect(absoluteDirectory)` vaqtinchalik katalogni qabul qiladi.

| Natija | Shart | O‘rnatuvchi qarori |
| --- | --- | --- |
| `Clean` | Profil katalogi yo‘q yoki bo‘sh | Companion profili topilmadi. Helper va MeshAgent holati alohida tekshiriladi. |
| `Installed` | `device.json` tanildi, `device.key` oddiy, bo‘sh bo‘lmagan fayl, ixtiyoriy `hub-ca.pem` sintaktik yaroqli | Mavjud fayllar va qaytgan `DeviceId` saqlanadi. |
| `Blocked` | Qisman yozuv, begona fayl, noma’lum sxema, buzilgan ochiq ma’lumot, havola yoki tekshiruv xatosi | O‘rnatish to‘xtaydi. Administrator mavjud holatni tekshiradi. |

[Machine store](../../../apps/companion/src/core/machine-store.ts) va [enroll](../../../apps/companion/src/core/enroll.ts) versiya maydonisiz beshta satr yozadi. `hubOrigin` kanonik HTTPS origin, `deviceId` va `siteId` UUID, `publicKey` Ed25519 ochiq kalitining SPKI DER ko‘rinishi (base64url), `enrolledAt` vaqt mintaqali ISO sana-vaqt. `device.json` oxirida atomik almashtiriladi. Qolgan `.tmp` yoki eski `helper.key` ham tekshiruvni to‘xtatadi. JSON va CA uchun o‘qish chegarasi har biriga 1 MiB. [ADR 0009](../../../docs/adr/0009-companion.md)

`Installed` mahalliy fayllar tuzilishini bildiradi. Kalit faylidan faqat metama’lumot olinadi. Kalit juftining mosligini Companion ishga tushganda tekshiradi. Qurilma hubda hali faol ekanini tarmoq qaytganda autentifikatsiyalangan so‘rov tasdiqlaydi. [ADR 0031](../../../docs/adr/0031-one-step-setup.md)

## Sinov

Repo ildizidan ishga tushiring. SDK obrazi mahalliy Docker keshida bo‘lishi kerak. Konteyner imtiyozsiz ishlaydi, repo faqat o‘qish uchun ulangan. Sinov yopiq kalit o‘rniga o‘qish huquqi olib tashlangan sun’iy fayl qo‘yadi.

```sh
docker run --rm --network none --user 65534:65534 \
  -e HOME=/tmp -e DOTNET_NOLOGO=1 -v "$PWD:/src:ro" -w /src \
  mcr.microsoft.com/dotnet/sdk:10.0 \
  dotnet run --artifacts-path /tmp/build --file tests/migration/SetupPreflightContract.cs
```

## Oflayn MSI uchun qolgan ish

Windows x64 uchun .NET muhiti va barcha zarur tarkibiy qismlarni paketga qo‘shish, Setup.exe va MSI yaratish, ikkalasini Authenticode bilan imzolash hamda imzolarini tekshirish kerak. Paket mavjud helper va MeshAgent’ni aniqlashi, profil katalogini MSI almashtiradigan yoki qaytishda o‘chiradigan fayllardan tashqarida saqlashi kerak. Imtiyozli o‘rnatuvchi katalog egasi va ACL, havolalar (shu jumladan hard link) hamda tekshiruvdan foydalanishgacha profil o‘zgarmasligini ta’minlashi kerak.

Qabul sinovi .NET oldindan o‘rnatilmagan, tarmoqdan uzilgan Windows x64 tizimida ikkala paket orqali toza o‘rnatish, mavjud qurilmani yangilash, qayta ishga tushirish va muvaffaqiyatsiz yangilanishdan qaytishni qamraydi. Yangilanish va qaytishdan keyin avvalgi identifikator hamda kalit bilan ishlashini, tarmoq tiklangach aynan o‘sha hub yozuviga ulanishini tekshirish qoladi.
