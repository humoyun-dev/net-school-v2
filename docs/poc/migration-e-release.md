# E bosqichi runbook: reliz va ko'chirish

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md). Bu hujjat E bosqichining qo'shma fizik sessiyalari (S1) uchun. Hozir **E01** va **E04** bo'limlari bor. Keyingi vazifalar o'z bo'limini shu faylga qo'shadi.

## E01 · Funksiyalar va audit kamchiliklari

24 band ([audit jadvali](../superpowers/plans/2026-12-21-migratsiya-audit-dalillari.md)): 11 ta P1 va 13 ta P2. Jadvalning «.NET/Go dalili» va «Holat» ustunlari `scripts/migration/e01_audit.py` natijasidan yoziladi, qo'lda tahrirlanmaydi.

### Holat qoidalari

| Holat | Ma'nosi |
| --- | --- |
| `ochiq` | E01 lokal holatlari o'tmagan yoki yo'q. Sabab va qayta yurgizish shoxi jadvalda |
| `lab (dalil)` | Lokal holatlar Mac'da o'tdi. Bu **mashq**: kod ham, dalil ham fizik emas |
| `yopiq (dalil)` | Faqat S1 da: `windows-pc` bayonnomasi va dalil fayli bilan. Yig'uvchi bu holatni yozmaydi |
| `cheklangan (qaror)` | Faqat P2. Egasi qarorni tasdiqlagan bo'lsa |

P1 band hech qachon Mac yurishi bilan yopilmaydi. Barcha 11 P1 `yopiq (dalil)` bo'lgach `E07.p1` darvoza qatori to'ldiriladi ([darvozalar](migration-gates.md)).

### Lokal yurgizish (Mac)

```sh
source ~/.netschool/migration-lab/env.sh
# Sinalayotgan daraxt uchun Go binari (REPO va noyob nom shart):
REPO=<daraxt> ~/.netschool/migration-lab/go-build.sh <nom>
export MIGRATION_GO_HUB=~/.netschool/migration-lab/bin/hub-<nom>
export MIGRATION_DEVICE_HOST=<.NET DeviceHost binari>   # band 18 uchun, bo'lmasa o'tkazilmaydi (ochiq)
# DeviceHost D daraxtida yig'iladi: sh scripts/migration/build-device-host.sh <katalog>, so'ng MIGRATION_DEVICE_HOST=<katalog>/NetSchool.DeviceHost
# (bu daraxtda skript yo'q; `device-host.ts` dagi izoh unga ishora qiladi)
REPO=<daraxt> python3 scripts/migration/e01_audit.py run --apply
scripts/migration/e01-band12.sh                         # band 12 (docker, nsmig-e01), run'dan oldin
python3 scripts/migration/e01_audit.py check            # hujjat va test nomlari mosligi
```

- `REPO`: vitest va yopuvchi fayllar qaysi daraxtda tekshirilishi. E01 test fayllari (`apps/api/test/migration/e01-*.e2e.ts`) u yerda bo'lishi shart.
- Yo'li hali yo'q bandlar (`power-actions`, dars fayllari, `software/actions`, kampus) **yiqiladi**. O'tkazib yuborilgan test ham `ochiq` o'qiladi. Yo'l paydo bo'lgach ssenariy yozilmaguncha ham yiqiladi.
- Lab dalili `~/.netschool/migration-lab/evidence/e01-*.json` ga yoziladi (`environment: lab`, holat har doim `partial`). `docs/poc/results/` ga tushmaydi.
- Compose mashqlari faqat `scripts/migration/nsmig-compose.sh nsmig-e01 <compose argumentlari>` orqali. Jonli `netschool` loyihasi, `~/.netschool/hub-ca.key` va 172.31.250.0/24 tarmog'i ishlatilmaydi.
- Band 12: `e01-band12.sh` `nsmig-e01` ichida 256 MiB dan katta haqiqiy `pg_dump` oqimini yozadi, alohida bazaga tiklaydi va `restore-check.sh` ni yuritadi. Skript o'zgarsa, eski lab dalili hisobga olinmaydi.
- Qayta yurgizish: yo'llar C shoxidan (C12, C13, C14, C17) va D shoxidan kelgach shu buyruqlar o'sha daraxtda `REPO=<daraxt>` bilan takrorlanadi.

### Fizik qadamlar (S1)

Har band uchun: `docs/poc/templates/migration-protocol.md` dan nusxa `docs/poc/results/<sana>-e01-<band>-manual.md` ga, to'ldiriladi (reliz, qurilma ID si, imzo roli). Faqat shu yozma bayonnoma so'raladi: dalil JSON yozadigan buyruq hali yo'q (`evidence.py` da faqat `from-vitest`), u paydo bo'lguncha band `yopiq (dalil)` qilinmaydi. Qurilma ID si va hostname yoziladi, o'quvchi ismi yozilmaydi.

**Band 02 (P1) · eski darsning majburiy qayta yuklashi**
1. Windows PC'da talaba ilovasi va MeshAgent ishlayotgan bo'lsin. Xonada A darsini boshlang: «Darsni boshlash».
2. «Darsni tugatish» → «Tugatish va qayta yuklash». Qayta yuklash vaqti ko'rinadi.
3. Qayta yuklashdan oldin xonada B darsini boshlang.
4. Kuting: A uchun belgilangan vaqt o'tadi. PC qayta yuklanmaydi, ikkinchi (majburiy) bosqich bajarilmaydi.
5. Yozing: PC ID, A va B vaqtlari, quvvat navbatida A buyrug'i yo'qligi.

**Band 04 (P1) · talaba ishi boshqa darsga tushadi**
1. .NET talaba ilovasida fayl tanlash oynasini A darsida oching, fayl tanlamang.
2. O'qituvchi A ni tugatib, B ni boshlaydi.
3. Oynada faylni yuboring: hub rad etadi, fayl B o'qituvchisiga ko'rinmaydi.
4. Boshqa yuklashni boshlang va yuklash paytida darsni tugating: tayyor fayl qolmaydi.
5. Yozing: PC ID, ikkala dars, B o'qituvchisi ro'yxatida A ishi yo'qligi.

**Band 06 (P2) · yuklab olishdagi uzilish**
1. PC'da `D:` diskini to'ldiring (faqat sinov uchun ajratilgan bo'lim).
2. O'qituvchi faylni yuboradi. PC'da to'la disk sababi ko'rinadi, yuklash takrorlanmaydi.
3. Joy bo'shating, tarmoqni yuklash o'rtasida uzing va qayta ulang: fayl to'liq va bir marta saqlanadi.

**Band 09 (P2) · eski oyna yangi taqdimotni to'xtatadi**
1. Bitta o'qituvchi ikki brauzer oynasida panelni ochadi (LiveKit va PC ulangan).
2. Birinchi oynada taqdimotni boshlang, ikkinchisida yangisini boshlang.
3. Eski (birinchi) oynani yoping: PC'da yangi taqdimot ko'rinishda qoladi.

**Band 15 (P1) · eski versiyaga qaytilsa ham panel muvaffaqiyat ko'rsatadi**
1. Haqiqiy o'rnatuvchi bilan muvaffaqiyatli yangilash: ishlayotgan versiya, helper hisoboti va panel natijasi mos.
2. Yangilashni muvaffaqiyatsiz qiling (tasdiq fayliga yozishni to'sing). O'rnatuvchi `rolled_back` deydi.
3. Panel ham `rolled_back` ko'rsatadi, versiya eskisida.

**Band 19 (P2) · xizmat qayta boshlanganda o'rnatish takrorlanadi**
1. Dastur o'rnatishni boshlang. O'rnatish oxirida Windows xizmatini qayta boshlang.
2. Paket bir marta o'rnatiladi, natija hubga yetadi. Unix qismi cheklanadi (Unix PC yo'q).

**Band 22 (P1) · ruxsatsiz yozuv (A05)**
1. Ruxsatli darsda: ekranda belgi va xabarnoma ko'rinadi, video yoziladi.
2. Darsdan tashqarida, oflayn kirishda, qayta ishga tushganda va ruxsat tugagach: yangi video yaratilmaydi.
3. Yozing: PC ID, har holat uchun `D:` dagi yangi fayllar soni (0 bo'lishi shart).

**Band 13, 16, 23, 24 (P1) · alohida PC qadami yo'q.** Brief ularga fizik qadam bermagan, lekin P1 faqat S1 da yopiladi. Taklif: S1 da C/D shoxlaridagi Go hub bilan (hub kompyuterida, staging bazasida) `REPO=<daraxt> python3 scripts/migration/e01_audit.py run --apply` takrorlanadi. 13 uchun Windows x64 PC'li aralash park, 23 va 24 uchun haqiqiy arxiv diski (24: diskni ajratib qayta ulash, Go hubini qayta ishga tushirish). Natija `windows-pc` bayonnomasi va `E01.<band>` dalili bilan yoziladi. Bu qadamlar TAKLIF, egasi tasdiqlamagan (13, 16, 23, 24).

**Boshqa bandlar** (qisqa): 01 Go hub panelida soni teng ikki xona, tanlov almashganda qayta tasdiq so'raladi. 10 va 11 S3 da hub kompyuterida qo'lda reliz sikli (11 `prep/f07-rollout` qo'llangunicha ochiq).

### P2 qarorlari

Quyidagilar **tavsiya**, egasi tasdiqlamagan. `cheklangan (qaror)` faqat tasdiqdan keyin yoziladi.

- Tuzatish: 03, 05, 06, 07, 08, 09, 12, 14, 17, 18.
- 19: Windows tuzatiladi, Unix cheklanadi. 20: Unix PC yo'q (2026-12-14 qaror: laboratoriyada faqat Windows), cheklash. 21: ChromeOS kampus doirasida emas, cheklash.

### Ma'lum bo'shliqlar (C va D uchun topilmalar)

- **Band 07 (egasi tasdiqlashi kerak: ≤3 request / 60 s vs 25 s wait cap).** Audit «60 s da ≤ 3 so'rov» deydi. Kutish chegarasi 25 s, shuning uchun 60 s oynada YUBORILGAN so'rovlar 4 ta (nusxa va 0/25/50 s dagi uzoq so'rovlar), tugagan javoblar 3 ta. Asosiy test (aylanish yo'q, bitta nusxa, tugagan javoblar ≤ 3, birinchi hodisa yetadi) o'tadi, aynan «yuborilgan ≤ 3» testi qizil, shuning uchun band `ochiq`. Egasi talqinni tasdiqlaguncha (yoki audit so'zi o'zgartirilguncha) band yopilmaydi.
- **Band 23/24** oxirgi tozalash vaqti va hisob Go jurnalida (`checkedAt=… removed=N`), HTTP yoki bazada emas. O'qib bo'lmaydigan arxivda tozalash o'tishi xato bilan tugaydi (`maintenance ishchisi tick xatosi`) va `checkedAt` yozilmaydi. Panelda ko'rinishi uchun C shoxida alohida ish kerak. E01 mahsulot kodini yozmaydi.
- **Yozilmagan ssenariylar** (probe): 02, 03, 05, 06, 11, 13, 14 va 10 ning Compose qismi. Ular `E01_PROBE=1` da (yig'uvchi o'rnatadi) ro'yxatga kiradi va yiqiladi, oddiy `vitest run --project migration` ularni ko'rmaydi (CI qizarmasin). Go yo'llari paydo bo'lgach ssenariylar yozilishi kerak: 13 va 14 uchun avval NestJS'ga qarshi (`apps/api/test/self-update.test.ts` sozlamasi) sinab ko'rish tavsiya etiladi.
- **Band 20** mavjud `native/helper/internal/software` testi linux/arm64 `golang` konteynerida yurdi va o'tdi. E01 qo'shimchasi (`packaging/linux/student` konteynerlarida uch xil natija) bajarilmagan.
- **Band 18** lab `DeviceHost` binari manbasi (D commiti) noma'lum: dalilda `sourceCommit: noma'lum` yozilgan. S1 da D relizi bilan qayta yuriting.

## E04 · Platformalar bo'yicha reliz sinovi

Ikki reliz nomzodi (N−1 va N) o'rnatiladi, yangilanadi va olib tashlanadi. Mac'dagi Wine yurishi **mashq**: hech bir darvozani yopmaydi, `results/` ga hech narsa yozilmaydi.

### Lokal mashq (Mac)

Kirish: [`release-dotnet.mjs`](../../packaging/windows/teacher/README.md) bilan yasalgan, `verify` dan o'tgan reliz kataloglari. N−1 ning versiyasi N nikidan kichik (N−1 ni eski commitdan `prepare --source-rev` bilan yig'ish mumkin). Lab kalitlari va kataloglar repodan tashqarida. `$n1` va `$n` talaba, `$t` o'qituvchi reliz katalogi.

**1. Talaba: Electron/WebView2 skani** (host):

```sh
sh scripts/migration/package-scan.sh \
  "$n1/setup/NetSchool-Student-Setup.exe" "$n1/staged/NetSchool-Student.msi" \
  "$n/setup/NetSchool-Student-Setup.exe" "$n/staged/NetSchool-Student.msi"
```

Kutilgani 0. **Bu daraxtda 1 chiqadi**: talaba paketida `NetSchool.Watch.exe` bor va D18 gacha qoladi. Lab relizi `verify --scan-allow NetSchool.Watch.exe` bilan o'tadi, `verify --release` esa rad etadi. Demak tashkilot relizi (S1) uchun D18 paketi kerak. 2-qadamdagi `check-wine.sh` skan natijasini tekshirmaydi, shuning uchun bu buyruqni alohida yurgizing.

**2. Talaba: o'rnatish, yangilash, olib tashlash** (tarmoqsiz x64 Wine):

```sh
docker run --rm --init --pull never --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -v "$n1:/n1:ro" -v "$n:/n:ro" -v "$PWD/packaging/windows/student/check-wine.sh:/check.sh:ro" \
  netschool-student-b04-wine timeout 600s xvfb-run -a sh /check.sh release /n1 /n
```

Kod 0 bo'lishi kerak. Skript tekshiradi:

- reliz katalogi: `release-manifest.json` bor, MSI va Setup `verify` dan keyin o'zgarmagan, `payload/` manifestga mos, N−1 < N;
- ikkala Setup `--verify-only` da ochiladi va ichidagi MSI xeshi relizniki;
- N−1 o'rnatiladi, N ga yangilanadi, N−1 ni ustidan o'rnatish rad etiladi, N olib tashlanadi;
- har o'rnatishdan keyin fayllar soni va SHA-256 mos;
- SCM da o'rnatishdan oldingi ro'yxatga nisbatan faqat `NetSchoolStudent` qo'shiladi (LocalService); olib tashlangach `sc query` 1060 va boshqa farq yo'q;
- MSI mahsulot qaydida faqat kutilgan versiya (yangilangach N−1 yo'q, olib tashlangach ikkalasi ham yo'q);
- `ProgramData\NetSchool` (Companion profili va `helper\helper.key`, sinov baytlari) har bosqichda bayt va fayl ro'yxati bo'yicha o'zgarmaydi.

**Wine'da sinalmaydi** (S1 da):

- Setup.exe orqali o'rnatish: tasdiq oynasi va imzo zanjiri;
- xizmatni ishga tushirish va to'xtatish, haqiqiy SCM xatti-harakati;
- x64 self-contained ilova va xizmatning ishga tushishi (D qarori 7: fayllar faqat xesh bilan tekshiriladi);
- D18 o'tishi: `NetSchoolHelper`, `Mesh Agent` va Electron'ning olib tashlanishi. Sinov ularni o'rnatmaydi, bu daraxt MSI si ham o'chirmaydi;
- SYSTEM hisobi: bu daraxt MSI si `LocalService` qayd etadi. D18 paketida hisob SYSTEM bo'ladi; o'shanda `check-wine.sh`, `verify.py` va Setup dagi kutilgan qiymat o'zgaradi.

**3. O'qituvchi** (`check-build.sh` payload'dan sinov juftligini qayta yig'adi):

```sh
docker run --rm --pull never --network none --user "$(id -u):$(id -g)" \
  -v "$PWD/packaging/windows/teacher:/recipe:ro" -v "$t:/r:ro" netschool-teacher-pack:b04 sh -ec '
    python3 /recipe/verify.py /r/payload /r/unsigned
    python3 /recipe/verify.py /r/payload /r/staged
    python3 /recipe/check-bundle.py /r/staged /r/setup
    sh /recipe/check-build.sh /r/payload /tmp/build'
sh scripts/migration/package-scan.sh "$t/setup/NetSchool-Teacher-Setup.exe" "$t/staged/NetSchool-Teacher.msi"
```

Skan 0 bo'lishi kerak. O'qituvchining o'rnatish sikli Mac'da sinalmaydi.

**Unix:** reliz kataloglarida Unix paketi yo'q, shuning uchun `packaging/linux/student` va `packaging/macos/student` tekshiruvlari qayta yurgizilmadi.

### Fizik qadamlar (S1)

Toza Windows 10/11 **Pro** va **Home** x64. Har bir PC uchun `docs/poc/templates/migration-protocol.md` dan nusxa `docs/poc/results/<sana>-e04-<PC nomi>-manual.md` ga to'ldiriladi (reliz versiyalari, sana, Windows nashri, qurilma ID si). Faqat yozma bayonnoma so'raladi: E04 ning dalil qadami (step ID) yo'q. [Darvozalar](migration-gates.md) jadvalida E04 uchun alohida qator yo'q: bayonnomani `E07.imzo` bayonnomasiga havola qilish TAKLIF, egasi tasdiqlamagan. Avval har bir juftlikni [`check-signed.ps1`](../../packaging/windows/teacher/README.md#windowsda-oflayn-tekshiruv) bilan tekshiring. Har bir qadamda chiqish kodi va davomiylikni yozing.

Talaba (administrator). Qadamlar **D18 paketini** talab qiladi (bu daraxtning talaba paketi emas). Xizmati qo'lda ishga tushadigan (demand start) paket bilan qadam o'tmasa, eski Companion'ni o'rnatib aylanib o'tmang: sinovni to'xtating va bayonnomaga yozing.

Hamma buyruqlar bitta administrator PowerShell oynasida. `$old` va `$new` N−1 va N reliz kataloglari (`setup\` va `staged\manifest.json` bilan):

```powershell
$old = 'D:\e04\n-1'
$new = 'D:\e04\n'
$m1 = Get-Content "$old\staged\manifest.json" -Raw | ConvertFrom-Json
$m2 = Get-Content "$new\staged\manifest.json" -Raw | ConvertFrom-Json
function Get-Expected($m) { "$($m.version) $($m.productCode) fayllar: $(@($m.files.PSObject.Properties).Count)" }
function Get-Installed {
    Get-ChildItem HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty |
        Where-Object DisplayName -eq 'NetSchool Student' | ForEach-Object { "$($_.DisplayVersion) $($_.PSChildName)" }
    "fayllar: $(@(Get-ChildItem "$env:ProgramFiles\NetSchool Student" -Recurse -File -Force -ErrorAction SilentlyContinue).Count)"
}
$identity = 'companion\device.json', 'companion\device.key', 'companion\hub-ca.pem',
    'helper\device.json', 'helper\helper.key', 'helper\hub-ca.pem'
$required = 'companion\device.json', 'companion\device.key', 'helper\helper.key'
function Get-Identity {
    $h = @{}
    foreach ($f in $identity) {
        $p = "$env:ProgramData\NetSchool\$f"
        if (Test-Path -LiteralPath $p -PathType Leaf) { $h[$f] = (Get-FileHash -LiteralPath $p -ErrorAction Stop).Hash }
    }
    $h
}
function Test-Identity($before) {
    $ErrorActionPreference = 'Stop'
    if (-not $before.Count) { throw "PROFIL: O'TMADI, 2-qadam xeshlari yo'q" }
    $after = Get-Identity
    $bad = 0
    foreach ($f in $identity) {
        if ($required -contains $f -and -not $after[$f]) { "$f yo'q"; $bad++ }
        elseif ($before[$f] -ne $after[$f]) { "$f farq qiladi"; $bad++ }
        elseif ($after[$f]) { "$f bir xil" }
    }
    if ($bad) { "PROFIL: O'TMADI" } else { "PROFIL: O'TDI" }
}
```

Profil tekshiruvi qurilma shaxsi fayllarini solishtiradi. `companion\device.json`, `companion\device.key` va `helper\helper.key` bo'lishi shart. `helper\device.json` va ikkala katalogdagi `hub-ca.pem` 2-qadamda bor bo'lsa, o'zgarmay qoladi (`hub-ca.pem` faqat enroll'ga CA berilganda yoziladi). Shu fayllardan biri 2-qadamda yo'q bo'lib, keyin paydo bo'lsa, bu ham farq: bayonnomaga yozing. `helper\` dagi boshqa fayllar (`lock.json`, `baseline.json`, `os-state.json`, jurnallar, yangilash belgilari) ish holati: yaxshi yangilashda o'zgarishi mumkin, solishtirilmaydi.

2, 3 va 5-qadam `PROFIL: O'TDI` chiqmasa o'tmadi. Talaba qadamlarida qizil xato chiqsa ham qadam o'tmadi.

1. N−1 ni o'rnating va «Ha» ni bosing. Chiqish kodi 0. `Get-Installed` bitta qayd beradi: versiya, mahsulot kodi va fayllar soni `Get-Expected $m1` bilan bir xil. `sc.exe qc NetSchoolStudent` da hisob SYSTEM.

```powershell
(Start-Process "$old\setup\NetSchool-Student-Setup.exe" -Wait -PassThru).ExitCode
Get-Installed
Get-Expected $m1
sc.exe qc NetSchoolStudent
```

2. Qurilmani hubga ulang, qurilma ID sini yozing. Self-contained x64 ilova va xizmat ishga tushishini belgilang (D qarori 7). So'ng profil xeshlarini oling. Shart fayllardan biri yo'q bo'lsa, `PROFIL: O'TMADI` chiqadi.

```powershell
$before = Get-Identity
Test-Identity $before
```

3. N ni o'rnating. Chiqish kodi 0. `Get-Installed` faqat N qaydini beradi, `Get-Expected $m2` bilan bir xil. N−1 versiyasi yoki kodi ko'rinsa, yangilash bo'lmagan. `Test-Identity` `PROFIL: O'TDI` yozadi. Qurilma ID si o'zgarmaydi.

```powershell
(Start-Process "$new\setup\NetSchool-Student-Setup.exe" -Wait -PassThru).ExitCode
Get-Installed
Get-Expected $m2
Test-Identity $before
```

4. Panelda shu qurilmaga «Xabar yuborish». Birinchi xabar tasdiqlanganini yozing.
5. Olib tashlang. Chiqish kodi 0, `Get-Installed` qayd bermaydi va fayllar 0, `sc.exe query NetSchoolStudent` 1060 qaytaradi. `Test-Identity` yana `PROFIL: O'TDI` yozadi.

```powershell
(Start-Process msiexec.exe -ArgumentList '/x', $m2.productCode, '/qn', '/norestart' -Wait -PassThru).ExitCode
Get-Installed
sc.exe query NetSchoolStudent
Test-Identity $before
```

O'qituvchi (joriy foydalanuvchi, administratorsiz):

1. N−1 Setup, so'ng N Setup. Fayllar soni va `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall` dagi qaydni (versiya) yozing. Ilova ochilishini belgilang.
2. Olib tashlang: qayd va ilova fayllari qolmaydi.

Ixtiyoriy avtomatik qism, faqat bir martalik domensiz VM da: N−1 va N ning `staged/` kataloglarini `$packages\previous` va `$packages\current` ga nusxalang, so'ng `check-windows.ps1 -Packages $packages -DisposableVM`. U `LocalService` va `NetSchool.Watch.exe` ni kutadi, D18 paketiga moslanishi kerak. Release kataloglari bilan hali yurgizilmagan.
