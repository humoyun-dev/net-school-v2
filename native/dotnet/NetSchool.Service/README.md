# NetSchool.Service · talaba xizmati (D01) va B03 o‘lchagichi

`NetSchool.Service.exe` ikki rejimda ishlaydi. `--student-service` — `NetSchoolStudent` SYSTEM xizmati. Argumentsiz va `--self-check` rejimi B03 o‘lchagichi sifatida o‘zgarmay qoldi. Loyiha `net10.0-windows10.0.19041.0`, `win-x64`, self-contained.

## `NetSchoolStudent` (`--student-service`)

Xizmat Session 0 da `LocalSystem` hisobi bilan ishlaydi va qurilmaning yagona imzolovchisi hisoblanadi. SCM’dan tashqarida yoki boshqa hisobda ishga tushirilsa, kod 1 bilan chiqadi. Ishga tushganda o‘z qaydiga ADR 0014 dagi DACL’ni qo‘yadi. U oddiy foydalanuvchiga xizmatni to‘xtatish yoki o‘chirishga ruxsat bermaydi. Qulaganda xizmat 1 s, 1 s va 5 s dan keyin qayta ishga tushadi, hisoblagich 86 400 s da nollanadi. Nol bo‘lmagan kod bilan chiqish ham qulash hisoblanadi. Task 18 da MSI ham shu qiymatlarni yozadi.

| Qism | Fayl | Vazifasi |
| --- | --- | --- |
| Xizmat sikli | `StudentService.cs` | Har 0,5 s da bitta qadam. Eski stek har 60 s da tekshiriladi. Agent ishlaydi, konsol sessiyasi kuzatiladi, UI supervisori ishlaydi |
| Eski stek | `Windows/LegacyStack.cs` | `NetSchoolHelper` SCM qaydi, HKLM `Run\NetSchool Companion` yoki `NetSchool Companion` jarayoni bo‘lsa, xizmat agentni ishga tushirmaydi. Hech qaysi kalit bilan imzo qo‘yilmaydi, UI ochilmaydi. So‘rov xatosi ham «bor» deb hisoblanadi. Stek qaytsa, agent va UI to‘xtatiladi. O‘tish Task 18 da |
| Sessiya | `Windows/ConsoleSessions.cs` | `WTSGetActiveConsoleSessionId` va `WTSQueryUserToken`. SCM `SessionChange` hodisasida token qayta so‘raladi |
| UI ni ochish | `Windows/SessionLauncher.cs` | `CreateProcessAsUserW` sessiya foydalanuvchisi tokeni bilan `winsta0\default` da ishlaydi. Jarayon `CREATE_SUSPENDED` bilan yaratiladi. Kill-on-close Job’ga qo‘shilgach, quvurga kutilgan PID beriladi, keyin jarayon davom ettiriladi |
| Muhit | `Windows/EnvironmentFilter.cs` | Go `env.go` ro‘yxatiga `DOTNET_`, `COMPlus_`, `CORECLR_`, `CORE_LIBRARIES` qo‘shilgan, ular harf kattaligidan qat’i nazar olib tashlanadi. Known Folders, `Path`, `PATHEXT` va `ComSpec` majburan qo‘yiladi |
| Jarayon SD | `Windows/ProcessSecurity.cs` | Go `sddl.go` satri ishlatiladi. O‘quvchi UI ni `taskkill /f` qila olmaydi, muzlata olmaydi va DACL’ni o‘zgartira olmaydi |
| Supervisor | `Windows/Supervisor.cs` | 5 s dan kam yashagan jarayon uchun kutish 1, 2, 4 … 30 s bo‘ladi, aks holda 1 s. Sessiya almashsa, `Move` chaqiriladi |
| Quvur | `Windows/StudentPipeServer.cs` | Nomi `\\.\pipe\netschool-student-<sessiya>`. DACL `D:P(A;;GA;;;SY)(A;;GRGW;;;<SID>)`, bitta nusxa, `FILE_FLAG_FIRST_PIPE_INSTANCE`. Har ulanishda mijoz PID i UI PID i bilan solishtiriladi. UI tomoni (`StudentPipeClient`) server PID ini SCM’dagi `NetSchoolStudent` PID i bilan solishtiradi |
| Holat katalogi | `Windows/DataDir.cs` | `%ProgramData%\NetSchool\service`: faqat SYSTEM va BA, meros olinmaydi, egasi BA. Ishonchsiz katalog chetga qayta nomlanadi, o‘rniga yangisi yaratiladi. `companion` profili faqat ishonchli bo‘lsa o‘qiladi va o‘zgartirilmaydi |

Quvur kadri `NetSchool.Device/Ipc` da belgilangan. Avval 4 baytli LE uzunlik, keyin 64 KiB gacha qat’iy JSON sarlavha, so‘ng 32 MiB gacha xom bayt keladi. UI faqat `hello`, `rendered` va `help` yuboradi. Hech bir turda fayl yo‘li maydoni yo‘q. UI exe `Service\..\NetSchool.Student.exe`. Uning publish natijasida `System.StartupHookProvider.IsSupported` qiymati `false`.

Bu vazifada B04 MSI hali `NetSchoolStudent` ni `LocalService` sifatida qayd etadi. Shuning uchun xizmat u yerda kod 1 bilan chiqadi. SYSTEM qaydi va Go helper’dan o‘tish Task 18 da qilinadi.

## Sinov

Buyruqlar repo ildizidan bajariladi, `nsdotnet` rejaning sarlavhasida berilgan. Rejadagi `nswine` `mscoree` ni o‘chirgani uchun .NET exe’larda ishlamaydi. Uning o‘rniga quyidagi o‘ram ishlatiladi:

```sh
nswine() { docker run --rm --init --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
  -e WINEPREFIX=/home/tester/.wine-ns -e WINEARCH=win64 -e WINEDEBUG=-all -e DOTNET_gcConcurrent=0 -e DOTNET_TieredCompilation=0 \
  -v "$PWD:/repo:ro" -w /repo netschool-student-b04-wine timeout 300s sh -c \
  'WINEDLLOVERRIDES="mscoree,mshtml=" xvfb-run -a /usr/lib/wine/wine64 wineboot -i >/dev/null 2>&1
   WINEDLLOVERRIDES="mshtml=;mscoree=b;winedbg.exe=d" xvfb-run -a /usr/lib/wine/wine64 "$@"' sh "$@"; }
nsdotnet run -c Release --no-restore --project native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj -- --portable
nsdotnet publish native/dotnet/NetSchool.Service/checks/ServiceCheck.csproj -c Release --no-restore -p:CheckRid=win-x64 -o native/dotnet/NetSchool.Service/checks/bin/wine
nswine native/dotnet/NetSchool.Service/checks/bin/wine/ServiceCheck.exe --windows
```

Prefiks `mscoree` o‘chirilgan holda yaratiladi (`wineboot -i`), shunda mono o‘rnatish so‘rovi chiqmaydi. Sinov esa o‘rnatilgan `mscoree=b` bilan ishga tushiriladi. Wine yuklovchisi IL-only assembly’larni (`System.Runtime.dll`) faqat shu `mscoree` orqali ochadi. U o‘chirilsa, «Module not found» xatosi chiqadi, bu Rosetta x64 va ARM64 Wine’da bir xil. `winedbg.exe=d` qo‘yilmasa, yiqilgan jarayon Wine debuggerida timeoutgacha osilib qoladi. ARM64 Wine uchun `-p:CheckRid=win-arm64` ishlatiladi, obraz esa debian trixie `wine64=10.0~repack-6` dan `--platform linux/arm64` bilan yig‘iladi.

`--portable` qamrovi: muhit filtri va Go vektorlari, supervisor vektorlari, kadr chegaralari va qat’iy sxema, SDDL satrlari, quvur sessiyasi, eski stek darvozasi. Darvoza sinovi soxta soat bilan 3 daqiqa hubga so‘rov ketmasligini tekshiradi. Stek yo‘qolgach, birinchi heartbeat ≤ 60 s da yuborilishi kerak. `--windows` (Wine) qamrovi: SDDL’lar `ConvertStringSecurityDescriptorToSecurityDescriptorW` dan o‘tishi, begona PID uzilishi, ikkinchi va oldindan egallangan server nusxasi rad etilishi, UI tomonidagi server PID tekshiruvi. Shuningdek, `SessionLauncher` bilan bola jarayon ishga tushiriladi: `setx` orqali qo‘yilgan `DOTNET_STARTUP_HOOKS` va `COMPlus_*` unga o‘tmaydi, `Kill` va Job yopilishi jarayonni to‘xtatadi. SCM so‘rovi va eski stek darvozasi toza prefiksda ochiq ekani ham tekshiriladi. Wine `FILE_FLAG_FIRST_PIPE_INSTANCE` ni qo‘llamaydi va katalog yaratishda berilgan egani hamda DACL’ni saqlamaydi. Shu ikki holatda sinov `SKIP` beradi, Windows’da esa ularni tekshiradi. `--publish-dir <katalog>` Student publish natijasidagi runtimeconfig’ni tekshiradi.

Fizik Windows’da quyidagilar tekshiriladi: SCM orqali SYSTEM bilan start/stop, UI kirgan foydalanuvchi sessiyasida ishlashi, standart o‘quvchi `taskkill /f` qilganda «Access denied» chiqishi, administrator o‘ldirgan UI ≤ 3 s da qaytishi, foydalanuvchi almashganda UI yangi sessiyaga o‘tishi, DACL va `DataDir` qoidalari. Wine ACL, WTS izolyatsiyasi va SCM’ni tasdiqlamaydi.

## B03 · bo‘sh holat o‘lchagichi

Argumentsiz rejim har soniyada bitta mahalliy namuna oladi: tartib raqami, tizim ishga tushganidan beri o‘tgan millisekundlar va boshqariladigan uyum hajmi. `GC.GetTotalMemory(false)` majburiy GC chaqirmaydi. Oxirgi to‘rtta namuna bir xil massivga yoziladi.

| Parametr | Qiymat |
| --- | --- |
| ServiceName | `NetSchoolB03Idle` |
| ObjectName | `NT AUTHORITY\LocalService` (SID `S-1-5-19`) |
| ServiceType | `SERVICE_WIN32_OWN_PROCESS` |
| StartType | `SERVICE_DEMAND_START` (qo‘lda) |
| BinaryPathName | `NetSchool.Service.exe` ning qo‘shtirnoqqa olingan mutlaq yo‘li, argumentsiz |

SCM ishga tushirgan xost LocalService SID ini tekshiradi, boshqa hisob bo‘lsa kod 1 bilan chiqadi. `--self-check` beshinchi namuna birinchisini almashtirgach xostni to‘xtatadi. Natija kodlari: 0 muvaffaqiyat, 1 tekshiruv xatosi, 2 noma’lum argument. Muddat 10 s.

```powershell
Get-CimInstance Win32_Service -Filter "Name='NetSchoolB03Idle' AND State='Running'" | Select-Object Name, StartName, ProcessId
```

11-betdagi B03 mezoni: tashqi o‘lchagich PID ni oynasiz va videosiz 15 daqiqa kuzatadi. Maqsad CPU p95 ≤ 1% va RAM ≤ 80 MB. Ochiq savol 3 bo‘yicha o‘lchov yakuniy fizik sessiyada `NetSchoolStudent` (SYSTEM) uchun qayta bajariladi. Loyiha Windows TFM’ga o‘tgani uchun B03 endi Linux’da ishga tushirilmaydi. `--self-check` win-x64 publish natijasida Wine’da yoki Windows’da bajariladi.

```sh
nsdotnet publish native/dotnet/NetSchool.Service/NetSchool.Service.csproj -c Release --no-restore -o native/dotnet/NetSchool.Service/bin/wine
nswine native/dotnet/NetSchool.Service/bin/wine/NetSchool.Service.exe --self-check
```
