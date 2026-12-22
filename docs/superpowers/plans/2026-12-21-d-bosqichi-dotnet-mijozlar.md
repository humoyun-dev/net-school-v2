# D bosqichi: yangi .NET mijozlari · amalga oshirish rejasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Electron Companion va Windows Go helper bajaradigan barcha vazifalar .NET 10 talaba xizmatiga va o‘quvchi sessiyasidagi Win32 oynasiga ko‘chiriladi. O‘qituvchi ilovasi WPF’da yakunlanadi. v1 API va hub xatti-harakati o‘zgarmaydi. D bosqichi oxirida Windows talaba kompyuterida Electron, Go helper va `netschool-watch` qolmaydi. Go’da faqat `NetSchool.Media.exe` (`native/media`) ishlaydi.

**Architecture:** Logika platformaga bog‘lanmagan `NetSchool.Device` (`net10.0`) kutubxonasida yoziladi va portlar orqali ishlaydi. Companion’dagi `core`/`main` bo‘linishi saqlanadi. Windows adapterlari `NetSchool.Service` va `NetSchool.Student.Windows` loyihalarida yupqa bo‘ladi. Ularning qabuli har vazifadagi «Fizik Windows» qatorida yoziladi. Session 0 da SYSTEM huquqi bilan ishlaydigan `NetSchoolStudent` xizmati qurilmaning **yagona imzolovchisi**. Qurilma kaliti va D08 dan boshlab helper kaliti faqat shu jarayonda turadi. Heartbeat, buyruqlar, kvitansiyalar, fayllar, miniatura WS, yozuvni yuklash va namoyish ruxsatlari hubga faqat xizmat orqali boradi. `NetSchool.Student.exe` o‘quvchi sessiyasida himoyalangan DACL bilan ishga tushadi. U faqat oynalarni chizadi va ekranni oladi, hubga ulanmaydi. Xizmat bilan aloqa sessiyaga xos nomli quvur orqali bo‘ladi. Buyruqlar barcha turlar uchun v1 long-poll `GET /api/v1/device/commands?wait=25` orqali olinadi, har qurilmada bitta transport ishlaydi. B01 WSS yo‘li (`/device/messages/ws`) faqat `message.show` ni tashigani uchun ishlatilmaydi.

**Tech Stack:** .NET SDK 10.0.405, runtime 10.0.16. Talaba oynasi WinForms, o‘qituvchi ilovasi WPF. Bog‘liqliklar: `Microsoft.Extensions.Hosting.WindowsServices` 10.0.16, Ed25519 uchun `BouncyCastle.Cryptography` 2.7.0, mavjud `Vortice.MediaFoundation`/`Vortice.Direct3D11` 3.9.0. Win32 chaqiruvlari `LibraryImport` bilan. .NET 10 BCL’da alohida Ed25519 yo‘q. `System.Security.Cryptography` faqat kompozit `…WithEd25519` ML-DSA nomini beradi. Sinovlar: konsol `checks` loyihalari (`--portable`), osx-arm64 `DeviceHost` bilan vitest `migration`/`load`, Wine 10 + Xvfb.

**Spec:** [28 haftalik ish jadvali](2026-12-21-dotnet-go-ish-jadvali.md), D01–D09 va qabul mezonlari. Xatti-harakat manbai — shu shox HEAD’idagi `apps/companion/src` va `native/helper/internal`. Har vazifada qaysi fayl va test ko‘chirilishi yozilgan. Bog‘liq hujjatlar: [B bosqichi natijalari](2026-12-20-dotnet-go-migratsiya.md), [C bosqichi rejasi](2026-12-21-c-bosqichi-go-server.md), ADR [0014](../../adr/0014-windows-helper.md), [0020](../../adr/0020-teacher-screen-share.md), [0021](../../adr/0021-self-update.md), [0022](../../adr/0022-os-restrictions.md), [0027](../../adr/0027-unix-helper.md), [0030](../../adr/0030-screen-recording.md), [0031](../../adr/0031-one-step-setup.md), [0032](../../adr/0032-auto-update.md).

**C08 va fizik sinovlar haqida:** Jadvalda D vazifalari C08 dan keyin keladi. v1 shartnomasi o‘zgarmagani uchun D sinovlari hozirgi NestJS hubida yuradi. C bo‘yicha ko‘chirilgan yo‘llar Go hubida ham sinaladi. Egasining qaroriga ko‘ra fizik Windows sinovlari oxirida birga o‘tkaziladi. Har bir vazifa lokal Mac’da tugaydi va qolgan fizik tekshiruvini alohida yozadi. Task 20 ularni bitta runbook’ka yig‘adi. Fizik sinov o‘tmaguncha D qatorlari va tegishli mezonlar «ochiq» deb qoladi.

## Global Constraints

- Shox faqat lokal: `feat/dotnet-go-migration` push yoki merge qilinmaydi (`main` ga merge hub va PC’larga avtomatik joylashtiradi).
- Hujjat, README va izohlar o‘zbekcha. Commitlar inglizcha conventional formatda yoziladi: `feat(device)`, `feat(service)`, `feat(student)`, `feat(teacher)`, `test(migration)`, `docs(plan)`.
- .NET faqat `mcr.microsoft.com/dotnet/sdk:10.0.405` konteynerida yig‘iladi. Mac’da SDK yo‘q. `~/.netschool/migration-lab/bin/dotnet` faqat tayyor probni ishga tushiradigan o‘ram. Paketlarni birinchi marta tiklash tarmoq bilan bajariladi, keyingi yig‘ishlar `--network none` bilan ishlaydi.
- Barcha loyihalarda `Nullable=enable`, `TreatWarningsAsErrors=true`, `RestorePackagesWithLockFile=true`. Windows loyihalari `net10.0-windows10.0.19041.0`, `win-x64` va self-contained bilan yig‘iladi.
- Faqat bitta yangi NuGet paketi qo‘shiladi: `BouncyCastle.Cryptography` 2.7.0. SQLite ishlatilmaydi. Holat atomar JSON fayllarida saqlanadi (`JsonFile`).
- `NetSchool.Device` Windows, WinForms, WPF va P/Invoke ishlatmaydi. Unga `net10.0` dan boshqa TFM berilmaydi.
- TLS tekshiruvi hech qachon o‘chirilmaydi. Hub CA profildagi `hub-ca.pem` dan olinadi. `DangerousAcceptAnyServerCertificateValidator` va `true` qaytaradigan callback taqiqlanadi. Nom mos kelmasa, so‘rov har doim rad etiladi.
- Repoga hech qanday maxfiy yoki imzo kaliti qo‘shilmaydi. Sinov kalitlari va CA har test uchun yangidan yaratiladi. Paketlar E02 gacha imzosiz qoladi.
- v1 API o‘zgarmaydi. Wire shartnomasi `packages/contracts` zod sxemalari bilan belgilanadi. Imzo formati `NSDEV1` (`packages/contracts/fixtures/device-signature.json`). Helper so‘rovlari `x-ns-signer: helper` sarlavhasi bilan yuboriladi (ADR 0014).
- Kadrlar, ya’ni miniatura, namoyish va yozuv baytlari DB, outbox, audit, log va xizmatning JSON holatiga yozilmaydi. Yozuv baytlari faqat spool fayllarida saqlanadi.
- Ixtiyoriy shell yoki masofaviy terminal yo‘q. Xizmat faqat mutlaq yo‘ldagi qat’iy dasturlarni ishga tushiradi: `msiexec.exe` va qat’iy matnli skript bilan `powershell.exe`. Hubdan kelgan matn skriptga qo‘shilmaydi.
- Ekran yozuvi hubning `recordingLease` ruxsatisiz boshlanmaydi. Avval ko‘rinadigan belgi chiziladi, keyin olish boshlanadi. Har qanday uzilishda yozuv to‘xtaydi. Faqat ekran olinadi: kamera va mikrofon yo‘q.
- O‘quvchi ekranini sinfga ko‘rsatish uchun undan rozilik so‘ralmaydi. Ekranda bosishga xalaqit bermaydigan belgi ko‘rinadi.
- Dastur taqiqi administratorga ham amal qiladi. Istisno faqat `os.allowedApps` orqali `publisher+product` bo‘yicha beriladi.
- Fizik Windows tekshiruvlari oxirgi qo‘shma sessiyada bajariladi. Wine natijasi `docs/poc/capability-matrix.md` dagi biror bandni `passed` qilmaydi.
- Laboratoriyalarda faqat Windows ishlaydi. D07 faqat B05 ni saqlaydi va Unix uchun yangi funksiya qo‘shmaydi.
- Lab: `source ~/.netschool/migration-lab/env.sh`. Go hub kerak bo‘lsa, vitest’dan oldin `~/.netschool/migration-lab/go-build.sh current` bajariladi. Jonli `netschool-*` konteynerlariga ulanilmaydi.

Buyruqlar (repo ildizidan):

```sh
nsdotnet() { docker run --rm --pull never --network "${NS_NETWORK:-none}" -v "$PWD:/repo" -v netschool-nuget:/root/.nuget/packages \
  -w /repo -e DOTNET_NOLOGO=1 -e DOTNET_CLI_TELEMETRY_OPTOUT=1 mcr.microsoft.com/dotnet/sdk:10.0.405 dotnet "$@"; }
nswine() { docker run --rm --init --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -e WINEPREFIX=/home/tester/.wine-ns -e WINEARCH=win64 -e WINEDEBUG=-all -e DOTNET_gcConcurrent=0 -e DOTNET_TieredCompilation=0 \
  -v "$PWD:/repo:ro" -w /repo netschool-student-b04-wine timeout 300s sh -c \
  'WINEDLLOVERRIDES="mscoree,mshtml=" xvfb-run -a /usr/lib/wine/wine64 wineboot -i >/dev/null 2>&1
   WINEDLLOVERRIDES="mshtml=;mscoree=b;winedbg.exe=d" xvfb-run -a /usr/lib/wine/wine64 "$@"' sh "$@"; }
# Birinchi tiklash:   NS_NETWORK=bridge nsdotnet restore <csproj>      (keyingi buyruqlarga --no-restore)
# Portable sinov:     nsdotnet run -c Release --no-restore --project <checks.csproj> -- --portable   → har qatorda OK, kod 0
# Wine sinovi:        nsdotnet publish <check.csproj> -c Release --no-restore -o <check>/bin/wine  (RID win-x64 csproj’da)
#                     nswine <check>/bin/wine/<Check>.exe <rejim>                          → kod 0
# e2e:                sh scripts/migration/build-device-host.sh "$HOME/.netschool/migration-lab/bin/device-host"
#                     MIGRATION_DEVICE_HOST="$HOME/.netschool/migration-lab/bin/device-host/NetSchool.DeviceHost" \
#                       pnpm exec vitest run --project migration <fayl>
```

`nsdotnet` 2026-12-21 da sinab ko‘rildi. Tarmoq bilan restore, keyin `--network none` va `--no-restore` bilan win-x64 publish ishladi. `nswine` ning dastlabki ko‘rinishi ishga tushmagan edi. Rosetta ostidagi Wine x64 da self-contained exe ichidagi `System.Runtime.dll` ni topa olmadi («Module not found»), garchi fayl joyida bo‘lsa ham. B04 dagi WPF sinovida ham xuddi shu xato chiqqan. Task 3 dan oldin bu ochiq savol 7 bo‘yicha hal qilinadi.

`DOTNET_gcConcurrent=0` va `DOTNET_TieredCompilation=0` faqat Rosetta ostidagi Wine x64 sinovlarida ishlatiladi. B02 da shu sozlamalarsiz `SIGTRAP` chiqqan. Bu ikki sozlama paketga qo‘shilmaydi. Yangi Wine prefiksini yaratish Rosetta’da bir necha daqiqa davom etadi.

- `tests/migration/ClassroomContract.cs` yoki `NetSchool.Client` o‘zgarsa (Task 8, 20), vitest’dan oldin `~/.netschool/migration-lab/readers-build.sh` qayta yurgiziladi. Vitest `dotnet` o‘rami orqali tayyor probni ishga tushiradi.
- e2e’ning Go hub varianti faqat kerakli yo‘l `tests/migration/go-routes.txt` da bo‘lsa yuradi (`test.skipIf`). Har vazifada u bog‘liq bo‘lgan C vazifasi ko‘rsatilgan. Nest varianti har doim yuradi.

## Review Focus

1. **Xizmat quvurini egallash yoki unga begona jarayon ulanishi.** O‘quvchi sessiyasidagi boshqa jarayon `\\.\pipe\netschool-student-<sessiya>` nomini birinchi bo‘lib yaratishi yoki UI o‘rniga ulanishi mumkin. Bunda soxta `rendered`, `help` yoki `submit` yuboriladi. Xizmat UI dan oldin quvurni `FILE_FLAG_FIRST_PIPE_INSTANCE` bilan yaratadi. Har ulanishda mijoz PID ni o‘zi ishga tushirgan UI PID bilan solishtiradi. UI esa server PID ni SCM’dagi `NetSchoolStudent` PID bilan solishtiradi. Sinov Task 3 da.
2. **UI jarayoniga `setx` orqali kod kiritish.** `DOTNET_STARTUP_HOOKS`, `CORECLR_ENABLE_PROFILING`/`CORECLR_PROFILER_PATH`, `COMPlus_*` va `DOTNET_*` foydalanuvchi muhitidan himoyalangan UI ga o‘tsa, o‘quvchi kodi UI ichida ishlaydi. Electron’dagi `ELECTRON_RUN_AS_NODE` xavfi shu ko‘rinishda qaytadi. Muhit filtri ularni olib tashlaydi va `StartupHookSupport=false` qo‘yiladi. Sinov Task 3 da.
3. **SYSTEM xizmati o‘quvchi tanlagan yo‘lni o‘qishi.** Topshiriq yuborilayotganda xizmat yo‘lni o‘zi ochsa, o‘quvchi boshqa foydalanuvchining yoki tizimning faylini hubga chiqarib yuborishi mumkin. Quvur protokolida yo‘l maydoni yo‘q. Faylni UI o‘quvchi huquqi bilan o‘qiydi va baytlarini xizmatga uzatadi. Sinov Task 3 va 11 da.
4. **Qayta yetkazish yoki qulashdan keyin buyruqning ikki marta bajarilishi.** Natija avval `OutcomeStore` ga yoziladi, keyin kvitansiya yuboriladi. Xabar qayta ko‘rsatilmaydi. Qayta yetkazilgan fayl nomi, hajmi va SHA-256 si bir xil bo‘lsa, «(2)» nusxasi yaratilmaydi. Sinov Task 2, 10 va 11 da.
5. **O‘tishda Go helper va .NET xizmati birga ishlashi yoki jurnal yo‘qolishi.** Ikki jarayon bir vaqtda bloklashi yoki bitta helper kaliti bilan imzolashi mumkin. Imzo hisoblagichlari to‘qnashib, so‘rovlar rad etiladi. Go yozgan `lock.json`, `policy-journal.json`, `cad-journal.json`, AppLocker va dasturlar jurnali o‘qilmasa, qoldiq siyosat qaytarilmaydi. `NetSchoolHelper` qaydi turganda .NET hech narsani qo‘llamaydi. Go jurnallari aynan o‘sha format bilan o‘qiladi. Sinov Task 18 da.

---

## Inventar: Companion → vazifa

Tekshiruv `ls apps/companion/test` bo‘yicha qilindi. Ro‘yxatdagi har bir test fayli quyidagi qatorlardan biriga tegishli.

| Imkoniyat | Manba (src · test) | Vazifa |
| --- | --- | --- |
| Profil (`device.json`, `device.key`, `hub-ca.pem`), buzilgan ro‘yxat holati | `core/machine-store.ts` · `machine-store.test.ts` | 1 |
| Ed25519 `NSDEV1` imzosi, soat farqini tuzatish | `core/identity.ts` · `identity.test.ts`, `signature-fixture.test.ts` | 1 |
| HubClient: CA biriktirish, fail-closed TLS, control/poll yo‘laklari, hajm chegarasi, oqim | `core/hub-client.ts` · `hub-client.test.ts` | 1 |
| Heartbeat, `tls_error`/`rejected`/`offline` holatlari, backoff | `core/agent.ts` · `agent.test.ts` | 2, 10 |
| Buyruqlarni qayta ishlash, natija keshi, kvitansiyani qayta yuborish | `core/commands.ts`, `core/cache.ts` · `commands.test.ts`, `cache.test.ts` | 2 |
| Overlay ijarasi (120 s, `sequence`, monoton va uptime soati, rebootdan keyin tiklanmaydi) | `core/overlay.ts`, `core/clock.ts` · `overlay.test.ts` | 2 |
| Capability hisoboti | `core/capabilities.ts` · `capabilities.test.ts` | 2 |
| Yordam so‘rash/qaytarib olish, Ctrl+Alt+Y holat oynasi | `core/agent.ts`, `renderer/status.ts`, `main/main.ts` | 2, 4 |
| Xabar oynasi va chizilganini tasdiqlash | `main/message-presentation.ts`, `renderer/message.ts` · `message-presentation.test.ts` | 4 |
| i18n: uz/ru/en | `core/i18n.ts` · `i18n.test.ts` | 4 |
| Bitta nusxa, sinov build’i bayrog‘i, renderer xavfsizligi, IPC jo‘natuvchisini tekshirish | `main/main.ts`, `main/security.ts`, `main/ipc.ts` · `build.test.ts`, `security.test.ts`, `ipc.test.ts` | 3, 4 |
| Overlay oynalari, qayta yuklash cheklovi | `main/windows.ts`, `renderer/overlay.ts`, `core/reload-budget.ts` · `reload-budget.test.ts` | 5 (cheklov o‘rniga supervisor, Task 3) |
| Kuchli bloklash: o‘rta IL hook, HKCU `LockPolicy` | `core/hard-lock.ts`, `key-policy.ts`, `lock-policy.ts`, `main/win-keyboard-hook.ts`, `windows-registry.ts` · 5 ta test | 12. SYSTEM guard va HKU siyosati ularni almashtiradi. |
| Miniatura (JPEG, WS, 4409/4000 yopish kodlari) | `core/thumbnails.ts`, `main/capture.ts` · `thumbnails.test.ts` | 6 |
| Ekran yozuvi: ijara, belgi, spool, yuklash, D: katalogi, 7 kun / 2 GiB | `core/recording.ts`, `main/record*.ts`, `renderer/recorder.ts` · `recording*.test.ts`, `recorder-indicator.test.ts` | 7 |
| O‘qituvchi ekranini ko‘rish | `core/show.ts`, `renderer/show.ts` · `show.test.ts` | 9 |
| O‘quvchi ekranini sinfga ko‘rsatish va belgisi | `renderer/present.ts`, `main/windows.ts` | 9 |
| Dars faylini qabul qilish va topshiriq yuborish | `core/files.ts` · `files.test.ts` | 11 |
| P2c siyosati: bazaviy kesh, dars ijarasi, kvitansiya, web pipe, `web.filter` | `core/policy-sync.ts`, `main/web-pipe.ts` · `policy-sync.test.ts`, `web-pipe.test.ts`, `web-socket.test.ts` | 15 (`web-socket` Unix → 19) |
| Oboi qo‘riqchisi va maktab oboi rasmi | `core/wallpaper-guard.ts`, `wallpaper-image.ts`, `main/win-wallpaper.ts` · 2 ta test | 14 |
| Ro‘yxatdan o‘tish (`nse_`/`nsk_`, MachineGuid, `helper-key`/`set-hub`), bir qadamli `setup` (0–6 kodlari) | `core/{enroll,setup,helper,machine-guid}.ts`, `cli/*` · `enroll.test.ts`, `setup.test.ts`, `machine-guid.test.ts` | 17 |
| Windows paketi, `.nsu` to‘plami, reliz | `scripts/pack-win.mjs`, `bundle.mjs` · `pack-win.test.ts`, `update-bundle.test.ts`, `release.test.ts` | 18 (CI yo‘llari H03 da) |
| Unix: tray, `relaunch-watch`, Linux/macOS paketlari | `main/tray.ts`, `core/relaunch-watch.ts` · `relaunch-watch.test.ts`, `pack-linux.test.ts`, `pack-mac.test.ts` | 19, Electron bilan olib tashlanadi |
| `NETSCHOOL_COMPANION_LOCALE` muhit o‘zgaruvchisi | `main/main.ts` | Olib tashlanadi. Helper ishga tushirganda `NETSCHOOL_*` allaqachon tozalanardi (ADR 0014), shuning uchun u ishlab chiqarishda hech qachon ishlamagan. |

## Inventar: Windows Go helper → vazifa

| Imkoniyat | Go paketi | Vazifa |
| --- | --- | --- |
| SCM xizmati, xizmat DACL, qayta ishga tushirish | `cmd/netschool-helper/run_windows.go`, `service/run_windows.go` | 3 |
| UI ni sessiyada ishga tushirish: tozalangan muhit, himoyalangan SD, supervisor | `session`, `supervise`, `service/procacl_windows.go` | 3 |
| Himoyalangan ma’lumot katalogi (ACL, reparse point’ga qarshi) | `fsacl`, `install/hives_windows.go` | 3, 18 |
| `lock-state` so‘rovi, `lock.json`, helper holati hisoboti | `hub/client.go`, `lock`, `service/service.go` | 12 |
| SYSTEM klaviatura guard’i va uning quvuri | `guard`, `keys` | 12 |
| Bloklash vaqtidagi reyestr siyosati va jurnali, drift | `policy` | 12 |
| Process guard | `procguard` | 13 |
| Ctrl+Alt+Del (WEKF) va jurnali | `cad` | 13 |
| OS siyosati: AppLocker, `allowedApps`, olib turish, `standardUser`, `lockWallpaper`, `applocker-restore` | `applocker`, `osrules`, `hub/policy.go`, `service/policy.go` | 14 |
| Brauzer: majburiy kengaytma, native messaging manifesti va ACL, native host rejimi | `browser`, `nativehost` | 15 |
| Dasturlarni o‘rnatish va olib tashlash (P2g), paketlar | `software`, `hub/software.go`, `service/software.go` | 16 |
| Hisob amallari va inventari | `accounts`, `hub/account.go`, `service/account.go` | 16 |
| Uyquga ketmaslik, MeshAgent kuzatuvi va tiklash | `keepawake`, `meshwatch`, `service/meshrecovery.go` | 16 |
| Voqealar jurnali, log chegarasi, soat | `service/{eventlog,loglimit,clock}_windows.go` | 16 |
| `install`/`uninstall`/`helper-key`/`set-hub` | `install`, `cmd/netschool-helper/install_windows.go` | 17 |
| `.nsu` o‘z-o‘zini yangilash va 3 daqiqada qaytish | `update`, `service/run_windows.go` (`runUpdate`) | 18 |
| `netschool-watch` tomosha brokeri | `cmd/netschool-watch` | 9. Vazifasi xizmatga o‘tadi va broker Windows paketidan chiqariladi. |
| Unix helper va `hubstatus` | `*_unix.go`, `hubstatus` | 19. Unix’da o‘zgarmaydi. |

`apps/desktop` (Electron o‘qituvchi qobig‘i) Task 8 ga o‘tadi. WPF ichida brauzer bo‘lmagani uchun panel tizim brauzerida ochiladi. Bitta nusxa qoidasi saqlanadi. Ulashish belgisi WPF sarlavhasida va vazifalar panelidagi belgida ko‘rinadi. Kichraytirilgan oynada ulashish B02 qoidasiga ko‘ra to‘xtaydi, shuning uchun tray kerak emas.

## Fayl tuzilishi

| Joy | Vazifasi |
| --- | --- |
| `native/dotnet/NetSchool.Device/` (yangi, `net10.0`) | Profil, imzo, HubClient, soatlar, `JsonFile`, `Backoff`, agent, buyruqlar, overlay ijarasi, capability, fayllar, miniatura va yozuvni yuklash, siyosat, namoyish nazoratchisi, quvur protokoli (`Ipc/`). `Helper/` ichida Go helper’dan ko‘chgan sof mantiq: lock, tugma siyosati, procguard qarori, AppLocker XML, brauzer rejasi, dastur va hisob jurnallari, `.nsu` tekshiruvi |
| `native/dotnet/NetSchool.Device/checks/DeviceCheck.csproj` | Portable sinovlar va TS/Go vektorlari |
| `native/dotnet/NetSchool.Service/` (mavjud) | SCM xizmati va Windows adapterlari (`Windows/`): sessiya, quvur serveri, `--guard`, reyestr, procguard skaneri, PowerShell portlari, brauzer reyestri, native host rejimi, `msiexec`, keepawake, MeshAgent |
| `native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj` | Portable va Wine sinovlari |
| `native/dotnet/NetSchool.Student.Windows/` (mavjud) | Oynalar: holat va yordam, xabar, overlay, bildirishnoma, yozuv belgisi, ko‘ruvchi va taqdimot. Ekran olish, quvur mijozi |
| `native/dotnet/NetSchool.Teacher/`, `NetSchool.Client/` (mavjud) | D03 buyruqlari, natijalar, hodisalar |
| `tests/migration/DeviceHost/` | e2e uchun ekransiz osx-arm64 agent xosti: stdout’da JSON qatorlar, stdin orqali boshqaruv, `--agents N` |
| `scripts/migration/{build-device-host.sh,companion-vectors.ts,helper-vectors.sh}`, `tests/migration/{companion,helper}-vectors.json` | Xost yig‘ish va TS/Go sinov vektorlari |
| `apps/api/test/migration/device-*.e2e.ts`, `device-host.ts`, `apps/api/load/device-reconnect.load.ts` | e2e va yuk sinovlari |
| `packaging/windows/student/` | MSI: SYSTEM xizmati, Watch’siz tarkib, o‘tish (Task 18) |

Quvur formati Task 3 da belgilanadi. Undagi xabar turlari keyingi vazifalarda qo‘shiladi. Har yangi tur `PipeMessages` ga qat’iy sxema bilan kiritiladi.

---

### Task 1: `NetSchool.Device` asosi: profil, imzo va hub mijozi (D01)

**Files:**
- Create: `native/dotnet/NetSchool.Device/NetSchool.Device.csproj` (`net10.0`, `BouncyCastle.Cryptography` 2.7.0, lock fayli)
- Create: `native/dotnet/NetSchool.Device/{DeviceProfile,DeviceKey,RequestSigner,HubClient,HubException,PinnedCa,DeviceClock,JsonFile}.cs`
- Create: `native/dotnet/NetSchool.Device/checks/{DeviceCheck.csproj,Program.cs,SignerChecks.cs,ProfileChecks.cs,HubClientChecks.cs}`
- Create: `tests/migration/DeviceHost/{DeviceHost.csproj,Program.cs}` (bu vazifada faqat `request` buyrug‘i bor)
- Create: `scripts/migration/build-device-host.sh` (SDK konteynerida osx-arm64 self-contained publish, birinchi argument chiqish katalogi)
- Create: `apps/api/test/migration/{device-host.ts,device-signing.e2e.ts}`
- Manba: `apps/companion/src/core/{machine-store,identity,hub-client}.ts` va ularning testlari, `native/helper/internal/hub/signer.go`

**Interfaces:**
- Produces:
  - `DeviceProfile.Load(string dir) -> DeviceProfile?`: `null` qurilma ro‘yxatdan o‘tmaganini bildiradi. Buzilgan profil `ProfileException` beradi va UI uni «enrollmentBroken» deb ko‘rsatadi. Maydonlar: `Uri HubOrigin, Guid DeviceId, Guid SiteId, string PublicKey, DateTimeOffset EnrolledAt, DeviceKey Key, string? CaPem`. `device.json` `machine-store.ts` dagi `configSchema` bilan aynan mos bo‘lishi va strict tekshirilishi kerak. `device.key` Ed25519 PKCS#8 PEM formatida.
  - `DeviceKey.FromPem(string) / DeviceKey.Generate() -> (DeviceKey, string publicKeySpkiB64Url)`, `byte[] Sign(ReadOnlySpan<byte>)`, `string ClaimProof(string token, string publicKey)`. Imzolanadigan matn: `NSCLAIM1\n<token>\n<publicKey>`.
  - `RequestSigner(DeviceKey key, Guid deviceId, string? signer, Func<long> wallMs)`: `IReadOnlyList<KeyValuePair<string,string>> Sign(string method, string pathWithQuery, ReadOnlySpan<byte> body)`, `long HubTimeMs()`, `void SyncClock(long hubMs)`. Sarlavhalar: `x-ns-device-id`, `x-ns-timestamp`, `x-ns-signature` va berilgan bo‘lsa `x-ns-signer`. Timestamp lock ichida qat’iy o‘sadi. 5 s tolerans va `#last` ni tortish `identity.ts` bilan bir xil.
  - `HubClient(Uri origin, string? caPem, RequestSigner signer, HttpMessageHandler? inner = null)`: `Task<T?> SendJsonAsync<T>(HttpMethod m, string path, object? body, JsonTypeInfo<T>? reply, HubCall call, CancellationToken ct)`, `Task DownloadAsync(string path, string tempFile, long size, CancellationToken ct)`, `Task UploadAsync(string path, Stream from, long size, CancellationToken ct)`. `HubCall` maydonlari `{ HubLane Lane = Control; TimeSpan Timeout = 10 s }`. `Control` yo‘lagi ketma-ket ishlaydi, `Poll` alohida. Javob tanasi 2 MiB gacha, xato tanasi 64 KiB gacha. Oqim 60 s jim tursa uziladi. Har javobdagi `Date` sarlavhasi `SyncClock` ga beriladi.
  - `HubException(HubErrorKind Kind, int? Status, string? Code, string? Reason)` va `HubErrorKind { Tls, Network, Timeout, Http }`. `bool IsTransient`: `Http` emas yoki status 401/408/425/429/≥500.
  - `PinnedCa.Validate(X509Certificate2? leaf, X509Chain? chain, SslPolicyErrors errors, string? caPem) -> bool`: CA berilsa, zanjir `CustomRootTrust` bilan quriladi. `RemoteCertificateNameMismatch` va `RemoteCertificateNotAvailable` har doim rad etiladi. CA bo‘lmasa, faqat `errors == None` qabul qilinadi.
  - `IClock` va `DeviceClock`: `long MonotonicMs` (`Stopwatch`), `long UptimeMs` (`Environment.TickCount64`), `long WallMs`, `long BootWallMs => WallMs - UptimeMs`.
  - `JsonFile.Read<T>(string path, JsonTypeInfo<T> type) -> T?` va `JsonFile.Write<T>(string path, T value, JsonTypeInfo<T> type)`. Yozuv vaqtinchalik faylga boradi, keyin `Flush(true)` va `File.Move(overwrite: true)`. Buzilgan yoki yo‘q fayl `null` qaytaradi.
  - DeviceHost: `NetSchool.DeviceHost request --profile <dir> --method <M> --path <p> [--body <json>]` stdout’ga `{"http":N,"body":…}` yozadi.

- [ ] **Step 1: Write the failing tests**
  - `SignerChecks`: `device-signature.json` dagi har vektor bo‘yicha imzo `expectedSignature` bilan baytma-bayt teng bo‘lishi kerak. Bir millisekundda uch chaqiruv `n`, `n+1`, `n+2` timestamp’larini beradi. `SyncClock(now+10 000)` dan keyin `HubTimeMs()−now ≈ 10 000`, keyingi `SyncClock(now+3 000)` dan keyin `≈ 0`. `signer:"helper"` bilan `x-ns-signer: helper` qo‘shiladi va imzo baytlari o‘zgarmaydi.
  - `ProfileChecks`: Companion yozgan `device.json` o‘qiladi. Ortiqcha maydon, `http://` origin va yo‘lli origin `ProfileException` beradi. Bo‘sh katalog `null` qaytaradi.
  - `HubClientChecks`: jarayon ichida test CA bilan `SslStream` serveri ko‘tariladi. To‘g‘ri CA bilan javob `200`. Begona CA va nomi mos kelmagan sertifikat `HubException{Kind=Tls}` beradi. `2 MiB+1` baytli javob xato bilan tugaydi. `401` va `{"error":{"code":"unauthenticated"}}` dan `Status=401, Code="unauthenticated"` chiqadi. 60 s oldinda turgan `Date` keyingi timestamp’ni hub vaqtiga suradi.
  - `device-signing.e2e.ts`: Nest test hubida TS fixture qurilma yaratadi va profilni Companion formatida yozadi. DeviceHost `POST /api/v1/device/heartbeat` uchun `200` oladi. Go hubdagi `POST /device/commands/:id/receipt` (go-receipt fixture) .NET imzosini qabul qiladi. Ayni timestamp bilan qayta yuborilgan so‘rov `401` oladi.
- [ ] **Step 2: Yiqilishini ko‘rish.** `NS_NETWORK=bridge nsdotnet restore native/dotnet/NetSchool.Device/checks/DeviceCheck.csproj`, so‘ng `nsdotnet run … -- --portable` loyiha yo‘qligi sababli yiqiladi.
- [ ] **Step 3: Fayllarni yozish.** BouncyCastle `Ed25519Signer` ishlatiladi. PEM `PemReader`/`PrivateKeyFactory` orqali o‘qiladi. `HttpClient` uchun `SocketsHttpHandler.SslOptions.RemoteCertificateValidationCallback = (_, c, ch, e) => PinnedCa.Validate(c as X509Certificate2, ch, e, caPem)` qo‘yiladi. Miniatura WS (Task 6) ham aynan shu callback’dan foydalanadi.
- [ ] **Step 4: O‘tishini ko‘rish.** `nsdotnet run -c Release --project native/dotnet/NetSchool.Device/checks/DeviceCheck.csproj -- --portable` kod 0 bilan tugaydi. `build-device-host.sh` dan keyin `pnpm exec vitest run --project migration apps/api/test/migration/device-signing.e2e.ts` o‘tadi.
- [ ] **Step 5: Commit** — `feat(device): add the .NET device identity, signer and hub client`

**Fizik Windows:** xizmat maktab CA’si yozilgan `hub-ca.pem` bilan haqiqiy hubga ulanadi. CA almashtirilsa, holat `tls_error` bo‘ladi.

### Task 2: Agent sikli, buyruqlar va overlay ijarasi (D01)

**Files:**
- Create: `native/dotnet/NetSchool.Device/{Agent,AgentStatus,CommandProcessor,OutcomeStore,OverlayLease,Capabilities,Backoff,DeviceJson}.cs`
- Create: `native/dotnet/NetSchool.Device/checks/{AgentChecks,CommandChecks,OverlayChecks,CapabilityChecks,BackoffChecks}.cs`
- Create: `scripts/migration/companion-vectors.ts`, `tests/migration/companion-vectors.json`, `apps/api/test/migration/companion-vectors.test.ts` (unit loyihasi, fayl yangiligini tekshiradi)
- Modify: `tests/migration/DeviceHost/Program.cs`. `run --profile <dir> --state <dir>` rejimi qo‘shiladi: stdout’ga `status`/`message`/`notice` JSON qatorlari chiqadi, stdin’dan `rendered`, `help`, `quit` o‘qiladi.
- Create: `apps/api/test/migration/device-agent.e2e.ts`
- Manba: `apps/companion/src/core/{agent,commands,overlay,capabilities,cache,clock}.ts` va testlari

**Interfaces:**
- Consumes: Task 1 dagi `HubClient`, `RequestSigner`, `IClock`, `JsonFile`
- Produces:
  - `IStudentUi`: `Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct)` faqat chizish tasdiqlangandan keyin `true` qaytaradi. UI bo‘lmasa, darhol `false`. Qo‘shimcha a’zolar: `void Publish(AgentStatus status)`, `void Notice(StudentNotice notice)`.
  - `CommandProcessor(HubClient hub, OutcomeStore outcomes, OverlayLease overlay, IStudentUi ui, IFileDelivery? files, Func<long> hubTimeMs)`: `Task HandleBatchAsync(IReadOnlyList<JsonElement> raw, CancellationToken ct)`, `Task FlushReceiptsAsync(CancellationToken ct)`, `Task DrainAsync()`. Qoidalar `commands.ts` bilan bir xil. Ro‘yxat `sequence` bo‘yicha `BigInteger` sifatida saralanadi. Avval `acknowledged` yuboriladi, terminal rad javobi kelsa buyruq bajarilmaydi. Natija avval saqlanadi, keyin yakuniy kvitansiya ketadi. Saqlangan natija qayta bajarilmaydi, faqat yuboriladi. Paketdagi keyingi `overlay.unlock` oldingi lock’ni qo‘llatmaydi. Noma’lum tur `failed/unsupported`, yaroqsiz payload `failed/error` oladi. Kvitansiya 3 marta, 250·2ⁿ ms oraliq bilan yuboriladi. `message.show` taqdimoti keyingi buyruqlarni to‘xtatib turmaydi.
  - `IFileDelivery`: `Task<string> ReceiveAsync(Guid commandId, JsonElement payload, CancellationToken ct)` saqlangan nomni qaytaradi. `TransientDeliveryException` olinsa, natija yozilmaydi va hub buyruqni qayta beradi. Boshqa xato `failed/error` bo‘ladi. Amalga oshirish Task 11 da. `file.deliver` fonda bajariladi va keyingi buyruqlarni to‘xtatmaydi.
  - `OutcomeStore(string path)`: `Outcome? Get(Guid id)`, `void Record(Guid id, Outcome o, long nowMs)`, `IEnumerable<Guid> Pending()`, `void Settle(Guid id, long nowMs)`. Yozuv 24 soat saqlanadi (`OUTCOME_TTL_MS`).
  - `OverlayLease(IClock clock, string statePath, Action<OverlayView> onChange)`: `ApplyHeartbeat(HeartbeatLesson? lesson)`, `ApplyCommand(string type, string sequence, Guid lessonId, string? message)`, `Tick()`, `Restore()`, `OverlayView View`, `long RemainingMs`. Ijara 120 s. Monoton va uptime soatlaridan qaysi biri oldin tugasa, overlay shunda tushadi. Boot tolerans 2 s.
  - `Agent(AgentDeps deps, AgentOptions? options)`: `Start()`, `Task StopAsync()`, `Task RaiseHelpAsync()`, `Task WithdrawHelpAsync()`, `Guid? LessonId`. `AgentOptions` standart qiymatlari: heartbeat 10 s, poll `wait=25`, capability 30 s, overlay tick 1 s, backoff 1–30 s, rejected probe 60 s.
  - `AgentStatus` record: `HubState Hub`, `long? LastSeenAt`, `Guid? LessonId`, `OverlayView Overlay`, `long OverlayRemainingMs`, `Enforcement Enforcement`, `HelpState? Help`, `string Thumbnails`, `string Recording`. `HubState { Connecting, Online, Offline, TlsError, Rejected }`.
  - `Capabilities.Build(PlatformFacts facts) -> JsonObject`. Natija TS `capabilityReport` bilan kalit tartibigacha mos bo‘lishi kerak.
  - `Backoff(TimeSpan min, TimeSpan max, Random rng)`: `TimeSpan Next()` `[0, cap)` oralig‘idan tekis tasodifiy qiymat qaytaradi (full jitter). `cap` `min` dan boshlanadi, har chaqiriqda ikki baravar oshadi va `max` dan oshmaydi. `void Reset()`. Barcha qayta urinish sikllari shu klassdan foydalanadi. Heartbeat `Backoff(250 ms, 1,5 s)` bilan ishlaydi (Task 10 da asoslangan). Poll heartbeat muvaffaqiyatli bo‘lgandan keyingina boshlanadi. Capability, yuklovchi va miniatura WS `Backoff(1 s, 30 s)` dan foydalanadi.
  - `ICommandSource`: `Task<IReadOnlyList<JsonElement>> NextAsync(CancellationToken ct)`. Yagona amalga oshirish `LongPollSource` (`GET /device/commands?wait=25`, `Poll` yo‘lagi). Bu chegara jadvaldagi D02←B01 va D05←C05 bog‘liqliklari WSS ga olib borsa, transportni almashtirish uchun qo‘yilgan (ochiq savol 4).
  - `DeviceJson`: System.Text.Json manba generatori. `HeartbeatResponse`, `DeviceCommand` (`type` erkin satr), `ReceiptRequest` va `CapabilityReport` uchun ishlatiladi.

- [ ] **Step 1: Write the failing tests**
  - `companion-vectors.ts` quyidagilarni JSON ga yozadi: o‘nta `PlatformFacts` kombinatsiyasi uchun `capabilityReport`, `parseSequence` holatlari, `safeName` holatlari (Task 11 uchun) va `i18n` kalitlari (Task 4 uchun). `CapabilityChecks` baytlarni solishtiradi. `companion-vectors.test.ts` skriptni qayta yurgizadi va fayl bilan baytma-bayt tekshiradi.
  - `CommandChecks` `commands.test.ts` holatlarini ko‘chiradi: bir buyruq bir marta bajariladi va keyin faqat kvitansiya qayta yuboriladi. Rad etilgan ack bajarilmaydi. Keyingi unlock oldingi lock’ni bekor qiladi. Noma’lum tur `unsupported` oladi. Muddati o‘tgan xabar ko‘rsatilmaydi va `failed/error` bilan tugaydi. `OutcomeStore` qayta ochilgandan keyin ham natija qayta bajarilmaydi.
  - `OverlayChecks` `overlay.test.ts` holatlarini ko‘chiradi: ijara tugaydi. Devor soati 1 soat oldinga ketsa ham ijara uzaymaydi. Boshqa `BootWallMs` bo‘lsa lock tiklanmaydi. Eski `sequence` e’tiborsiz qoladi.
  - `AgentChecks` soxta handler bilan ishlaydi. Ketma-ket ikki `401` holatni `Rejected` qiladi. TLS xatosi `TlsError` beradi. `Rejected` holatida poll 60 s kutadi. Overlay status chiqarilishidan oldin heartbeat bilan yangilanadi.
  - `BackoffChecks`: 10 000 ta birinchi qiymat `[0, 1 s)` ichida bo‘ladi va o‘rtachasi 0,5 s ±5%. `cap` 30 s dan oshmaydi. `Reset` dan keyin yana 1 s.
  - `device-agent.e2e.ts` (Nest hub): xost holati `online` bo‘ladi. O‘qituvchi xabar yuborganda xost `message` chiqaradi, stdin’dan `rendered` olgach hubdagi nishon `succeeded` bo‘ladi. Xost qayta ishga tushganda xabar qayta ko‘rsatilmaydi. Yordam so‘rovi hubda ochiladi, qaytarib olinganda yopiladi. Qurilma ro‘yxatdan chiqarilsa, holat `rejected` bo‘ladi. Go varianti `POST /device/heartbeat` (C Task 11) va `GET /device/commands` (C Task 8) `go-routes.txt` da paydo bo‘lgach yoki C Task 3 dagi Nest’ga uzatish tayyor bo‘lgach yoqiladi.
- [ ] **Step 2: Yiqilishini ko‘rish**
- [ ] **Step 3: Kodni yozish.** `cache.ts` jadvallari o‘rniga `%state%/outcomes.json` va `%state%/overlay.json` ishlatiladi.
- [ ] **Step 4: O‘tishini ko‘rish.** `nsdotnet run … DeviceCheck.csproj -- --portable`, `pnpm exec vitest run --project unit apps/api/test/migration/companion-vectors.test.ts`, `… --project migration apps/api/test/migration/device-agent.e2e.ts`.
- [ ] **Step 5: Commit** — `feat(device): port the Companion agent loop, commands and overlay lease`

**Fizik Windows:** yo‘q. Bu vazifadagi hamma qism portable.

### Task 3: SYSTEM xizmati, sessiyadagi UI va quvur (D01)

**Files:**
- Modify: `native/dotnet/NetSchool.Service/{Program.cs,NetSchool.Service.csproj,README.md}`. B03 o‘lchagichi argumentsiz rejimda qoladi.
- Create: `native/dotnet/NetSchool.Service/StudentService.cs` (`BackgroundService`: `Agent`, `Supervisor` va quvurni ulaydi)
- Create: `native/dotnet/NetSchool.Service/Windows/{SessionLauncher,EnvironmentFilter,ProcessSecurity,Supervisor,ConsoleSessions,StudentPipeServer,DataDir,LegacyStack}.cs`
- Create: `native/dotnet/NetSchool.Device/Ipc/{PipeFrame,PipeMessages}.cs`
- Create: `native/dotnet/NetSchool.Service/checks/{ServiceCheck.csproj,Program.cs,EnvFilterChecks.cs,SupervisorChecks.cs,PipeChecks.cs}`
- Modify: `native/dotnet/NetSchool.Student.Windows/NetSchool.Student.Windows.csproj` (`<StartupHookSupport>false</StartupHookSupport>`)
- Manba: `native/helper/internal/{session,supervise,fsacl,guard/pipe_windows.go,service/procacl_windows.go}` va `_test.go` fayllari

**Interfaces:**
- Consumes: Task 2 dagi `Agent`, `IStudentUi`
- Produces:
  - Xizmat SCM’da `NetSchoolStudent` nomi va `--student-service` argumenti bilan ishlaydi. Hisob `LocalSystem`. Boshqa hisob yoki SCM’dan tashqarida ishga tushirilsa, kod 1 bilan chiqadi. Xizmat DACL ADR 0014 dagi satr bilan bir xil. Qulaganda 1 s, 1 s, 5 s dan keyin qayta ishga tushiriladi.
  - `ILegacyStack.Present() -> bool`: `NetSchoolHelper` SCM qaydi yoki Electron Companion autostarti, yoxud jarayoni bo‘lsa `true` qaytaradi. Haqiqiy amalga oshirish `LegacyStack`, sinovlarda soxta port ishlatiladi. `true` bo‘lgan paytda `StudentService` `Agent` ni ishga tushirmaydi, hech qaysi kalit bilan imzo qo‘ymaydi, UI ni ham ochmaydi. Tekshiruv har 60 s da takrorlanadi. B04 MSI `NetSchoolStudent` ni Go helper va Electron yonida qayd etgani uchun bu darvoza D01 da kerak. Undan o‘tish Task 18 da.
  - `DataDir.EnsureProtected(string path)` faqat xizmatning o‘z holat katalogi `%ProgramData%\NetSchool\service` uchun. Katalog handle orqali ochiladi va reparse point bo‘lsa rad etiladi. DACL faqat SYSTEM va BA uchun, meros olinmaydi, egasi BA. Ishonchsiz katalog o‘chirilib, qayta yaratiladi (`fsacl` Private qoidasi). `%ProgramData%\NetSchool\companion` profiliga bu vazifada tegilmaydi, u faqat o‘qiladi. Uning ACL’i Task 18 da o‘chirmasdan toraytiriladi.
  - `EnvironmentFilter.ForStudentUi(IReadOnlyDictionary<string,string> userBlock, IReadOnlyDictionary<string,string> systemBlock, IReadOnlyDictionary<string,string> knownFolders) -> IReadOnlyDictionary<string,string>`. Go `env.go` ro‘yxatiga quyidagi prefikslar qo‘shiladi va harf kattaligidan qat’i nazar olib tashlanadi: `DOTNET_`, `COMPlus_`, `CORECLR_`, `CORE_LIBRARIES`. `Path`, `PATHEXT`, `ComSpec` va Known Folders majburan qo‘yiladi.
  - `ProcessSecurity.ProtectedSddl(string userSid) -> string`. Go `sddl.go` dagi satr ishlatiladi, faqat SID almashtiriladi.
  - `Supervisor(Func<IChildProcess> start, IClock clock)`: `Step()` va `State` (`running`, `starting`, `backoff`, `stopped`). Jarayon 5 s dan kam yashasa, kutish 1, 2, 4 … 30 s bo‘ladi, aks holda 1 s. Konsol sessiyasi almashsa, `Move(session)` chaqiriladi.
  - Quvur nomi `\\.\pipe\netschool-student-<sessionId>`. SDDL: `D:P(A;;GA;;;SY)(A;;GRGW;;;<userSid>)`. Server `FILE_FLAG_FIRST_PIPE_INSTANCE` bilan UI ishga tushishidan oldin yaratiladi. Har ulanishda `GetNamedPipeClientProcessId` supervisor ishga tushirgan PID bilan solishtiriladi, mos kelmasa ulanish uziladi. UI esa `GetNamedPipeServerProcessId` ni SCM’dagi `NetSchoolStudent` PID bilan solishtiradi.
  - `PipeFrame.WriteAsync(Stream s, PipeMessage header, ReadOnlyMemory<byte> bytes)` va `PipeFrame.ReadAsync(Stream s) -> (PipeMessage, byte[])`. Kadr formati: 4 baytli LE uzunlik, UTF-8 JSON sarlavha (64 KiB gacha), so‘ng `header.bytes` uzunligidagi xom baytlar (32 MiB gacha). Chegaradan oshsa yoki tur noma’lum bo‘lsa, ulanish uziladi. Deserializatsiya strict, ya’ni ortiqcha maydon ham rad etiladi.
  - `PipeMessages`. Xizmat → UI: `status{AgentStatus}`, `message{commandId,text,ttlMs}`, `notice{kind,name?}`. UI → xizmat: `hello{version}`, `rendered{commandId,ok}`, `help{action:"raise"|"withdraw"}`. Keyingi vazifalardagi turlar: Task 6 `captureThumbnail`/`thumbnail`/`thumbnailNone`; Task 7 `recording`/`segment`/`recordingFailed`; Task 9 `show`/`present`/`showFailed`; Task 11 `saveFile`/`fileSaved`/`fileFailed`/`submit`. Hech bir turda fayl yo‘li maydoni bo‘lmaydi.

- [ ] **Step 1: Write the failing tests**
  - `EnvFilterChecks`: Go `env_test.go` holatlari ko‘chiriladi. Qo‘shimcha holatlar: `DOTNET_STARTUP_HOOKS=C:\x.dll`, `dotnet_startup_hooks` (kichik harf), `CORECLR_ENABLE_PROFILING=1`, `CORECLR_PROFILER_PATH`, `COMPlus_EnableDiagnostics=1` olib tashlanadi. `ProgramData=C:\evil` Known Folder qiymati bilan almashtiriladi.
  - `SupervisorChecks`: Go `supervisor_test.go` vektorlari ko‘chiriladi.
  - `LegacyGateChecks`: soxta `ILegacyStack.Present()=true` bo‘lsa, soxta soatda 3 daqiqa davomida HubClient handler’iga bitta ham so‘rov kelmaydi va UI ishga tushirilmaydi. `false` ga o‘tgach, birinchi heartbeat ≤ 60 s da yuboriladi.
  - `PipeChecks` (portable): 64 KiB+1 baytli sarlavha rad etiladi. E’lon qilinganidan qisqa baytlar `EndOfStreamException` beradi. `submit` sarlavhasidagi `path` maydoni rad etiladi. Noma’lum `type` ulanishni yopadi.
  - `PipeChecks` (Wine, `--windows`): boshqa PID dan kelgan ulanish uziladi. Ikkinchi server nusxasi `ERROR_ACCESS_DENIED`/`ERROR_PIPE_BUSY` bilan rad etiladi. SDDL `ConvertStringSecurityDescriptorToSecurityDescriptorW` dan o‘tadi.
  - Student publish natijasidagi `NetSchool.Student.runtimeconfig.json` da `"System.StartupHookProvider.IsSupported": false` bo‘lishi kerak (`ServiceCheck --publish-dir`).
- [ ] **Step 2: Yiqilishini ko‘rish**
- [ ] **Step 3: Kodni yozish.** `WTSQueryUserToken`, `CreateEnvironmentBlock`, `CreateProcessAsUserW` (SD bilan) va `WTSRegisterSessionNotification` o‘rniga SCM `SessionChange` ishlatiladi. Hammasi `LibraryImport` orqali.
- [ ] **Step 4: O‘tishini ko‘rish.** `nsdotnet run -c Release --project native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj -- --portable`. Win-x64 publish’dan keyin `nswine …/ServiceCheck.exe --windows`.
- [ ] **Step 5: Commit** — `feat(service): run the student service as SYSTEM and launch the session window`

**Fizik Windows:** SCM orqali SYSTEM bilan start/stop qilinadi. UI kirgan foydalanuvchi sessiyasida ishlaydi. Standart o‘quvchi `taskkill /f` qilsa, «Access denied» chiqishi kerak. Administrator UI ni o‘ldirsa, u ≤ 3 s ichida qaytadi. Foydalanuvchi almashganda UI yangi sessiyaga o‘tadi. B03 dagi 15 daqiqalik CPU/RAM o‘lchovi SYSTEM xizmatida qayta bajariladi.

### Task 4: Talaba oynasi: holat, yordam, xabar va bildirishnoma (D02)

**Files:** Modify `native/dotnet/NetSchool.Student.Windows/{Program.cs,README.md}`. Create `{ServiceLink,StatusWindow,MessageWindow,NoticeWindow,Strings,RenderConfirm}.cs`. `checks/windows/WindowCheck` ga `--message` va `--status` rejimlari qo‘shiladi, fake quvur serveri sinov ichida ishlaydi. Manba: `main/{windows,message-presentation}.ts`, `renderer/{status,message}.ts`, `core/i18n.ts` va testlari.

- Jarayonda asosiy oyna yo‘q. B02 dagi tugmali forma olib tashlanadi. Bitta nusxani xizmat ta’minlaydi: u bitta UI ni tasodifiy quvur nomi bilan ishga tushiradi va faqat tekshirilgan PID ni qabul qiladi. Mutex ishlatilmaydi, chunki talaba uni oldindan egallab UI ni o‘chirib qo‘yishi mumkin (D Task 4 qarori, 2026-12-21). Holat oynasi `RegisterHotKey(Ctrl+Alt+Y)` bilan ochiladi. Hotkey band bo‘lsa, holat `notice` ga yoziladi.
- Holat oynasi beshta hub holatini va «ro‘yxatdan o‘tmagan/buzilgan» holatini ko‘rsatadi. Unda dars, overlay darajasi, yordamni so‘rash/qaytarib olish, miniatura va yozuv holati bor. «Topshiriq yuborish» tugmasi Task 11 da qo‘shiladi.
- Har xabar alohida, eng ustki oynada ochiladi. Matn faqat `Label.Text` orqali beriladi. Tasdiq tartibi: matnli oynaning birinchi `Paint` hodisasi tugaydi, keyin ikki marta `DwmFlush()` bajariladi, oyna ko‘rinib turgani va kichraytirilmagani tekshiriladi, so‘ng `rendered{ok:true}` yuboriladi. 10 s o‘tsa, oyna yopilsa yoki TTL tugasa, `ok:false` yuboriladi.
- `Strings.For(CultureInfo ui)` `CurrentUICulture` bo‘yicha `ru`/`en` ni, qolgan hamma holatda `uz` ni tanlaydi. Kalitlar `i18n.ts` bilan bir xil.
- UI hubga ulanmaydi. Hub bilan faqat xizmat ishlaydi, namoyish trafigi esa `NetSchool.Media.exe` orqali o‘tadi. Tekshiruv: `WindowCheck --references` `NetSchool.Student.dll` havolalarida `System.Net.Http` va `System.Net.WebSockets` yo‘qligini tasdiqlaydi.
- Sinovlar:
  - `DeviceCheck` `companion-vectors.json` dagi `i18n` kalitlarini `Strings` bilan solishtiradi. Uch tilda kalitlar to‘plami bir xil bo‘lishi kerak.
  - Wine `--message`: fake server `message` yuboradi. Kutiladigan natija: `rendered{ok:true}`, oyna markazida matn piksellari va xabar chizilish vaqtining p50/p95 qiymati (64 namuna). Bu D02 dagi «ekranda ko‘rinish vaqti» ning lokal o‘lchovi.
  - Oyna TTL dan oldin yopilsa `ok:false` keladi. Oyna kichraytirilsa ham `ok:false`.
  - Wine `--status`: `help` tugmasi `help{raise}` yuboradi. `status.hub=TlsError` matni chiqadi.
- **Fizik Windows:** o‘qituvchi tugmani bosgan paytdan hubda `succeeded` paydo bo‘lguncha va kamerada matn ko‘ringuncha 30 ta PC da vaqt o‘lchanadi. Ctrl+Alt+Y standart o‘quvchida ishlaydi. ru/uz tizim tilida to‘g‘ri matn chiqadi.
- [ ] Yiqiladigan sinov → yiqilishini ko‘rish → kod → o‘tishi → commit `feat(student): show status, help and teacher messages in the session window`

### Task 5: Overlay oynalari (D02)

**Files:** Create `native/dotnet/NetSchool.Student.Windows/OverlayWindows.cs`. `WindowCheck` ga `--overlay` rejimi qo‘shiladi. Manba: `renderer/overlay.ts`, `main/windows.ts` (overlay qismi). `reload-budget.ts` o‘rniga Task 3 dagi supervisor ishlaydi, chunki native oynada renderer yo‘q.

- Har displey (`Screen.AllScreens`) uchun bitta chegarasiz, `TopMost`, `WS_EX_TOOLWINDOW` oyna ochiladi. `FormClosing` faqat `status.overlay.locked=false` bo‘lganda yoki chiqishda ruxsat beradi. `DisplaySettingsChanged` hodisasida oynalar qayta joylanadi. Sabab matni faqat `Label.Text` bilan qo‘yiladi. Daraja `status.enforcement` dan olinib, «Yumshoq bloklash» yoki «Bloklangan» deb ko‘rsatiladi.
- UI `status.overlayRemainingMs` ni o‘zining monoton soatida sanaydi. Quvur uzilsa ham overlay ijaradan uzoq turmaydi. Eskirgan lock ekranda qolmasligi shart (spec §10).
- Sinovlar (Wine): overlay ekranni to‘liq qoplaydi, to‘rt burchakdagi piksel tekshiriladi. Sintetik `WM_CLOSE`/Alt+F4 dan keyin oyna yopilmaydi. Unlock `status` kelganidan keyin oyna ≤ 1 s da yopiladi. Quvur uzilgach `remaining=3 000` bo‘lsa, oyna 3 s dan keyin yopiladi.
- **Fizik Windows:** ikki monitor va proyektor ulanib-uzilganda overlay qoplamni yo‘qotmasligi kerak. Win+D va Win+Tab bilan qattiq bloklash D08 (Task 12) bilan birga tekshiriladi.
- [ ] TDD tsikli → commit `feat(student): cover every display while the lesson is locked`

### Task 6: Ekran miniaturasi (D02 · jadvalda alohida qator yo‘q)

**Files:** Create `NetSchool.Device/ThumbnailUploader.cs` (`thumbnails.ts` ko‘chiriladi), `NetSchool.Service/ThumbnailSource.cs`, `NetSchool.Student.Windows/ScreenCapture.cs`. Create `apps/api/test/migration/device-thumbnails.e2e.ts`.

- Xizmat heartbeat yo‘riqnomasiga ko‘ra har `intervalMs` (≥ `THUMBNAIL_CLIENT_MIN_INTERVAL_MS` = 500 ms) da quvur orqali `captureThumbnail{maxWidth}` so‘raydi. UI asosiy displeyni GDI orqali oladi, `maxWidth` ga kichraytiradi va JPEG ga aylantiradi. Sifat `main/capture.ts` dagi bilan bir xil. UI `thumbnail` va baytlarni yoki `thumbnailNone` ni qaytaradi.
- `ClientWebSocket` `/api/v1/device/thumbnails` ga imzolangan handshake va `PinnedCa` bilan ulanadi. 262 144 baytdan katta kadr tashlanadi. `4409` va `4000` kodidan keyin keyingi `Start(directive)` gacha qayta ulanilmaydi. Dars almashsa, avval `Stop`, keyin `Start`. Qayta ulanish `Backoff` bilan bo‘ladi. Kadr diskka va logga yozilmaydi.
- Sinovlar:
  - `thumbnails.test.ts` holatlari `DeviceCheck` ga ko‘chiriladi.
  - e2e: DeviceHost sintetik kadr beradi va admin oqimi uni oladi. Dars tugagach `4409` kelib, qayta ulanish bo‘lmaydi. Oqimdan keyin `audit_events` va `outbox` da kadr baytlari yo‘q.
- **Fizik Windows:** haqiqiy ekranda DPI 150% va UAC secure desktop holatlari tekshiriladi. Secure desktop paytida bo‘sh kadr yuborilmasligi kerak.
- [ ] TDD → commit `feat(device): stream lesson thumbnails through the service`

### Task 7: Ekran yozuvi (D02 · jadvalda alohida qator yo‘q)

**Files:** Create `NetSchool.Device/{Recorder,RecordingSpool,SpoolUploader,RecordingRetention}.cs`, `NetSchool.Service/Windows/RecordingDirs.cs`, `NetSchool.Student.Windows/{RecordingCapture,RecordingIndicator}.cs`. Modify `NetSchool.Device/Agent.cs`. Create `apps/api/test/migration/device-recording.e2e.ts`. Manba: `core/recording.ts`, `main/{recorder-capture,recording-dir,recording-spool,recording-upload,recording-retention}.ts`, `agent.ts` (yozuv qismi) va barcha `recording*.test.ts`, `recorder-indicator.test.ts`.

- Ruxsat qoidalari shu shoxdagi `agent.ts` dan olinadi. Yozuvchi bo‘lsa, heartbeat `?recording=visible-lesson` bilan yuboriladi. Faqat `recordingLease` va `lessonId` kelganda yozuv boshlanadi. To‘xtash vaqti `min(expiresAt−now, leaseMs−o‘tgan vaqt) − 500 ms` formulasi bilan hisoblanadi. Poll yoki capability xatosida (`disconnects++`) darhol to‘xtaydi.
- Ish tartibi: xizmat `recording{…}` yuboradi. UI yuqori burchakda «Yozilmoqda» belgisini chizadi va uning chizilganini tasdiqlaydi. Shundan keyingina kadr olish boshlanadi. Belgi yo‘qolsa, kadr olish darhol to‘xtaydi.
- Kodlash: `NetSchool.Media.Windows` dagi `H264Encoder` va Media Foundation SinkWriter bilan `segmentSeconds` uzunlikdagi MP4 bo‘laklari yoziladi. WebM/VP8 uchun Windows’da o‘rnatilgan enkoder yo‘q, shuning uchun bu egasi qarori kutilayotgan ochiq savol. Hub bo‘lak nomini `.webm` bilan beradi. Shu sabab nomni magic baytlarga qarab tanlash C06 ga taklif qilinadi. `seq` bo‘lak boshlangan epoch soniyasi.
- Spool SYSTEM egaligida turadi. D: doimiy lokal NTFS disk bo‘lsa, `D:\NetSchool\yozuvlar\service\{spool,archive,upload-tmp}`, aks holda `%ProgramData%\NetSchool\service\recordings\…` ishlatiladi. ACL `DataDir.EnsureProtected` bilan qo‘yiladi. Spool chegarasi 1 GiB, ortiqchasi eng eskisidan boshlab o‘chiriladi. Arxiv 7 kun va 2 GiB. Yuklovchi darsga bog‘liq emas. `409 capability_unavailable` olinsa bo‘lak saqlanadi. 408 va 429 dan boshqa 4xx javob doimiy xato hisoblanib, bo‘lak tashlanadi. Bitta bo‘lak 32 MiB gacha.
- **Eski Companion arxivlari.** Electron `userData` papkasidagi `recordings-*` va profildagi `recordings-dir.txt` ko‘rsatgan D: papkalari xizmatning retention siklida tekshiriladi. Ular ishga tushishda va keyin har soatda 7 kun / 2 GiB qoidasi bilan tozalanadi. Yuborilmagan eski WebM bo‘laklari yuklanadi. Electron olib tashlangach ham o‘quvchi yozuvlari 7 kundan ortiq saqlanmasligi kerak (A05).
- Capability: `classroom.recording` `available` yoki `degraded` holatida bo‘ladi, sabab `capture_failed:<kod>`. Xato bo‘lsa, 30 s dan keyin shu darsning o‘zida qayta uriniladi.
- Sinovlar:
  - TS testlari `DeviceCheck` ga ko‘chiriladi: ijara vaqtlari, uzilishda to‘xtash, spool chegarasi, retention, D: tanlash va startup retention profil buzilgan holatda ham ishlashi.
  - Wine `--recording`: hodisalar jurnalida belgining `Paint` hodisasi birinchi kadrdan oldin keladi. Belgi yopilsa, keyingi kadr so‘ralmaydi.
  - e2e: ruxsatli darsda DeviceHost sintetik bo‘laklari `lesson_recordings` jadvalida `ready` bo‘ladi. Ruxsatsiz darsda ijara yo‘q va bo‘lak yaratilmaydi. Hubda yozuv o‘chiq bo‘lsa `409` keladi va spool saqlanadi. Sakkiz kunlik sun’iy eski arxiv fayli o‘chadi.
- **Fizik Windows:** belgi kadr olishdan oldin ko‘rinadi. 60 s lik MP4 panelning «Yozuvlar» sahifasida ijro etiladi. Win+L dan keyin holat `degraded` bo‘lib, 30 s da qayta tiklanadi. Logoff spool’ni yo‘qotmaydi. NTFS D: diskida ACL tekshiriladi.
- [ ] TDD → commit `feat(device): record the screen only under a visible lesson grant`

### Task 8: O‘qituvchi WPF: buyruqlar, natijalar va jonli yangilanish (D03)

**Files:** Create `NetSchool.Client/{ClassroomCommands,ClassroomEvents}.cs`, `NetSchool.Teacher/{MainWindow.Commands.cs,CommandResults.cs}`, `NetSchool.Teacher/checks/CommandResultChecks.cs`. Modify `NetSchool.Teacher/{MainWindow.xaml,MainWindow.xaml.cs,App.xaml,README.md}`, `tests/migration/ClassroomContract.cs`, `apps/api/test/migration/probe.ts` (`overlay`, `result`, `events` so‘rov turlari). Create `apps/api/test/migration/teacher-commands.e2e.ts`.

- Bloklash va ochish uchun `POST /lessons/:id/commands` chaqiriladi: `overlay.lock{message?}` va `overlay.unlock`. Har bosishga alohida `Idempotency-Key` beriladi. Nishon darsdagi barcha qurilmalar yoki tanlangan qatorlar.
- Natijalar `GET /commands/:id` orqali olinadi. Har qurilma holati ro‘yxatdagi ustunda chiqadi: pending, acknowledged, succeeded, failed+sabab, expired, cancelled.
- Jonli yangilanish uchun `GET /events?after=<seq>&wait=25` long-poll ishlatiladi. Kelgan hodisalarga qarab ro‘yxat, yordam so‘rovlari va natijalar yangilanadi. Qayta ulanishda oxirgi `seq` dan davom etiladi. Kursor eskirgan bo‘lsa, holat to‘liq qayta yuklanadi. Uzilishdan keyingi urinishlar `Backoff` bilan bo‘ladi.
- «Panelni brauzerda ochish» tugmasi `UseShellExecute` bilan hub manzilini ochadi. Fayllar, miniaturalar, siyosat, masofaviy ekran, yozuvlar va o‘quvchi taqdimoti React panelda qoladi. WebView2 yoki `WebBrowser` ishlatilmaydi. `CommandResultChecks` paket va havolalar ro‘yxatida ular yo‘qligini tekshiradi.
- `apps/desktop` bilan moslik: bitta nusxa ishlaydi (`Local\NetSchool.Teacher` mutex), ikkinchi ishga tushirish mavjud oynani oldinga chiqaradi. Ulashish paytida sarlavha va vazifalar panelidagi belgi o‘zgaradi.
- Sinovlar:
  - e2e: probe lock yuborgach har qurilma nishoni ko‘rinadi. DeviceHost tasdiqlagach natija `succeeded` bo‘ladi. Boshqa o‘qituvchining darsi `403` qaytaradi. `events` kursordan keyingi hodisalarni beradi. Go varianti C Task 8 (`commands`) va C Task 9 (`events`) yo‘llari `go-routes.txt` da paydo bo‘lgach yoqiladi.
  - `CommandResultChecks`: har holat to‘g‘ri matnga aylanadi. Eskirgan kursor qayta yuklashga olib keladi.
- **Fizik Windows:** o‘qituvchi hisobi bilan lock/unlock qilinadi va talaba PC’larida natija kuzatiladi. «Panelni brauzerda ochish» standart brauzerni ochadi.
- [ ] TDD → commit `feat(teacher): lock rooms, show per-device results and follow lesson events`

### Task 9: O‘qituvchi va o‘quvchi ekranini namoyish qilish (D04)

**Files:** Create `NetSchool.Device/ShowController.cs` (`show.ts` va `netschool-watch` dagi status so‘rovi ko‘chiriladi), `NetSchool.Student.Windows/{ShowViewer,PresentSession,PresentIndicator}.cs`. Modify `StudentWatchSession.cs`: token Go brokeri o‘rniga quvurdan keladi. Modify `NetSchool.Student.Windows.csproj`: `NetSchool.Watch.exe` yig‘ish olib tashlanadi. WGC ekran olish kodi `NetSchool.Teacher/CaptureFrames.cs` dan `NetSchool.Media.Windows` ga ko‘chadi. Create `apps/api/test/migration/device-show.e2e.ts`. Modify ADR 0020 (2026-12-21 bo‘limiga D04 natijasi).

- Ko‘rish: heartbeat `show` ID bersa va overlay qulflanmagan bo‘lsa, xizmat `GET /device/show/status`, keyin `GET /device/show?showId=<id>` ni chaqiradi va UI ga `show{showId,url,token}` yuboradi. UI `NetSchool.Media.exe` ni shu token bilan ishga tushiradi. Ko‘ruvchi butun ekranda, eng ustda ochiladi va o‘quvchi uni yopa olmaydi.
- Ko‘ruvchi quyidagi hollarda yopiladi: lock, hub uzilishi, `show` ID almashishi yoki `null` bo‘lishi, 12 s davomida status tasdig‘i kelmasligi, 20 s davomida dekodlangan kadr kelmasligi, sessiya qulflanishi yoki uzilishi. Ulanolmagan show ID 60 s qayta ochilmaydi.
- «Eski oyna uni uzmaydi»: `showFailed{showId}` faqat joriy ID ga ta’sir qiladi, eski ID dan kelgani e’tiborsiz qoladi. O‘qituvchining renew va stop so‘rovlari B02 dagidek `showId` ga bog‘langan.
- Taqdimot: grant `role=publish` bo‘lsa, UI asosiy monitorni tanlash oynasisiz oladi (`GraphicsCaptureItem` HMONITOR orqali). Kadrlar H.264 ga kodlanadi va `NetSchool.Media.exe` orqali nashr qilinadi. O‘quvchidan rozilik so‘ralmaydi. Yuqori o‘ng burchakda «Ekraningiz sinfga ko‘rsatilmoqda» belgisi chiqadi. U bosishga xalaqit bermaydi (`WS_EX_TRANSPARENT`). Lock, aloqa uzilishi, dars tugashi yoki o‘qituvchi to‘xtatganda taqdimot to‘xtaydi.
- Sinovlar:
  - `show.test.ts` holatlari ko‘chiriladi.
  - e2e media yoqilgan hubda bajariladi (`native/media/test-interop.sh --nest` muhiti). A va B xonalarida ikki namoyish ochiladi. A dagi DeviceHost faqat A grantini oladi va B ning `showId` sini hech qachon olmaydi. O‘qituvchi X dan keyin Y ni boshlasa, X ni yangilash `409` beradi, qurilma esa Y da qoladi. `role=publish` sintetik nashrini o‘qituvchi obunachisi oladi. Lock kelganda nashr to‘xtaydi.
  - Wine’da mavjud `WatchPipeCheck` va `WindowCheck` token fake quvurdan kelgan holda o‘tadi. Ko‘ruvchini yopish urinishi e’tiborsiz qoladi.
- **Fizik Windows:** kamera bilan ekrandan ekrangacha p95 ≤ 150 ms ([tartib](../../poc/migration-display-latency.md)). O‘quvchi taqdimotida haqiqiy ekran olinadi. Ko‘p monitorli holat va eng sust PC da 1 → 30 namoyish tekshiriladi.
- [ ] TDD → commit `feat(student): open the teacher show and present the screen through the service`

### Task 10: Qayta ulanishda holatni tiklash (D05)

**Files:** Modify `NetSchool.Device/Agent.cs`. Create `NetSchool.Device/checks/ReconnectChecks.cs`. `tests/migration/DeviceHost/Program.cs` ga `--agents N` qo‘shiladi: bitta jarayonda N ta profil ishlaydi. Create `apps/api/load/device-reconnect.load.ts`.

- Heartbeat, poll, capability, miniatura WS, yuklovchi, namoyish holati va o‘qituvchi hodisalari sikllari `Backoff` dan foydalanadi. Muvaffaqiyatli javobdan keyin `Reset` qilinadi.
- **Nega heartbeat chegarasi 1,5 s.** Companion’dagi 30 s lik chegarada uzoq uzilishdan keyin keyingi urinish [0, 30 s) oralig‘iga tushardi. Bunda p95 ≈ 28 s bo‘lib, xona uchun 2 s mezoniga sig‘masdi. Xona kommutatori tiklanganda kompyuterning tarmoq kartasi hodisa bermaydi. Shu sababli heartbeat `Backoff(250 ms, 1,5 s)` bilan ishlaydi: urinishlar orasidagi tasodifiy oraliqning p95 qiymati ≈ 1,43 s. Hub o‘chiq turganda faqat heartbeat qayta uriniladi. Poll va boshqa sikllar heartbeat muvaffaqiyatli bo‘lishini kutadi. Bu holatda 3 000 PC hub kirishiga sekundiga taxminan 4 000 ulanish urinishini yuboradi. Bu yuk F05 da o‘lchanadi. Qo‘shimcha ravishda `NetworkChange.NetworkAvailabilityChanged` va `NetworkAddressChanged` hodisalari `Reset()` ni chaqiradi va kutayotgan sikllarni uyg‘otadi, shunda kabel qaytganda urinish [0, 250 ms) ichida bo‘ladi.
- Aloqa uzilgach birinchi muvaffaqiyatli javobdan keyingi tartib: heartbeat (dars, overlay, siyosat ishorasi), keyin `FlushReceiptsAsync`, keyin poll. Qayta ishga tushishda quyidagilar tiklanadi: `OverlayLease.Restore()` (faqat o‘sha boot’da), `OutcomeStore`, siyosatning bazaviy keshi (Task 15), spool (Task 7) va topshiriqlar navbati (Task 11).
- Eskirgan buyruq bajarilmaydi: hub vaqti bo‘yicha `expiresAt` o‘tgan xabar ko‘rsatilmaydi va `failed/error` oladi. `sequence` ≤ joriy bo‘lgan overlay buyrug‘i qo‘llanmaydi va `succeeded` oladi. 24 soat ichida, qayta ishga tushishdan keyin ham, takroriy `commandId` faqat kvitansiyani qayta yuboradi. Boshqa darsga tegishli buyruqni C03 bo‘yicha hub filtrlaydi. Mijozda tekshiruv qo‘shilmaydi, chunki yangi dars boshlanganda heartbeat kechikadi va lock noto‘g‘ri rad etilardi.
- Sinovlar:
  - `ReconnectChecks` (soxta soat va handler): hub 30 s yopiq tursa, 300 sun’iy agentning birinchi qayta urinishlari tarqalgan bo‘ladi. Har qanday 100 ms oraliqqa ≤ 10% urinish tushadi. Hub 120 s yopiq turib, keyin qaytsa, `Backoff` chegarasi to‘yingan bo‘ladi. Shunda ham qaytishdan holat moslashguncha vaqtning p95 qiymati ≤ 2 s. Tarmoq hodisasidan keyingi birinchi urinish < 250 ms. Tiklanishdan keyin so‘rovlar tartibi heartbeat → receipt → poll. Uzilish paytida muddati o‘tgan xabar ko‘rsatilmaydi. Uzilish paytida lock, keyin unlock berilsa, lock ekranga chiqmaydi. Kvitansiya yuborilayotganda qayta ishga tushirilsa, kvitansiya bir marta ketadi.
  - `D05_AGENTS=300 pnpm exec vitest run --project load apps/api/load/device-reconnect.load.ts`: ikki Go shlyuzli yoki Nest hub qayta ishga tushiriladi. Har agentda heartbeat va poll tiklanguncha vaqt o‘lchanadi. Natijada 30 qurilmali xona uchun p95 (mezon ≤ 2 s) va 300 qurilma uchun p95 yoziladi. 3 000 qurilma F03 da sinaladi.
- **Fizik Windows:** darsda 60 s tarmoq kabeli uziladi. Overlay faqat ijara davomida turadi. Ulanish qaytgach holat 2 s ichida tiklanadi.
- [ ] TDD → commit `feat(device): spread reconnects and restore classroom state without replaying stale commands`

### Task 11: Dars fayllari va topshiriqlar (D06)

**Files:** Create `NetSchool.Device/{LessonFiles,SubmissionQueue}.cs` (`files.ts` ko‘chiriladi), `NetSchool.Student.Windows/FileSaver.cs`. «Topshiriq yuborish» tugmasi `StatusWindow` ga qo‘shiladi va `OpenFileDialog` ishlatadi. Create `apps/api/test/migration/device-files.e2e.ts`.

- Qabul qilish (`file.deliver`): xizmat faylni `%ProgramData%\NetSchool\service\files\<commandId>.part` ga yuklaydi, hajm va SHA-256 ni tekshiradi, so‘ng `saveFile` va baytlarni UI ga yuboradi. UI faylni o‘quvchi huquqi bilan `Documents\NetSchool` ga `safeName` asosida saqlaydi. Mavjud faylga ustidan yozilmaydi, nomga « (n)» qo‘shiladi. Nomi, hajmi va SHA-256 si bir xil fayl allaqachon bo‘lsa, u saqlangan hisoblanadi. UI ishlamayotgan bo‘lsa, xato vaqtinchalik hisoblanadi va natija yozilmaydi, hub buyruqni bir daqiqadan keyin qayta beradi. Disk to‘lsa, bildirishnoma chiqadi va `failed/error` yuboriladi.
- Topshiriq: UI tanlangan faylni o‘zi o‘qiydi va bosish paytidagi `lessonId` bilan 1 MiB li `submit` bo‘laklarida xizmatga beradi. Xizmat uni `submissions/<id>/{meta.json,data}` ga yozadi, so‘ng declare yuboradi. Natija `created`, `pending` yoki `ready` bo‘ladi. Navbat qayta ulanishda va qayta ishga tushishda avtomatik davom etadi: asl `lessonId` bilan qayta declare qilinadi, `pending` bo‘lsa butun fayl PUT qilinadi. Bu v1 dagi butun fayl darajasidagi tiklanish. Bayt diapazoni bilan tiklash API o‘zgarishini talab qiladi. Hub `403` yoki `409` qaytarsa (dars tugagan yoki qurilma a’zo emas), navbatdagi yozuv tashlanadi va «Topshiriq yuborilmadi: dars tugagan» xabari chiqadi. `lessonId` hech qachon boshqa darsga almashtirilmaydi. Navbat jami 1 GiB gacha, undan oshsa yangi topshiriq rad etiladi.
- Sinovlar:
  - `files.test.ts` holatlari va `companion-vectors.json` dagi `safeName` holatlari tekshiriladi.
  - e2e 1: TLS proksi yuklashni 50% da uzadi. Natija yozilmaydi. Hub qayta yetkazgach faqat bitta fayl to‘g‘ri SHA-256 bilan saqlanadi.
  - e2e 2: xost PUT o‘rtasida o‘ldiriladi va qayta ishga tushiriladi. Hubda mos SHA-256 li bitta `ready` topshiriq bo‘ladi.
  - e2e 3: A darsi uchun navbatdagi topshiriq bor. Qurilma B xonasiga ko‘chiriladi va B darsi boshlanadi. B darsida 0 ta topshiriq bo‘ladi va xostda bildirishnoma chiqadi.
- **Fizik Windows:** OneDrive yoki Folder Redirection bilan `Documents` tekshiriladi. Antivirus faylni ushlab turgan holat ham sinaladi.
- [ ] TDD → commit `feat(device): deliver lesson files and resume assignments without crossing lessons`

### Task 12: Kuchli bloklash: lock holati, klaviatura guard’i va reyestr siyosati (D08)

**Files:** `NetSchool.Device/Helper/{LockState,KeyPolicy,HelperStatus,PolicyJournal}.cs`, `NetSchool.Service/Windows/{GuardHost,KeyboardHook,GuardPipe,RegistryPolicy}.cs` (`GuardPipe` ichida `IPeerIdentity { string? PeerSid(SafePipeHandle h) }` porti bor), `NetSchool.Service/Program.cs` (`--guard` rejimi), `scripts/migration/helper-vectors.sh`, `tests/migration/helper-vectors.json`, `NetSchool.Device/checks/fixtures/helper/*.json`. Manba: `native/helper/internal/{lock,keys,guard,policy,hub/client.go,service/service.go}` va `_test.go` fayllari, Companion `key-policy.ts`.

- Helper kaliti `%ProgramData%\NetSchool\helper\helper.key` da turadi. Imzo `RequestSigner(..., signer: "helper")` bilan qo‘yiladi. `lock-state` har 5 s da so‘raladi, holat `lock.json` da Go formatida saqlanadi.
- Guard SYSTEM tokeni bilan o‘quvchi sessiyasida `NetSchool.Service.exe --guard` sifatida ishga tushadi. Uning ichida alohida ipda low-level hook bor. Quvur nomi `\\.\pipe\netschool-helper-guard`, SDDL `D:P(A;;GA;;;SY)`, ikkala tomon ham bir-birining SYSTEM ekanini tekshiradi. Injected tugma faqat `LLKHF_LOWER_IL_INJECTED` biti bo‘lmasa o‘tadi.
- Reyestr siyosati `HKU\<SID>` ga yoziladi. Jurnal `policy-journal.json` da Go formatida turadi. Drift har 10 s da qaytariladi. Companion’dagi o‘rta IL hook va HKCU `LockPolicy` olib tashlanadi, chunki SYSTEM guard ularni to‘liq almashtiradi.
- Holat `PUT /device/helper/status` ga 30 s da yoki o‘zgarish bo‘lganda yuboriladi. Komponentlar: hook, policy, processGuard, cad, companion. `companion` qiymati Task 3 dagi supervisor holatidan olinadi. Overlay darajasi `hard`/`soft` va sababi shu holatdan hisoblanadi.
- Sinovlar:
  - `helper-vectors.sh` Go testlarini `-run TestVectors` bilan yurgizadi va tugma siyosati, lock ijarasi hamda komponent holati vektorlarini JSON ga yozadi. `DeviceCheck` ularni o‘qiydi.
  - Go yozgan `lock.json` va `policy-journal.json` namunalari o‘qiladi va aynan shu baytlar bilan qayta yoziladi.
  - Wine’da barcha jarayonlar bitta foydalanuvchi bilan ishlaydi va SYSTEM tokeni yaratib bo‘lmaydi. Shuning uchun peer’ni tekshirish qoidasi `IPeerIdentity` porti orqali portable sinovda tekshiriladi: soxta peer SID `S-1-5-18` bo‘lmasa ulanish uziladi. Haqiqiy `ImpersonateNamedPipeClient` va SID tekshiruvi «Fizik Windows» qatorida.
- **Fizik Windows:** standart o‘quvchida Win, Alt+Tab va Ctrl+Shift+Esc to‘siladi. MeshAgent orqali masofaviy kiritish o‘tadi. Medium IL’dagi `SendInput(Win)` to‘siladi. Siyosat qo‘yiladi va qaytariladi. Panelda daraja `hard` bo‘ladi.
- [ ] TDD → commit `feat(service): enforce the hard lock from the SYSTEM service`

### Task 13: Process guard va Ctrl+Alt+Del (D08)

**Files:** `NetSchool.Device/Helper/ProcDecision.cs`, `NetSchool.Service/Windows/{ProcScanner,KeyboardFilter}.cs`. Manba: `native/helper/internal/{procguard,cad}`.

- Process guard qoidalari ADR 0014 §4 dagidek: baseline, har 250 ms tekshiruv, ota zanjiri, `%ProgramFiles%\NetSchool` va Mesh Agent qoidalari, ruxsat ro‘yxati, `taskmgr` o‘ldirilishi, 60 s lik logon grace. Toolhelp orqali olingan eskirgan ota PID bo‘lsa, bitta tekshiruv o‘tkazib yuboriladi. Tegishli `NetSchool` exe’lari endi `NetSchool.Service.exe`, `NetSchool.Student.exe` va `NetSchool.Media.exe`.
- CAD: WEKF qat’iy matnli PowerShell skripti orqali boshqariladi. Bolalar jarayoni kill-on-close Job’da ishlaydi. Bloklashdan oldin `cad-journal.json` (Go formati) yoziladi. Har 30 s da qayta uriniladi. Pro/Home nashrida `edition` qaytadi.
- Sinovlar: `decide_test.go` va `cad_test.go` vektorlari `helper-vectors.json` orqali tekshiriladi. Go yozgan `cad-journal.json` o‘qiladi.
- **Fizik Windows:** baseline jarayonlari yashaydi, yangi begona exe o‘ldiriladi. Education nashrida Ctrl+Alt+Del to‘siladi. Pro nashrida `sas_block` `unsupported/edition` bo‘ladi.
- [ ] TDD → commit `feat(service): guard processes and Ctrl+Alt+Del during a lock`

### Task 14: OS cheklovlari va oboi (D08)

**Files:** `NetSchool.Device/Helper/{OsPolicy,AppLockerRules,WallpaperGuard}.cs`, `NetSchool.Device/WallpaperImages.cs`, `NetSchool.Service/Windows/{AppLockerBridge,StandardUserCheck,WallpaperPort}.cs`, `NetSchool.Service/Program.cs` (`applocker-restore`). Manba: `native/helper/internal/{applocker,osrules,hub/policy.go,service/policy.go}`, Companion `wallpaper-guard.ts`, `wallpaper-image.ts`, `main/win-wallpaper.ts`.

- Siyosat `GET /device/helper/policy` dan olinadi, natija `PUT …/receipt` bilan qaytariladi. ADR 0022 dagi natija ustuvorligi saqlanadi. AppLocker MDM bridge qat’iy matnli PowerShell skripti bilan SYSTEM huquqida ishlaydi. Kolleksiyalar: EXE, MSI, Script, StoreApps. Administratorlar ham bloklanadi. `os.allowedApps` uchun Everyone ga `FilePublisherRule` beriladi. 50 dan ortiq yoki yaroqsiz yozuvlar tashlanadi. `*` qabul qilinmaydi. Olib turish monoton ijara bilan ishlaydi. 5 daqiqalik `pendingDeadline` saqlanadi. Begona siyosat topilsa `existing_policy` qaytariladi.
- Oboi: `os.lockWallpaper` qulfi foydalanuvchi hive’iga, administratorga ham yoziladi. Qo‘riqchi joriy oboini har 2 s da tekshiradi va qaytaradi. Maktab rasmi imzo bilan yuklanadi va SHA-256 bilan tekshiriladi. Qo‘riqchi UI jarayonida ishlaydi, chunki oboi foydalanuvchi sessiyasiga tegishli.
- Sinovlar: AppLocker XML golden fayllari Go `rules_test.go` dagi kutilgan XML bilan baytma-bayt mos bo‘lishi kerak. `allowedApps` birlashtirish va kesish holatlari tekshiriladi. `wallpaper-guard.test.ts` va `wallpaper-image.test.ts` ko‘chiriladi. Go AppLocker jurnali o‘qiladi.
- **Fizik Windows:** Pro va Home nashrlarida `Downloads` dagi installer admin uchun ham bloklanadi. Ruxsat berilgan imzoli dastur ochiladi. Oboi o‘ng tugma bilan o‘zgartirilsa, ≤ 2 s da qaytadi. `applocker-restore` ishlaydi.
- [ ] TDD → commit `feat(service): apply OS restrictions and the wallpaper lock`

### Task 15: Veb siyosati va brauzer kengaytmasi (D08)

**Files:** `NetSchool.Device/{PolicySync,WebPolicy}.cs` (`policy-sync.ts` ko‘chiriladi), `NetSchool.Device/Helper/BrowserPlan.cs`, `NetSchool.Service/Windows/{WebPipeServer,BrowserRegistry,NativeHost}.cs`, `NetSchool.Service/Program.cs` (`chrome-extension://…` argumenti bilan native host rejimi). Manba: Companion `policy-sync.ts`, `main/web-pipe.ts`, Go `browser`, `nativehost`.

- Siyosat xizmatda turadi: `GET /device/policy` va `PUT /device/policy/receipt`. Bazaviy qatlam `policy-baseline.json` ga keshlanadi va oflayn ham qo‘llanadi. Dars qatlami faqat monoton ijara davomida amal qiladi va rebootdan keyin qayta qo‘llanmaydi. Kengaytma tasdig‘i 60 s yangi hisoblanadi. Kvitansiya 60 s da yangilanadi.
- Web quvuri `\\.\pipe\netschool-web-<sessiya>` endi xizmatda ochiladi. Protokol avvalgidek har xabar uchun bitta JSON qator. Brauzer `NetSchool.Service.exe` ni foydalanuvchi huquqi bilan native host sifatida ishga tushiradi. Bu rejim faqat shu quvurga uzatadi, boshqa ishni qilmaydi. Majburiy kengaytma va native messaging manifesti reyestrga Go `browser` qoidalari bo‘yicha yoziladi. Manifestdagi yo‘l endi .NET exe’ni ko‘rsatadi. `web.filter` capability qiymati `available` yoki `requires_setup`/`extension_missing`.
- Sinovlar: `policy-sync.test.ts` va `web-pipe.test.ts` ko‘chiriladi. Go `nativehost` uchun `host_test.go` va `verify_test.go` vektorlari ishlatiladi. e2e: DeviceHost siyosatni oladi, sintetik kengaytma hisoboti kelgach kvitansiya `applied` bo‘ladi.
- **Fizik Windows:** Chrome va Edge’da kengaytma majburan o‘rnatiladi. Taqiqlangan URL ochilmaydi. Panelda `web.filter: available`.
- [ ] TDD → commit `feat(service): sync web policy and serve the browser extension`

### Task 16: Dasturlar, hisoblar, uyqu va MeshAgent (D08)

**Files:** `NetSchool.Device/Helper/{SoftwareJournal,AccountActions}.cs`, `NetSchool.Service/Windows/{MsiInstaller,LocalAccounts,KeepAwake,MeshWatch,EventLog}.cs`. Manba: Go `software`, `accounts`, `keepawake`, `meshwatch`, `service/{software,account,meshrecovery,eventlog_windows,loglimit}.go`.

- Dasturlar `GET /device/helper/software-action` orqali olinadi. Paket `…/packages/:sha256` dan yuklanadi, keyin SHA-256 va `WinVerifyTrust` tekshiriladi. O‘rnatish va olib tashlash faqat `System32\msiexec.exe /i|/x <fayl> /qn /norestart` bilan bajariladi. Jurnal Go formatida yoziladi va natija `…/result` ga yuboriladi.
- Hisob amallari: `demote` va `restore`. Ichki Administrator va oxirgi lokal admin himoyalanadi. Inventar 60 s da yig‘iladi.
- `PowerRequestSystemRequired` doim ushlab turiladi. `meshAgentOnline` 4 daqiqa davomida `false` bo‘lsa, MeshAgent qayta ishga tushiriladi. Keyingi urinishlar oralig‘i 5 daqiqadan 1 soatgacha o‘sadi.
- Windows Event Log’ga yozuv Go’dagi chegaralar bilan cheklanadi.
- Sinovlar: Go `software_test.go`, `accounts_test.go`, `actions_test.go`, `meshrecovery_test.go`, `loglimit_test.go` vektorlari ishlatiladi. Go yozgan dasturlar jurnali o‘qiladi. Qo‘shimcha holat: `msiexec` dan boshqa yo‘l yoki argument talab qilinsa, rad etiladi.
- **Fizik Windows:** paneldan MSI o‘rnatiladi va olib tashlanadi. Hisob standartga o‘tkaziladi va qaytariladi. Bo‘sh PC uxlamaydi. Qotgan MeshAgent qayta ishga tushiriladi.
- [ ] TDD → commit `feat(service): run software, account and keep-alive duties`

### Task 17: Ro‘yxatdan o‘tish va bir qadamli o‘rnatish (D08)

**Files:** `NetSchool.Device/Enrollment.cs`, `NetSchool.Service/Program.cs` (`enroll`, `setup`, `uninstall`), `NetSchool.Setup/{Program.cs,StudentMachine.cs}` (`--token`, `--hub`, `--ca`, `--quiet`, `--force`, `--no-meshagent`). Manba: Companion `core/{enroll,setup,helper,machine-guid}.ts`, `cli/*` va testlari, Go `install`.

- Claim jarayonida qurilma va helper kalitlari .NET’da yaratiladi. Proof `NSCLAIM1` formatida bo‘ladi. `nsk_` token bilan MachineGuid yuboriladi. Token faqat muhit o‘zgaruvchisi yoki stdin orqali beriladi va hech qachon chiqarilmaydi.
- `setup` qadamlari ADR 0031 dagidek: administrator tekshiruvi, `--ca` uchun `certutil -addstore -f Root`, ro‘yxatdan o‘tish (mavjud bo‘lsa avval imzolangan heartbeat, `401` bo‘lsa kod 4), xizmat o‘rnatilishi, `GET /device/mesh-agent` va `-fullinstall`, avto-bog‘lash (12 × 10 s). Chiqish kodlari 0–6, ma’nosi o‘zgarmaydi.
- Sinovlar: `enroll.test.ts`, `setup.test.ts` va `machine-guid.test.ts` holatlari ko‘chiriladi. e2e: DeviceHost `enroll` buyrug‘i Nest hubida `nse_` va `nsk_` tokenlari bilan ishlaydi. Ishlatilgan token kod 4 beradi. Noto‘g‘ri CA kod 3 beradi.
- **Fizik Windows:** GPO yoki masofaviy PowerShell orqali `Setup.exe --token nsk_…` ishga tushiriladi. MeshAgent o‘rnatiladi va avtomatik bog‘lanadi. Chiqish kodlari tekshiriladi.
- [ ] TDD → commit `feat(service): enroll and set up a student PC without Electron`

### Task 18: Yangilash va Go helper’dan o‘tish (D08)

**Files:** `NetSchool.Device/Helper/UpdateBundle.cs`, `NetSchool.Service/Windows/{Cutover,SelfUpdate}.cs`, `packaging/windows/student/{publish-student.sh,README.md,check-wine.sh}`, `native/dotnet/NetSchool.Setup/PackageMsi.cs` (xizmat SYSTEM sifatida, Watch’siz), `native/dotnet/NetSchool.Service/README.md`. Manba: Go `update`, `service/run_windows.go` (`runUpdate`), Companion `update-bundle.test.ts`.

- `.nsu` formati o‘zgarmaydi: `NSUPDATE1`, imzolangan manifest (maqsad, versiya, `sequence`, arch, SHA-256), so‘ng zip. Ochiq reliz kaliti xizmat ichiga yig‘ib qo‘yiladi. Zip ichida imzolangan talaba MSI bo‘ladi. `sequence` kompyuterdagidan katta bo‘lmasa, paket rad etiladi. O‘rnatish `msiexec` orqali bajariladi. Yangi xizmat 3 daqiqada hubga yetmasa, saqlangan N−1 MSI qayta o‘rnatiladi va natija `rolled_back` deb yuboriladi. Dars paytida yangilanish o‘rnatilmaydi.
- O‘tish yo‘li: Go helper P2g orqali yangi MSI ni o‘rnatadi. MSI `NetSchoolStudent` ni SYSTEM sifatida qayd etadi va ishga tushiradi. .NET xizmati `NetSchoolHelper` qaydi bor ekan, lock, siyosat, guard yoki UI ishga tushirmaydi. U Windows Installer sessiyasi tugashini (`_MSIExecute` mutex) kutadi. So‘ng `NetSchoolHelper` ni o‘chiradi (disabled), to‘xtatadi va qaydini olib tashlaydi. Go va Electron fayllari, Electron autostart va eski brauzer manifesti olib tashlanadi.
- Keyin `%ProgramData%\NetSchool\helper` dagi `helper.key`, `device.json`, `hub-ca.pem` va barcha jurnallar xuddi shu joyda va formatda qabul qilinadi. Faol jurnal bo‘lsa, avval tiklanadi. Go jurnalidagi tugallanmagan P2g amalining natijasini .NET yuboradi.
- `companion` katalogi uchun `DataDir.TightenInPlace(string path)` ishlatiladi. Katalog `fsacl` Readable qoidasiga mos bo‘lsa (ega BA, Users faqat o‘qiydi), uning va fayllarining ACL’i o‘chirmasdan Private qoidasiga o‘tkaziladi. Shundan keyin oddiy foydalanuvchi profilni o‘qiy olmaydi. Mos kelmasa, ADR 0014 §7 dagi Go xatti-harakati saqlanadi: katalog ishonchsiz hisoblanadi va qayta ro‘yxatdan o‘tish talab qilinadi. Reparse point yoki bir nechta hard link’li fayl topilsa, hech narsa o‘zgartirilmaydi.
- MSI tarkibi: `NetSchool.Watch.exe` chiqariladi. `NetSchool.Media.exe` qoladi. Electron va WebView2 qo‘shilmaydi.
- Sinovlar:
  - `update-bundle.test.ts` vektorlari ishlatiladi: imzo, `sequence`, arch va SHA-256 rad etilishi.
  - `CutoverChecks` (soxta SCM porti): `NetSchoolHelper` `Running` bo‘lsa, hech bir komponent `Start` qilinmaydi. Disabled, to‘xtatilgan va o‘chirilgan holatdan keyin ishga tushiriladi. Go jurnal namunalari bilan qoldiq siyosat tiklanadi.
  - `TightenInPlace` (Wine): Readable ACL’li profilda `device.json`, `device.key` va `hub-ca.pem` baytlari o‘zgarmaydi, katalog va fayllar DACL’i Private bo‘ladi. Junction qilingan katalogga tegilmaydi.
  - `check-wine.sh`: N−1 (B04 0.1.5) dan N ga yangilanganda profil va `helper.key` baytlari saqlanadi. SCM’da faqat `NetSchoolStudent` qoladi. MSI tarkibida `NetSchool.Watch.exe`, `electron*.dll` va `msedgewebview2*` yo‘q.
- **Fizik Windows:** P2g o‘rnatuvchisi MSI ni `WinVerifyTrust` bilan tekshiradi. Shuning uchun paneldan o‘tish E02 imzosini yoki shu PC ishonch omboriga qo‘yilgan laboratoriya sertifikatini talab qiladi. Go helper + Electron o‘rnatilgan PC paneldan .NET ga o‘tkaziladi. Qurilma ID si saqlanadi. Jarayonlar ro‘yxatida Electron va Go helper yo‘q. Lock darhol ishlaydi. Ataylab buzilgan reliz 3 daqiqada `rolled_back` bo‘ladi.
- [ ] TDD → commit `feat(service): take over from the Go helper and self-update from signed MSI bundles`

### Task 19: Unix mijozlari: mavjud vazifalar ro‘yxati (D07)

**Files:** Modify `native/dotnet/NetSchool.Student.Unix/README.md` («Migratsiyadan keyingi vazifalar» bo‘limi). Kod o‘zgarmaydi, faqat B05 yig‘ilishi buzilgan bo‘lsa tuzatiladi.

- Ro‘yxatda har OS uchun quyidagilar yoziladi. Go helper orqali qoladigan vazifalar: lock-state, siyosat, dasturlar, yangilanish (ADR 0027–0029). B05 .NET oynasi: helper versiyasi, xizmat holati va hub hisoboti. Electron Companion bilan birga yo‘qoladigan vazifalar: xabar, overlay, yordam, fayllar, miniatura, namoyish, tray, `relaunch-watch`. Oxirgi guruh egasining tasdig‘iga yuboriladi (ochiq savol).
- Tekshiruv: `StudentUnixCheck` portable sinovlari, `packaging/linux/student/verify.sh` (Ubuntu 24.04 va Fedora 44, ARM64 va x64) hamda `packaging/macos/student/verify.py` qayta o‘tishi kerak.
- **Fizik:** laboratoriyada Unix PC yo‘q. Qabul faqat konteyner va mavjud Mac’da qilinadi. Matritsa o‘zgarmaydi.
- [ ] Tekshiruv → README → commit `docs(student-unix): list the Unix duties kept after the migration`

### Task 20: Yangi ilovalarni birga sinash (D09)

**Files:** Create `apps/api/test/migration/d09-classroom.e2e.ts` va `docs/poc/migration-d-windows.md` (fizik runbook). Modify `docs/superpowers/plans/2026-12-20-dotnet-go-migratsiya.md` (D bo‘limi) va `2026-12-21-dotnet-go-ish-jadvali.md` (D qatorlariga havolalar).

- [ ] **Step 1: Failing test.** `d09-classroom.e2e.ts` Nest hubda va, C08 bo‘lsa, Go hubda yuradi. Teacher probe ishlatiladi. A xonasida uchta, B xonasida bitta DeviceHost agenti bo‘ladi.
  - Darsga kirish: heartbeat’da dars paydo bo‘ladi.
  - Darsdan chiqish: dars tugagach overlay tushadi, miniatura va yozuv to‘xtaydi.
  - Ruxsatli yordam: so‘rovni faqat dars egasi yopadi, boshqa o‘qituvchi `403` oladi.
  - Xabar: A dagi qurilmalar `succeeded` beradi, B ga hech narsa yetmaydi.
  - Fayl: material A ga yetadi, topshiriq A darsiga tushadi.
  - Namoyish: grantni faqat A oladi.
  - Har holatda boshqa xonaga ketgan buyruqlar soni 0 va takroriy bajarilish 0.
- [ ] **Step 2:** Natija avval yiqiladi, kamchiliklar tuzatiladi va qayta yurgiziladi.
- [ ] **Step 3: To‘liq regressiya.** Barcha `--portable` sinovlar, `--windows` bilan Wine sinovlari, `pnpm test`, `pnpm typecheck && pnpm lint`, `pnpm exec vitest run --project migration`, `pg-go-tests.sh current`, B04/B05 paket tekshiruvlari.
- [ ] **Step 4: Fizik runbook.** 1–19 vazifalardagi barcha «Fizik Windows» qatorlari bitta jadvalga yig‘iladi. Har qatorda sinov sharti, kutilgan natija, o‘lchov (mezon raqami bilan) va bo‘sh «natija» ustuni bo‘ladi. Qo‘shma sessiyagacha hammasi «ochiq».
- [ ] **Step 5: Commit** — `test(migration): run the new clients together and record the D-stage results`

---

## Ochiq savollar (egasiga)

1. **Yozuv formati.** Windows’da o‘rnatilgan VP8 enkoder yo‘q. Taklif: H.264/MP4 ishlatiladi, hub esa bo‘lak nomini magic baytlarga qarab tanlaydi (C06). Variantlar: shu taklif yoki qo‘shimcha VP8 kutubxonasi.
2. **D08 hajmi.** Windows Go helper taxminan 15 ming qatordan iborat. Jadvaldagi ikki haftalik o‘tish o‘rniga yettita vazifa (12–18) rejalashtirildi. Ish shu hajmda tasdiqlanishi yoki Windows’da Go helper vaqtincha saqlanishi kerak.
3. **Xizmat hisobi.** B03 va B04 LocalService’da o‘lchangan. Helper vazifalari uchun SYSTEM kerak, shu sababli bo‘sh holat o‘lchovi SYSTEM’da qayta o‘tkaziladi.
4. **Buyruq transporti.** Jadvaldagi D02←B01 va D05←C05 bog‘liqliklari WSS ga ishora qiladi. Lekin Go WSS yo‘li hozir faqat `message.show` ni tashiydi, README esa bitta qurilmada ikki transportni birga ishlatishni taqiqlaydi. Shuning uchun barcha turlar long-poll orqali olinadi va `ICommandSource` chegarasi qoldiriladi. WSS ga o‘tish uchun C barcha turlarni WSS orqali yetkazishi kerak. F bosqichida bir xona uchun 50 ms mezoni bajarilmasa, bu majburiy bo‘ladi.
5. **Unix.** Electron olib tashlangach Unix’da Companion’ning sinf vazifalari yo‘qoladi (Task 19 ro‘yxati). **Qaror (egasi, 2026-12-22):** Electron Linux/macOS’dan ham olib tashlanadi; o‘rnatish va yangilash yo‘li, onlayn holat va dars buyruqlari yo‘qolishi qabul qilindi.
6. **O‘tish va imzo.** P2g o‘rnatuvchisi `WinVerifyTrust` talab qiladi. Paneldan Go helper → .NET o‘tishini fizik sinash E02 imzosidan yoki laboratoriya PC’siga qo‘yilgan sinov sertifikatidan oldin bo‘lmaydi.
7. **Wine muhiti (lab, Task 3 dan oldin).** Tekshiriladigan ikki narsa bor. (a) `nswine` bilan oddiy .NET 10 self-contained win-x64 exe ishga tushadimi. Variantlar: fayllarni prefiks ichidagi `C:` ga nusxalash, `check-wine.sh` dagidek avval `wine cmd /c ver`, B02 da ishlagan Wine ARM64 obrazi va `win-arm64` publish. (b) Wine `GetNamedPipeClientProcessId`, `GetNamedPipeServerProcessId` va `FILE_FLAG_FIRST_PIPE_INSTANCE` ni haqiqatan bajaradimi. Usul: shu API’larni chaqiradigan kichik `PipeProbe` konsol dasturi. Biror API stub bo‘lsa, Review Focus 1 qoidasi portable soxta-peer sinovida tekshiriladi, haqiqiy API esa «Fizik Windows» qatoriga o‘tadi. Task 12 dagi SYSTEM peer tekshiruvi Wine’da umuman sinalmaydi.

## Ochiq savollar bo‘yicha qarorlar (2026-12-21)

Egasi «barcha bo‘limlarni yakunlash, fizik sinovlarni oxirida birga o‘tkazish» qarorini bergan. Shu sababli savollar ish to‘xtamasligi uchun quyidagicha hal qilindi. Egasi istalgan qarorni o‘zgartirishi mumkin.

1. **Yozuv formati:** H.264/MP4. Hub bo‘lak turini magic baytlar bo‘yicha aniqlaydi (C06). Qo‘shimcha VP8 kutubxonasi qo‘shilmaydi.
2. **D08 hajmi:** 12–18-vazifalar qabul qilindi. Har bir .NET almashtiruvchisi fizik sinovdan o‘tguncha Windows’da Go helper ishlab turadi.
3. **Xizmat hisobi:** SYSTEM. Bo‘sh holatdagi CPU/RAM o‘lchovi oxirgi fizik sinovda SYSTEM’da qayta o‘tkaziladi.
4. **Buyruq transporti:** `ICommandSource`, standart long-poll. C bosqichining 8-vazifasi outbox’dan barcha turlarni WSS orqali yetkazishga tayyorlaydi. F bosqichida 50 ms mezoni bajarilmasa, WSS majburiy bo‘ladi.
5. **Unix:** laboratoriyalarda faqat Windows kompyuterlari bor (egasi, 2026-12-14). Unix sinf vazifalarining yo‘qolishi qabul qilinadi va yakuniy hisobotda egasiga alohida aytiladi.
6. **Imzo:** helper → .NET o‘tishi oxirgi birgalikdagi sinovda E02 imzosi yoki laboratoriya sinov sertifikati bilan tekshiriladi.
7. **Wine:** mahalliy funksional sinovlar `win-arm64` yig‘ilmasi bilan ARM64 Wine’da yoki framework-dependent x64 bilan o‘tkaziladi. x64 self-contained paket fayllar ro‘yxati va xeshlar bo‘yicha tekshiriladi, ishga tushishi esa fizik x64 sinovida tasdiqlanadi.

**Wine yangilanishi (D Task 3, 2026-12-21):** «System.Runtime.dll Module not found» xatosi Rosetta’dan emas, `mscoree` o‘chirilganidan kelib chiqqan. Prefiks `mscoree` o‘chirilgan holda yaratiladi, sinov esa `mscoree=b;winedbg.exe=d` bilan ishga tushiriladi. Shunda self-contained x64 .NET exe Wine x64’da ishlaydi. Sarlavhadagi `nswine` shunga moslab yangilandi. 7-savol bo‘yicha qaror shu sababli yumshatildi: x64 paketlar Wine’da ham sinaladi, fizik sinov baribir alohida qoladi.
