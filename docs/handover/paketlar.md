# Paketlar, imzolovchi va saqlash joyi

**Holat: yakuniy N va N−1 relizlari yo'q.** Tashkilot sertifikati olinmagan, shuning uchun quyidagi kataklar bo'sh. Imzosiz yoki lab imzoli (`signer: "lab"`) reliz bu yerga yozilmaydi.

## Oflayn tashuvchiga nima yoziladi

Reliz katalogi standart holatda `~/.netschool/releases/<rol>-<versiya>`. Har rol va har versiya (N, N−1) uchun:

- `release-manifest.json`;
- `setup/NetSchool-<Rol>-Setup.exe`;
- `staged/NetSchool-<Rol>.msi` va `staged/manifest.json`;
- `netschool-<versiya>.nsu` (faqat talaba).

Bundan tashqari: `verify` da ishlatilgan ildiz sertifikatlari va CRL fayllari (ochiq qism), hamda hub manbasi (quyida). Noshir izi (`publisherSha256`) IT mas'uliga tashuvchidan **alohida** kanal orqali beriladi.

Maxfiy kalit, PIN, parol va `infra/compose/secrets/` bu tashuvchiga **yozilmaydi** ([kalitlar](tiklash.md)).

**Hub.** Hubning reliz manifesti yo'q: u manbadan hub kompyuterida `docker compose up -d --build` bilan yig'iladi. N va N−1 commit xeshlari yoziladi, manba `git bundle create <fayl> <shox>` bilan beriladi. Bundle ichida MeshCentral submodule'i, agent keshi (`infra/meshcentral/agent-cache`), Docker imijlari va npm/Go paketlari **yo'q**: hubni qayta yig'ish internet talab qiladi.

## Yakuniy relizlar

Qiymatlar `release-manifest.json` maydonlaridan ko'chiriladi.

| Maydon | Talaba N | Talaba N−1 | O'qituvchi N | O'qituvchi N−1 |
| --- | --- | --- | --- | --- |
| `version` | | | | |
| `commit` | | | | |
| `signer` | | | | |
| `publisherSha256` | | | | |
| `setupSha256` | | | | |
| `msiSha256` | | | | |
| `nsuSha256` | | | yo'q | yo'q |
| `timestamped` | | | | |
| `release` | | | | |
| `release-manifest.json` SHA-256 | | | | |

| Hub | N | N−1 |
| --- | --- | --- |
| Git commit | | |
| Hub turi (Go yoki NestJS, `F07.reja` bo'yicha) | | |

## Imzolovchi

Sertifikat turi egasining qarori ([F07 shabloni, §7](../poc/templates/f07-decision.md)). `pkcs11` va `signtool` yo'llari haqiqiy sertifikat bilan hali ishga tushirilmagan ([o'qituvchi paketi](../../packaging/windows/teacher/README.md)).

- Sertifikat egasi (subject):
- Token va PIN egasi (rol):
- `sign --release` ni yurgizgan rol:
- `publisherSha256` ni paketlardan mustaqil tasdiqlagan rol:

## Oflayn saqlash joyi

- Tashuvchi turi (shifrlangan):
- Joyi (xona yoki seyf, fayl yo'li emas):
- Mas'ul rol:
- Ikkinchi nusxa joyi:

## Tekshirish

### 1. Tashuvchiga yozishdan oldin (reliz mashinasi, toza repo)

`$d` reliz katalogi, `$publisher_sha256` mustaqil tasdiqlangan iz, qolgan to'rttasi repodan tashqaridagi sertifikat va CRL fayllari. O'qituvchi uchun `--role teacher`.

```sh
node scripts/release-dotnet.mjs verify --role student --dir "$d" --release --publisher-sha256 "$publisher_sha256" \
  --ca "$ca_pem" --crl "$crl_pem" --tsa-ca "$tsa_ca_pem" --tsa-crl "$tsa_crl_pem"
node scripts/release-dotnet.mjs bundle --role student --dir "$d" --release --publisher-sha256 "$publisher_sha256" \
  --ca "$ca_pem" --crl "$crl_pem" --tsa-ca "$tsa_ca_pem" --tsa-crl "$tsa_crl_pem"
shasum -a 256 "$d/release-manifest.json"
```

`bundle` faqat talaba uchun, egasi ishtirokida (yangilash kalitini o'qiydi). Xeshni **oxirgi** qadamdan keyin oling: `bundle` manifestga `nsuSha256` qo'shadi. Shundan keyin shu katalogda `verify` ni qayta yurgizmang: u manifestni `nsuSha256` siz qayta yozadi va xesh o'zgaradi.

### 2. Qabul qilishda (IT mas'uli, tarmoqdan uzilgan Windows x64)

`check-signed.ps1` repo nusxasidan olinadi (tashuvchidagi git bundle). Oflayn tekshiruv uchun Windows ishonch omborida imzo zanjirining ildizi va **dolzarb CRL** oldindan turishi kerak, aks holda to'g'ri paket ham rad etiladi ([o'qituvchi paketi](../../packaging/windows/teacher/README.md)).

1. `Get-FileHash` bilan `release-manifest.json` xeshini yuqoridagi jadvalga solishtiring.
2. Har rol va versiya uchun imzo va xeshlarni tekshiring. `$release` shu relizning tashuvchidagi katalogi, uchta xesh jadvaldan, `-Role` `Student` yoki `Teacher`:

```powershell
powershell -ExecutionPolicy Bypass -File .\packaging\windows\teacher\check-signed.ps1 -Role Teacher `
  -Setup "$release\setup\NetSchool-Teacher-Setup.exe" -Msi "$release\staged\NetSchool-Teacher.msi" `
  -SetupSha256 $setupSha256 -MsiSha256 $msiSha256 -PublisherSha256 $publisherSha256
```

Chiqish kodi 0 bo'lmaguncha paket o'rnatilmaydi. Rad etish paket buzilganini isbotlamaydi: avval ombordagi ildiz va CRL ni tekshiring. Skript haqiqiy imzolangan paket bilan jismoniy Windows'da hali sinalmagan.
