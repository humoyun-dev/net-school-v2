# Windows kompyuterni NetSchool'ga o'rnatish (IT admin uchun)

Holat: tartibning bir qismi bitta Windows 11 Home x64 laptopda sinalgan
([2026-12-07 natijasi](../poc/results/windows-x64-2026-12-07-home-manual.md)). Qayta yuklash, dastur o'rnatish va
dars fayllari hech qaysi kompyuterda sinalmagan. Imzolangan installer yo'q.

## Yangi .NET mijozi (`NetSchool-Student-Setup.exe`)

Oyna bilan: panelda **Kompyuterlar → Kompyuter qo'shish → Butun Windows xonasi** da kod oling. Har kompyuterda `NetSchool-Student-Setup.exe` ni oching, kodni va kompyuter nomini yozing, videolar diskini tanlang va **O'rnatish** ni bosing. Boshqa fayl kerak emas: shu maktab uchun yig'ilgan Setup ichida hub manzili va sertifikati bor (`stage --hub … --hub-ca …`), MeshAgent'ni esa o'rnatuvchining o'zi hubdan oladi.

- Umumiy (hubsiz yig'ilgan) Setup'da manzilni qo'lda yozing va `hub-ca.pem` ni yoniga qo'ying. Kodni ham yozmaslik uchun paneldagi `netschool-sozlama.json` ni yoniga qo'ying: unda xona kodi bor, ish tugagach o'chiring.
- **Kompyuter nomi.** Har kompyuterga boshqa nom bering (15 belgigacha lotin harfi, raqam, chiziqcha): MeshAgent nom bo'yicha bog'lanadi, bir xil nomlilar avtomatik bog'lanmaydi. Nom o'zgarsa oxirida **Hozir qayta yoqish** ni bosing (o'chirib yoqish yetmaydi: Windows'ning tez ishga tushirishi eski nomni saqlab qolishi mumkin); MeshAgent kompyuter qayta yongach 2–4 daqiqada o'zi o'rnatiladi. Domenga ulangan kompyuterning nomini Setup o'zgartirmaydi: hozirgi nomini yozing.
- **Bitta diskdan ko'chirilgan Windows'lar.** 0.9.25 dan boshlab xona kodi ular uchun ham ishlaydi, `sysprep` shart emas. Nusxa NetSchool o'rnatilmagan kompyuterdan olingan bo'lsin: ulangan kompyuterning kaliti ko'chsa hub nusxalarni bitta kompyuter deb biladi.
- **O'zini tuzatish.** Hub bir lahza javob bermasa Setup 3 marta urinadi; Windows boshqa dasturni o'rnatayotgan bo'lsa (1618) 10 daqiqagacha kutadi. MeshAgent o'rnatilmay yoki bog'lanmay qolsa NetSchool xizmati uni fonda o'zi tugatadi (15 daqiqadan 4 soatgacha oraliq bilan), keyin o'chirib tashlansa ham qaytaradi (qaytganda panelda **Ajratish**, keyin **Bog'lash** kerak). `--no-meshagent` bilan o'rnatilgan kompyuterda bunga tegilmaydi. **Istisno:** 0.9.23 va undan eski Setup bu tanlovni yozib qo'ymagan, shuning uchun bunday kompyuter 0.9.24 ga yangilangach MeshAgent o'rnatiladi. Kerak bo'lmasa yangilashdan oldin yangi Setup'ni `--no-meshagent` bilan qayta yurgizing.

- Eski NetSchool'ni (Go helper yoki Electron) o'rnatuvchi o'zi almashtiradi: avval hub saqlangan kalitni tanishi yoki yangi kodni qabul qilishi kerak, aks holda o'rnatuvchi eskisini o'chirmaydi. Lekin yangi xizmat bu paytda o'rnatilgan bo'ladi: saqlangan ulanishi yaroqli Go helper'dan u keyinroq o'zi o'tib, eskisini olib tashlashi mumkin. Saqlangan kalitlar yaramasa (faqat Electron turgan kompyuterda doim shunday) yangi kod kerak: avval kompyuterni paneldan chiqaring, keyin oynada **Boshqa hubga yoki xonaga qayta ulash** ni belgilab kodni kiriting. Himoyalangan papkadagi profil buzuq bo'lsa o'rnatuvchi to'xtaydi va sababini aytadi.
- Videolar diski: `D:` doimiy NTFS bo'lsa tavsiya qilinadi. Yozib bo'lmasa videolar `C:` da saqlanadi va sababi oynada chiqadi. Avvalgi diskda hubga yuborilmagan yozuv bo'lsa disk almashmaydi. Diskni dars yoki imtihon yozilayotganda almashtirmang: bitta video ikki diskka bo'linib qolmasligi hali sinalmagan. Tanlov `%ProgramData%\NetSchool\service\recording-drive` da turadi; o'zgartirish uchun Setup'ni qayta oching.
- Yozuvlar papkasi yashirin, asosiy himoyasi esa ruxsatlar: oddiy foydalanuvchi ocholmaydi, administrator ochadi.
- Oyna va almashtirish haqiqiy Windows'da hali sinalmagan ([runbook](../poc/migration-d-windows.md)).

Buyruq bilan (GPO yoki oynasiz). Panel shu buyruqni ham tayyor beradi. Administrator buyruq satrida, `hub-ca.pem` fayl yonida:

```bat
start /wait "" NetSchool-Student-Setup.exe --hub https://<hub> --token nsk_... --ca hub-ca.pem
```

- Dastur va xizmatni o'rnatadi, kompyuterni ro'yxatdan o'tkazadi, MeshAgent'ni qo'yib bog'laydi. Token `NETSCHOOL_ENROLL_TOKEN` dan ham olinadi. Bayroqlar `setup.cmd` dagidek: `--force`, `--no-meshagent`, `--quiet`. Oynadagi tanlovlar: `--recordings C|D`, `--replace-legacy`, `--name <nom>` (oynasiz yo'lda ixtiyoriy, faqat ro'yxatdan o'tishda ishlaydi).
- Chiqish kodlari pastdagi [jadvaldagidek](#chiqish-kodlari). Qo'shimcha `3010`: kompyuter hubga ulandi, Windows'ni qayta yoqish kerak (nom o'zgargan bo'lsa MeshAgent shundan keyin o'rnatiladi).
- **Birinchi yangilanish.** Administrator qo'lda o'rnatgan kompyuterda oldingi versiya saqlanmaydi, shuning uchun birinchi `.nsu` yangilanishi `no_rollback_package` bilan yiqiladi. Oldini olish: birinchi o'rnatishning o'zini SYSTEM nomidan yurgizing (GPO startup skripti, [talaba paketi](../../packaging/windows/student/README.md)). Allaqachon qo'lda o'rnatilgan kompyuterda o'sha relizning `Setup.exe` si yordam bermaydi (MSI o'tkazib yuboriladi): yangi relizning MSI faylini **Dasturlar → O'rnatish** bilan qo'ying. Ikkalasi ham haqiqiy Windows'da hali tekshirilmagan ([18.14](../poc/migration-d-windows.md)).
- Dastur taqiqi (`os.blockAppInstall`) amalda bo'lishi mumkin bo'lsa fayllarni `%ProgramFiles%` ostidagi papkadan ishga tushiring.
- **Eski NetSchool turgan kompyuterda `--replace-legacy` kerak.** Usiz Go helper bo'lsa Setup hech narsani o'zgartirmaydi, faqat Companion bo'lsa dasturni qo'yadi-yu ro'yxatdan o'tkazmaydi: ikkalasida kod 6. Go helper'li kompyuter yangi mijozga paneldan (**Dasturlar**) o'tadi.
- Faylni reliz mas'uli beradi: [talaba paketi](../../packaging/windows/student/README.md). Qayta ro'yxatdan o'tkazish: [tiklash, 7-bo'lim](../handover/tiklash.md). Fizik sinov qatorlari hali ochiq ([D runbook'i](../poc/migration-d-windows.md)).

Quyidagi `setup.cmd` eski paketga (Companion va Go helper) tegishli.

## Bitta buyruq bilan o'rnatish (`setup.cmd`)

`setup.cmd` bitta buyruq bilan kompyuterni tayyorlaydi: hub sertifikatini ishonchli qiladi, ro'yxatdan o'tkazadi, NetSchool xizmatini (helper) o'rnatadi, MeshAgent'ni hubdan olib o'rnatadi va uni kompyuterga bog'laydi. Qo'lda ham, markazdan ham (GPO, masofaviy PowerShell) ishlaydi. Dizayn: [one-step-setup-design](../superpowers/specs/2026-12-17-one-step-setup-design.md), qaror: [ADR 0031](../adr/0031-one-step-setup.md). **Haqiqiy Windows kompyuterda hali sinalmagan** ([runbook](../poc/results/windows-x64-2026-12-17-setup-manual.md), hamma qator `pending`); imzolangan installer yo'q.

### Shartlar

- Companion paketi (§1) administrator yozadigan, o'quvchi yoza olmaydigan papkaga yoyilgan. Dastur taqiqi (`os.blockAppInstall`) amalda bo'lishi mumkin bo'lsa paketni `%ProgramFiles%` ostiga yoying (masalan `C:\Program Files\NetSchool-paket`), aks holda `.cmd` va MeshAgent `.exe` ishlamaydi (§3).
- Paket yonida `hub-ca.pem` (hub sertifikati ommaviy CA'dan bo'lmasa). `--ca` bo'lsa u Windows ishonch omboriga qo'shiladi: bu teacher ekranini tomosha qilish uchun ham kerak.
- `--ca` nisbiy yo'li avval `setup.cmd` yonidagi paket papkasida qidiriladi, topilmasa joriy papkada (zaxira). Shuning uchun `hub-ca.pem` `setup.cmd` yonida tursa `--ca hub-ca.pem` administrator terminalidan ham, GPO startup skriptidan ham (joriy papka `C:\Windows\System32`) ishlaydi; o'quvchi yoza oladigan papkadagi qo'yilgan fayl paket papkasidagisidan oldin olinmaydi. Fayl ikkala joyda ham yo'q bo'lsa setup 3 kodi bilan tugaydi va tekshirilgan ikkala yo'lni yozadi. Hub sertifikati ommaviy CA'dan bo'lsa `--ca` ni tushirib qoldirish mumkin.
- **Windows xona tokeni:** panelda **Kompyuterlar → Kompyuter qo'shish → Butun Windows xonasi** (bino, xona, muddat kunlarda, kompyuterlar chegarasi). Standart muddat 1 kun (24 soat), kompyuterlar chegarasi 40 (o'zgartirish yoki bo'shatish mumkin). Token `nsk_` bilan boshlanadi, ko'p martalik (bir token butun xona uchun). Oynadagi tayyor buyruq yangi `NetSchool-Student-Setup.exe` uchun (cmd'da). Eski paketda boshidagi butun `start /wait "" NetSchool-Student-Setup.exe` o'rniga `setup.cmd` yozing, bayroqlar bir xil. Bir martalik `nse_` token ham ishlaydi.
- Hubda MeshCentral sozlangan bo'lsin (aks holda MeshAgent berilmaydi, kod 5; "Ko'p bino" pastda).

### Qo'lda (bitta kompyuter)

Administrator buyruq satrida, paket papkasidan:

```bat
setup.cmd --hub https://<hub> --token nsk_... --ca hub-ca.pem
```

Token buyruq qatorida ko'rinadi. Ko'rinmasligi uchun muhit o'zgaruvchisi:

```bat
set "NETSCHOOL_ENROLL_TOKEN=nsk_..."
setup.cmd --hub https://<hub> --ca hub-ca.pem
```

Bayroqlar: `--hub` (majburiy, `https://`), `--token` (yoki `NETSCHOOL_ENROLL_TOKEN`), `--ca <pem>`, `--no-meshagent` (MeshAgent va bog'lashni o'tkazib yuboradi), `--force` (mahalliy holat eskirgan bo'lsa ro'yxatdan o'tish va helper o'rnatishni qayta bajaradi; token kerak; "Xato bo'lsa" pastda), `--quiet` (faqat xatolar chiqadi; so'rov hech qachon yo'q). `--quiet`da ham tashqi buyruq (`certutil`, helper, MeshAgent o'rnatuvchisi) xato bilan tugasa uning stderr'ining oxirgi 20 qatori chiqadi, GPO jurnalida sabab ko'rinsin.

### Markazdan

**GPO startup skripti** (Computer Configuration → Policies → Windows Settings → Scripts → Startup). Skript SYSTEM huquqida ishlaydi (administrator tekshiruvi o'tadi). Paket kompyuterlarga ko'rinadigan va `%ProgramFiles%` ostiga ko'chiriladigan joyda bo'lishi kerak; o'z papkasiga nusxalab ishga tushirish:

```bat
@echo off
set "PKG=C:\Program Files\NetSchool-paket"
if not exist "%PKG%\setup.cmd" robocopy "\\<server>\netschool-paket" "%PKG%" /E /NFL /NDL /NJH /NJS
set "NETSCHOOL_ENROLL_TOKEN=nsk_..."
"%PKG%\setup.cmd" --hub https://<hub> --ca "%PKG%\hub-ca.pem" --quiet
```

**Masofaviy PowerShell** (administrator hisobi, paket kompyuterda allaqachon bor):

```powershell
$token = 'nsk_...'
Invoke-Command -ComputerName PC-01 -ArgumentList $token -ScriptBlock {
  param($token)
  $env:NETSCHOOL_ENROLL_TOKEN = $token
  & 'C:\Program Files\NetSchool-paket\setup.cmd' --hub https://<hub> --ca 'C:\Program Files\NetSchool-paket\hub-ca.pem' --quiet
  $LASTEXITCODE
}
```

Qaytgan son — chiqish kodi (jadval pastda). Ikkala misol ham haqiqiy kompyuterda sinalmagan.

GPO uchun:

- Paket ulushi (`\\<server>\netschool-paket`) **Domain Computers** guruhiga o'qish huquqini bersin (skript kompyuter hisobi, SYSTEM sifatida ishlaydi; faqat foydalanuvchilarga ochiq ulush ishlamaydi).
- **Computer Configuration → Administrative Templates → System → Logon → Always wait for the network at computer startup and logon** yoqilsin: aks holda skript tarmoq tayyor bo'lmasdan ishga tushib ulushga yetmaydi.
- Eng yomon holat: helper o'rnatuvchisi 5 daqiqa + MeshAgent o'rnatuvchisi 5 daqiqa + bog'lash 2 daqiqa, ya'ni ~12 daqiqadan oshishi mumkin. Startup skriptlari uchun standart kutish chegarasi undan kam bo'lishi mumkin: **Computer Configuration → Administrative Templates → System → Group Policy → Specify maximum wait time for Group Policy scripts** qiymatini kamida 900 soniyaga ko'taring, yoki skriptni GPO'dan emas, SYSTEM sifatida ishlaydigan rejalashtirilgan vazifadan (Scheduled Task, startda) ishga tushiring.

### Nima bo'ladi (tartib)

1. Administrator tekshiruvi (`net session`). Administrator emas bo'lsa chiqish kodi 2.
2. `--ca` bo'lsa: `certutil -addstore -f Root <ca>`.
3. Ro'yxatdan o'tish. Allaqachon ro'yxatdan o'tgan bo'lsa o'tkazib yuboriladi (token ham kerak emas), lekin avval saqlangan kalit bilan hubga imzolangan so'rov yuboriladi: hub kompyuterni tanimasa (panelda chiqarilgan yoki kalit mos emas, `401`) chiqish kodi 4 va "--force bilan qayta ishga tushiring" xabari; hubga yetib bo'lmasa ogohlantirish chiqadi va davom etadi; saqlangan hub `--hub`dan farq qilsa ogohlantirish chiqadi va saqlangani ishlatiladi. `--force` bu qisqa yo'lni o'tkazib yuboradi: ro'yxatdan o'tish qayta bajariladi va helper qayta o'rnatiladi (xizmat o'rnatilgan bo'lsa to'xtatilib yangilanadi va qayta ishga tushadi: dars paytida ishlatmang).
4. NetSchool xizmati (helper) darhol ro'yxatdan o'tishdan keyin o'rnatiladi. `NetSchoolHelper` xizmati bor bo'lsa tegilmaydi (qayta o'rnatish xizmatni dars o'rtasida to'xtatadi). Ro'yxatdan o'tgan, lekin xizmat yo'q bo'lsa: avval hub sozlamalari qayta yoziladi, keyin o'rnatiladi.
5. MeshAgent (`--no-meshagent` bo'lmasa): `Mesh Agent` xizmati bor bo'lsa o'tkazib yuboriladi. Yo'q bo'lsa hubdan qurilma imzosi bilan yuklanadi, `-fullinstall` bilan jim o'rnatiladi, vaqtinchalik fayl o'chiriladi. Fayl paket papkasidagi har ishga tushirishda yangi `meshagent-*` papkaga qo'yiladi (`%TEMP%` emas): papkani faqat administrator yozadi, AppLocker `%ProgramFiles%` ostidagini bloklamaydi.
6. Avtomatik bog'lash: 12 urinish, har biri 10 soniya oraliq (taxminan 2 daqiqa). Hub MeshAgent tugunini kompyuter nomi bo'yicha topadi. `.NET` mijozda: hub tugunni ko'rmasa va turgan Mesh Agent NetSchool'niki, lekin boshqa hubniki bo'lsa (`ServerID` mos emas), u bir marta o'chirilib shu hubnikiga almashtiriladi. Begona Mesh Agent'ga tegilmaydi.
7. Xulosa: har qadam `[ok]` yoki `[o'tkazildi]`.

**O'quvchi uchun:** Windows'da NetSchool belgisi (tray) ko'rinmaydi. Holat va **"Yordam so'rash"** oynasi **Ctrl+Alt+Y** bilan ochiladi; o'quvchilarga shuni ayting. Boshqa dastur shu birikmani band qilgan bo'lsa oyna ochilmaydi.

### Chiqish kodlari

| Kod | Ma'nosi |
|---|---|
| 0 | Hammasi tayyor (yoki `--no-meshagent` bilan ro'yxatdan o'tish va helper tayyor) |
| 1 | Bog'lash qo'lda kerak: qolgani tayyor. Panelda **Bog'lash** |
| 2 | Noto'g'ri foydalanish yoki administrator emas |
| 3 | Hub, TLS yoki tarmoq xatosi (shu jumladan `--ca` qo'shib bo'lmadi va hub band: `429`, bir kompyuter soatiga 5 martadan ko'p MeshAgent yuklay olmaydi: keyinroq qayta urining) |
| 4 | Token rad etildi yoki kompyuter hubda allaqachon ro'yxatdan o'tgan (`--force` va panelda chiqarish: "Xato bo'lsa") |
| 5 | MeshAgent o'rnatilmadi (hub bermadi yoki o'rnatuvchi yiqildi) |
| 6 | NetSchool xizmati (helper) o'rnatilmadi yoki kompyuter nomi o'zgarmadi (kod ishlatilmagan) |

### Qayta ishga tushirish

Xavfsiz: bajarilgan qadamlar o'tkazib yuboriladi, yetishmaydigani bajariladi. Ro'yxatdan o'tgan kompyuterda helper xizmati va MeshAgent bor bo'lsa hech narsa qayta o'rnatilmaydi (xizmat qayta ishga tushmaydi), faqat bog'lash tekshiriladi. Yarimda to'xtagan o'rnatishni (masalan kod 5 yoki 6) sababini tuzatib shu buyruq bilan davom ettiring.

### Xato bo'lsa

- **1 (bog'lash):** MeshAgent hubda ko'rinmadi yoki bir nechta mos tugun bor (bir xil nomli kompyuterlar). Panelda **Kompyuterlar** sahifasida MeshAgent tuguniga **Bog'lash**. Yoki kompyuter nomini bino ichida betakror qilib `setup.cmd`ni qayta ishga tushiring.
- **4 (token / `already_enrolled`):** token muddati tugagan, bekor qilingan, kompyuterlar chegarasi to'lgan yoki hub boshqa sababda rad etdi. Xabarda kod va sabab ko'rinadi: `409 conflict already_enrolled` (kompyuter hubda faol) va `409 conflict token_device_limit` (token chegarasi) farqlanadi. Yangi token chiqaring. Windows xona tokenlari **qayta kalitlamaydi**: shu binoda faol qurilma bilan kompyuter raqami bir xil bo'lsa `already_enrolled`. 0.9.25 dan boshlab raqam `MachineGuid` va tarmoq kartalarining izidan iborat; undan eski Setup faqat `MachineGuid` yuboradi, u disk tasviridan klonlangan kompyuterlarda bir xil bo'ladi. Avval panelda eski yozuvni **chiqaring** (retire), keyin qayta urining. Chiqarilgan qurilma bilan bir xil bo'lsa yangi qurilma yaratiladi. **Eskirgan mahalliy holat:** qurilma panelda chiqarilgan, lekin kompyuterda `helper.key` qolgan bo'lsa, oddiy `setup.cmd` o'sha kalitni qayta ishlatadi va hub uni chiqarilgan yozuvdagi band kalit deb rad etadi (`409 conflict`, kod 4, doim). Panelda eski qurilmani chiqarib, `setup.cmd ... --force` bilan qayta ishga tushiring: `--force` helper kalitini almashtiradi va yangi qurilma yozuvi yaratadi. Eski Setup'da klonlangan kompyuterlarga har biriga alohida bir martalik kod (`nse_`) bering yoki Setup'ni yangilang.
- **Hub qabul qildi, lekin javob kompyuterga yetmadi** (tarmoq uzildi: birinchi urinish kod 3, panelda esa kompyuter paydo bo'lgan). Yangi `NetSchool-Student-Setup.exe`: ayni buyruqni **shu token bilan** yana ishga tushiring, hub o'sha kompyuterni taniydi va ikkinchi yozuv ochilmaydi. Token muddati tugamagan va bekor qilinmagan bo'lishi kerak. Eski `setup.cmd` va `enroll.cmd` har urinishda yangi kalit yasaydi, shuning uchun qayta urinish `already_enrolled` (bir martalik tokenda `401`) beradi: panelda yozuvni **chiqaring**, keyin yaroqli token bilan (bir martalik bo'lsa yangisini oling) `setup.cmd ... --force`.
- **5 (MeshAgent):** chiqishdagi xabarga qarang. `409`: hub MeshAgent bera olmaydi: `mesh_domain_required` (faqat 2026-12-25 dan eski hub: bir hubda faqat bitta bino MeshAgent olar edi, hubni yangilang), `mesh_domain_unsupported` (binoning o'z MeshCentral domeni bor; MeshAgent'ni qo'lda o'rnating), yoki MeshCentral sozlanmagan ("Ko'p bino"); hub administratoriga. Boshqa `4xx`: xabardagi kodga qarang. O'rnatuvchi yiqilsa: qo'lda `agent.exe` (§2) va panelda **Bog'lash**, yoki `--no-meshagent` bilan o'tkazib yuboring.
- **6 (helper):** helper o'rnatilmadi: ko'pincha dastur taqiqi (AppLocker) paketni bloklagan (paket `%ProgramFiles%` ostida emas) yoki antivirus. Kompyuter allaqachon ro'yxatdan o'tgan: sababni tuzatib `setup.cmd`ni qayta ishga tushiring (hub sozlamalari qayta yoziladi, xizmat o'rnatiladi), yoki `install.cmd` (§3). Mahalliy holat eskirgan bo'lsa (masalan `uninstall.cmd` `helper.key`ni o'chirgan, lekin Companion ro'yxatdan o'tishi qolgan: hub sozlamalarini yozish har safar yiqiladi) avval panelda eski qurilmani **chiqaring**, so'ng `setup.cmd ... --token ... --force`. Qurilma panelda faol qolsa `--force` ham `already_enrolled` (kod 4) beradi.
- **3:** `--hub` manzili, DNS, soat, `--ca` fayli (topilmasa xabarda tekshirilgan ikkala yo'l ko'rsatiladi). TLS tekshiruvi hech qachon o'chirilmaydi.

### Ko'p bino (MeshCentral domeni)

Hub MeshAgent o'rnatuvchisini xizmat hisobi bilan faqat **default MeshCentral domeni** uchun beradi (`netschool-admin mesh-agent-installer` ham shunday: boshqa domenli bino uchun chiqish kodi 2 bilan rad etadi). Bino hali MeshCentral domeniga bog'lanmagan bo'lsa, birinchi MeshAgent yuklab olishda u default domenga bog'lanadi (audit `site.configure_mesh`). Default domenni bir nechta bino bo'lishadi: har birining o'z MeshCentral guruhi (`NetSchool — <bino>`) bor va panel har binoga faqat o'z guruhidagi tugunlarni ko'rsatadi. Binoning o'z (default bo'lmagan) MeshCentral domeni belgilangan bo'lsa `409 mesh_domain_unsupported` (setup'da kod 5, yuklash ham, audit ham yo'q): aks holda guruh va tugun noto'g'ri domenga tushib, avto-bog'lash va qo'lda bog'lash ularni ko'rmasdi. Bu holatda `setup.cmd`ni qayta ishga tushirish yordam bermaydi: hub administratori MeshAgent'ni shu binoning MeshCentral domenidagi guruhdan (MeshCentral veb-interfeysi) qo'lda yuklab o'rnatadi va panelda **Bog'lash** qiladi; setup'ni shu bino uchun `--no-meshagent` bilan ishga tushiring.

### Xavflar va cheklovlar

- **Xona tokeni skriptda va GPO'da ko'rinadi.** Uni olgan kishi muddat ichida o'sha xonaga kompyuter qo'sha oladi. Yumshatish: qisqa muddat (standart 24 soat), kompyuterlar chegarasi, panelda bekor qilish, audit, faqat o'quvchi qurilmasi. Tarqatish tugagach tokenni **bekor qiling**. GPO skripti `SYSVOL`da turadi va domen foydalanuvchilari o'qiy oladi: tokenni faqat qisqa muddatli va chegarali qiling.
- **Avtomatik bog'lash kompyuter nomi bo'yicha.** Faqat bog'lanmagan, onlayn, birinchi DNS yorlig'i (katta-kichik harfsiz) mos va aynan bitta tugun bog'lanadi; binoda shu nomli faol qurilma bir nechta bo'lsa rad etiladi (kod 1). Xavf: xona tokeniga ega kishi o'z kompyuterining nomini boshqa kompyuterning nomiga o'zgartirib, o'sha kompyuterning MeshAgent'i hali bog'lanmagan qisqa oynada o'z qurilmasini unga bog'lashi mumkin. Yumshatish: yuqoridagi shartlar, audit (`device.bind`, `via: auto`), panelda qo'lda **Bog'lash** va **Ajratish** qoladi. Tekshiring: yangi qurilmalar to'g'ri tugunga bog'langanini.
- **MeshAgent endpointi.** Token egasi (ro'yxatdan o'tgan qurilma sifatida) bino guruhiga MeshAgent qo'sha oladi; u bog'lanmagan tugun bo'lib ko'rinadi va boshqa kompyuterlarni boshqara olmaydi. Har yuklash audit qilinadi (`mesh.agent_installer`, `via: device`).
- **Ma'lum bo'shliqlar:** MeshAgent yuklash chegarasi: bir kompyuter soatiga 5 marta (oshsa kod 3, keyinroq qayta urining); MeshAgent vaqtinchalik fayli paket papkasidagi yangi `meshagent-*` papkada (faqat administrator yozadi; avvalgi `%TEMP%` o'rnini bosdi) va o'rnatishdan keyin o'chiriladi: setup `SIGKILL` bilan to'xtatilsa papka qolishi mumkin, qo'lda o'chiring; paket imzosiz: SmartScreen ogohlantirishi mumkin; AppLocker (`os.blockAppInstall`) amalda bo'lsa paket `%ProgramFiles%` ostida bo'lishi shart.

## 0. Kompyuterni tayyorlash (majburiy)

Dasturiy cheklovlarni jismoniy kirish bilan chetlab o'tish mumkin (boshqa diskdan yuklash, diskni olish). Shuning
uchun har kompyuterda:

1. **BIOS/UEFI administrator paroli** — o'quvchi sozlamalarni o'zgartira olmasin.
2. **Yuklash tartibi:** faqat ichki disk; USB, CD va tarmoqdan yuklash o'chiq (yoki parol bilan). Secure Boot yoqiq.
3. **Disk shifrlash:** BitLocker (Pro/Education) yoki "Шифрование устройства" (Home). Tiklash kalitini IT saqlaydi.
4. **O'quvchi hisobi standart** (administrator emas). Administrator hisobining paroli faqat IT'da.
5. Wake-on-LAN kerak bo'lsa BIOS va tarmoq kartasida yoqiladi.
6. **Uyqu.** Uyqudagi kompyuterni ko'rish, boshqarish va bloklash ishlamaydi. Helper Windows'dan bo'sh turgan kompyuterni
   uxlatmaslikni so'raydi (ekran o'chishi mumkin). **Haqiqiy kompyuterda hali sinalmagan**; Modern Standby noutbukda va
   batareyada Windows so'rovni cheklashi mumkin. So'rov "Sleep" tugmasi, quvvat tugmasi va qopqoq yopilishini to'xtatmaydi. Noutbukda
   administrator PowerShell'ida: `powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0` va
   `powercfg /setactive SCHEME_CURRENT`.

## Qo'lda o'rnatish (zaxira)

Quyidagi §1–§2 `setup.cmd` ishlamaganda yoki bosqichma-bosqich nazorat kerak bo'lganda ishlatiladi. §0 (kompyuterni tayyorlash) ikkala yo'lga ham majburiy.

## 1. Tayyorgarlik

- Panelda bino va xona yaratilgan (**Binolar va xonalar**), bino uchun MeshCentral domeni belgilangan.
- Hub CA sertifikati (`hub-ca.pem`), agar hub sertifikati ommaviy CA'dan bo'lmasa.
- Companion paketi: relizning tayyor zip'i `netschool-companion-win32-x64.zip`. GitHub Release `netschool-<versiya>` dan oling yoki reliz yig'iladigan kompyuterda `pnpm release` yasaydi (`apps/companion/out/`, [compose README](../../infra/compose/README.md#netschoolni-markazdan-yangilash)). `pack:win` bilan o'zingiz yig'gan paketni o'rnatmang: unda yangilanish kaliti yo'q, kompyuter paneldan yangilanmaydi va panelda «NetSchool eskirgan» bo'lib qoladi. Bunday kompyuterga reliz zip'ini yoyib `install.cmd` ni qo'lda ishga tushiring (§3).
- MeshAgent o'rnatuvchisi: `docker compose exec api node dist/cli.mjs mesh-agent-installer --site "<bino>" --arch x64 --out /tmp/agent.exe`, keyin `docker compose cp api:/tmp/agent.exe .`.

## 2. Har kompyuterda

1. Panelda **Kompyuterlar → Kompyuter qo'shish → Alohida Windows kompyuter** (xona va soni). Har kompyuterga bitta token.
2. Paketni o'quvchi yoza olmaydigan papkaga yoying (masalan administratorning `Downloads`).
3. Administrator buyruq satrida (token paneldan; paneldagi tayyor buyruq yangi Setup uchun, eski paketda quyidagisi):
   ```bat
   set "NETSCHOOL_ENROLL_TOKEN=nse_..."
   enroll.cmd --hub https://<hub> --ca <hub-ca.pem>
   ```
4. O'qituvchi ekranini uzatish ishlatilsa, hub CA'sini Windows ishonch omboriga qo'shing (administrator):
   `certutil -addstore -f Root hub-ca.pem`. Bu qadamsiz tomosha oynasi ulanmaydi (sertifikat tekshiruvi
   chetlab o'tilmaydi).
5. MeshAgent'ni administrator sifatida o'rnating (`agent.exe` → Install).
6. Panelda **Kompyuterlar** sahifasida kompyuter paydo bo'lgach **Bog'lash** tugmasi bilan MeshAgent'ga bog'lang.
7. Tekshiring: Companion "online", MeshAgent "onlayn", yonida **Helper <versiya>**.

**Dars ekran yozuvi** standart holatda o‘chiq. Yoqishdan oldin o‘quvchi va o‘qituvchilar yozma foydalanish qoidasini yoki kirish xabarini qabul qilgan bo‘lishi shart. O‘quvchi ekranida yozuv belgisi kutilmaydi: yangi .NET mijozi uni ko‘rsatmaydi (egasi qarori 2026-12-23, [ADR 0030](../adr/0030-screen-recording.md)), faqat eski Electron Companion hali ruxsatli darsda ko‘rsatadi. Eski oflayn klientning keshlangan yo‘riqnomasi qayta ulanganda yoki klient yangilanganda bekor bo‘ladi. [Hub va Companion’ni yangilash tartibi](../../infra/compose/README.md#dars-ekran-yozuvi-monitoring).

## 3. Yangilash va orqaga qaytarish

- **Paneldan** (universitet administratori): [compose README](../../infra/compose/README.md#netschoolni-markazdan-yangilash). Darsdagi kompyuter dars tugagach yangilanadi; yangi Helper 3 daqiqada hub'ga yetmasa eskisi o'zi qaytadi.
- Yangi paketni yoyib `install.cmd` (administrator). Qayta ro'yxatdan o'tkazish shart emas.
- **Dastur taqiqi (`os.blockAppInstall`) amalda bo'lgan kompyuterda administrator ham bloklanadi** (2026-12-10):
  `Downloads`dagi paketning `.cmd` va `.exe` fayllari ishlamaydi. Paketni `%ProgramFiles%` ostidagi papkaga yoying
  (masalan `C:\Program Files\NetSchool-paket`) yoki avval faqat shu kompyuter uchun taqiqni vaqtincha olib turing
  (§4 dagi 2–3-qadamlar). Bu §4 dagi `uninstall.cmd` va MeshAgent `agent.exe` ga ham tegishli. Boshqa dasturlarni
  o'rnatish — faqat panel orqali yoki shu kompyuter uchun vaqtincha olib turib.
- O'rnatish yarmida yiqilsa helper eski nusxaga **o'zi qaytadi** va eski xizmatni qayta ishga tushiradi.
- Muvaffaqiyatli o'rnatilgan versiyadan qaytish: oldingi paketning `install.cmd` ini ishga tushiring (oldingi
  paket zip'ini saqlab qo'ying).
- **Dastur taqiqi (`os.blockAppInstall`) bo'lgan kompyuterda AppLocker'ni bilmaydigan (2026-12-08 dan oldingi)
  helper'ga qaytmang** yoki avval faqat shu kompyuterlar uchun taqiqni vaqtincha olib turing (§4 dagi 2–3-qadamlar)
  va receipt `failed/suspended` bo'lgach qayting. Eski helper qoidalarni olib tashlamaydi (`unsupported` deydi) va
  o'z uninstall'ida jurnalni o'chiradi. Paneldan yangilashdagi avtomatik qaytish oldidan olib turib bo'lmaydi:
  shunday bo'lsa joriy paketning `install.cmd` ini qayta ishga tushiring (yangi helper qoidalarni yana boshqaradi),
  kerak bo'lsa keyin `uninstall.cmd`.

## 4. O'chirish (faqat IT)

**Ma'lum cheklov:** `uninstall.cmd` brauzer siyosatini (Chrome/Edge reyestr qiymatlari) va native host manifestini olib tashlamaydi: o'chirilgan kompyuterda Chrome/Edge siyosat bo'yicha kengaytmalarni cheklashda davom etadi. Kerak bo'lsa `HKLM\SOFTWARE\Policies\{Google\Chrome,Microsoft\Edge}` ostidagi NetSchool qiymatlarini qo'lda olib tashlang (Unix'da `uninstall` ularni o'zi olib tashlaydi, [ADR 0027](../adr/0027-unix-helper.md)).

`uninstall.cmd` (paket papkasidan, administrator; taqiq amalda bo'lsa paket `%ProgramFiles%` ostida bo'lsin, §3): xizmat, Companion va siyosatlar olib tashlanadi. MeshAgent:
`agent.exe` → Uninstall. Keyin panelda kompyuterni **chiqarish**. O'quvchi fayllari o'chirilmaydi.

Dastur taqiqi (`os.blockAppInstall`) yoqilgan bo'lsa, `uninstall.cmd` AppLocker qoidalarini SYSTEM huquqida bir
martalik vazifa bilan olib tashlaydi (jurnal yo'qolgan bo'lsa ham, `System32\AppLocker\MDM` da fayl bo'lsa).
Vazifa yiqilsa uninstall xato beradi va helper jurnallarini saqlaydi. Zaxira yo'li — **faqat shu kompyuter** uchun
vaqtincha olib turish ([ADR 0022](../adr/0022-os-restrictions.md)). Paneldagi qoidani o'chirish emas: u butun bino
yoki tashkilotdagi kompyuterlarga ta'sir qiladi, tashkilot bazasida yoqilgan qoidani bino IT'si o'chira olmaydi va
o'chirilgan qoidaning receipt'i yo'q (olib tashlash yiqilgani ko'rinmaydi).

1. Helper'ni `install.cmd` bilan qayta o'rnating (yiqilgan uninstall xizmatni o'chirgan; qayta ro'yxatdan o'tkazish
   shart emas).
2. Panelda **Cheklovlar → (binoni tanlang) → Vaqtincha ruxsat berish**: faqat shu kompyuterni tanlang, muddat uninstall
   tugaguncha yetsin (masalan 90 daqiqa). Muddat tugasa xizmat qoidalarni qayta yozadi.
3. 5 daqiqa kuting: olib tashlash fonda ishlaydi, receipt esa darhol `failed/suspended` deydi; olib tashlash
   yiqilsa (har PowerShell chaqiruvi 2 daqiqagacha) receipt `failed/apply_failed` ga o'zgaradi. Xona sahifasida
   plitka "Dastur o'rnatishga HH:MM gacha ruxsat berilgan" desin. "Cheklovlar qo'llanmadi" (izohda "Sozlamani qo'llab
   bo'lmadi") bo'lsa — qoidalar olib tashlanmadi, uninstall qilmang
   ([runbook, favqulodda olib tashlash](../poc/results/windows-x64-p2h-manual.md#favqulodda-olib-tashlash)).
4. Olib turish tugamasdan `uninstall.cmd`: qoidalarni xizmat allaqachon olib tashlagan, MDM bridge kerak emas.

Standart qilingan hisoblar o'zi admin bo'lib qaytmaydi.

## 5. Moslik

Yangilash tartibi: avval hub, keyin kompyuterlar. Eski komponent bilan quyidagicha bo'ladi.

| Hub funksiyasi | Kompyuterda kerak | Eski komponentda nima bo'ladi |
|---|---|---|
| Xabar, bloklash, miniatura | Companion | — |
| Dars fayllari (tarqatish, topshirish) | `classroom.files` bildiradigan Companion | buyruq natijasi "bajarilmadi" (qo'llanmaydi) |
| Dastur o'rnatish (P2g) | `software` bildiradigan Helper | darhol "Helper eskirgan" |
| Lokal hisob amallari (P2h) | Helper (2026-12-07 yoki yangi) | amal 24 soatda eskiradi |
| Oboi qulfi (P2h siyosati) | Helper (2026-12-07 yoki yangi) | siyosat qo'llanmaydi |
| Dastur o'rnatish taqiqi (P2h `os.blockAppInstall`) | Helper (2026-12-08 yoki yangi) | receipt `unsupported`, qoidalar yozilmaydi; yangi helper yozib qo'ygan qoidalar olib tashlanmaydi (§3) |
| Dastur taqiqini vaqtincha olib turish (P2h) | Helper (2026-12-09 yoki yangi) | olib turish e'tiborsiz qoldiriladi; panelda "Dastur o'rnatishga … ruxsat berilgan" ko'rinmaydi (taqiq qo'llangan kompyuter "Cheklovlar hali qo'llanmagan") |
| O'qituvchi ekrani (P2a) | yangi Companion va Windows'dagi hub CA | eski Companion: oyna ochilmaydi; CA yo'q: oyna ochilib o'zi yopiladi |
| Dars oxirida qayta yuklash, quvvat | MeshAgent bog'langan | natijada "bog'lanmagan" |
