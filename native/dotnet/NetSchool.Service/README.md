# B03 · Windows fon xizmatining bo‘sh holati

`NetSchool.Service.exe` har soniyada bitta mahalliy namuna oladi. Namuna tartib raqami, tizim ishga tushganidan beri o‘tgan millisekundlar va jarayonning boshqariladigan uyum hajmidan iborat. `GC.GetTotalMemory(false)` majburiy GC chaqirmaydi. Oxirgi to‘rtta namuna xotiradagi bir xil massivga yoziladi. Taymer kutish paytida bekor qilinadi. JIT va AOT bir xil ishni workstation GC bilan bajaradi.

Rejaning 4-betidagi xizmat va faol foydalanuvchi oynasi alohida jarayonlardir. B03 faqat xizmat xostini va yuqoridagi siklni o‘lchaydi. Haqiqiy agentga xos identifikator va disk keshi, hub ulanishi, dars holati, buyruq va kvitansiyalar, IPC, oyna va media xarajatlari bu natijaga kirmaydi. Mavjud Go yordamchisi SYSTEM huquqida himoya siyosatlarini ham bajaradi. [ADR 0014](../../../docs/adr/0014-windows-helper.md)

## Bir martalik Windows runner uchun SCM parametrlari

| Parametr | Qiymat |
| --- | --- |
| ServiceName | `NetSchoolB03Idle` |
| ObjectName | `NT AUTHORITY\LocalService` (SID `S-1-5-19`) |
| ServiceType | `SERVICE_WIN32_OWN_PROCESS` |
| StartType | `SERVICE_DEMAND_START` (qo‘lda) |
| BinaryPathName | Tanlangan publish katalogidagi `NetSchool.Service.exe` faylining qo‘shtirnoqqa olingan mutlaq yo‘li, argumentsiz |

Hisob va ishga tushirish turini tashqi runner SCM yozuvida belgilaydi. SCM ishga tushirgan xost LocalService SIDini tekshiradi. Boshqa hisob berilsa ishchi boshlanishidan avval kod 1 bilan chiqadi. Xost SCM uchun `AddWindowsService` ishlatadi. SCM STOP taymer kutishini bekor qiladi. Konsolda Ctrl+C yoki Unix muhitida SIGTERM shu to‘xtash yo‘lini ishga tushiradi.

B04 talaba paketida SCM nomi `NetSchoolStudent`, hisob `NT AUTHORITY\LocalService`. SCM buyruq satri qo‘shtirnoqqa olingan `Service\NetSchool.Service.exe` mutlaq yo‘lidan va bitta `--student-service` argumentidan iborat. Bu rejim SCM tashqarisida kod 1 bilan chiqadi. Xizmat ayni to‘rt namunali B03 siklini bajaradi. Talaba oynasi alohida jarayonda ochiladi.

Runner ishga tushirib bo‘lgan xizmatni tekshirish uchun faqat o‘qish so‘rovi:

```powershell
Get-CimInstance Win32_Service -Filter "Name='NetSchoolB03Idle' AND State='Running'" |
    Select-Object Name, StartName, ProcessId
```

11-betdagi B03 mezoni bo‘yicha tashqi o‘lchagich shu PIDni oynasiz va videosiz 15 daqiqa kuzatadi. Maqsad CPU p95 ≤ 1% va RAM ≤ 80 MB. JIT va AOT o‘lchovlarida bitta mashina, hisob, namuna oralig‘i, CPU normalizatsiyasi va RAM hisoblagichidan foydalaning. Har bir ishga tushirishdan so‘ng yangi PIDni oling. Xizmatning ichki uyum namunasi jarayon RAM o‘lchovini almashtirmaydi.

## Windows x64 uchun yig‘ish

Buyruqlar shu loyiha katalogidan bajariladi. JIT uchun butun publish katalogi kerak. Windows AOT uchun Windows x64 runner, .NET 10 SDK va MSVC x64 C++ build vositalari kerak. [Microsoft Native AOT](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/cross-compile)

```powershell
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishAot=false -o bin/b03-jit
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishAot=true -o bin/b03-aot
```

Har bir exe uchun `--self-check` ayni ishchini ishga tushiradi. Beshinchi namuna birinchi namunani almashtirgach, xost to‘xtatiladi. Tekshiruv ishchi tugaganini, oxirgi to‘rt namuna raqami, vaqt tartibi va uyum hajmini tekshiradi. Muddati 10 soniya. Chiqish kodlari muvaffaqiyatda 0, tekshiruv xatosida 1, noma’lum argumentda 2. PIDni o‘lchashda argumentsiz, uzoq ishlaydigan rejim ishlatiladi.

## Mahalliy tekshiruv

Linux arm64 konteynerida .NET SDK 10.0.405 bilan quyidagi buyruqlar ishlatildi. Ular oddiy xostning o‘zini tekshirishi va SIGTERM bilan to‘xtashini, win-x64 self-contained publish hamda AOT parametri bilan boshqariladigan kod yig‘ilishini qamraydi.

```sh
docker run --rm -i -v "$PWD:/src" -w /src mcr.microsoft.com/dotnet/sdk:10.0 sh -es <<'CHECK'
dotnet --version
dotnet build -c Release
timeout 15s dotnet bin/Release/net10.0/NetSchool.Service.dll --self-check
timeout 10s sh -ec 'dotnet bin/Release/net10.0/NetSchool.Service.dll & pid=$!; sleep 3; kill -TERM "$pid"; wait "$pid"'
dotnet publish -c Release -r win-x64 --self-contained true -p:PublishAot=false
test -s bin/Release/net10.0/win-x64/publish/coreclr.dll
test -s bin/Release/net10.0/win-x64/publish/NetSchool.Service.exe
dotnet build -c Release -r win-x64 -p:PublishAot=true
CHECK
file bin/Release/net10.0/win-x64/publish/NetSchool.Service.exe
```

JIT publish natijasi x86-64 Windows PE fayli, yonida .NET 10.0.16 runtime bor. Windows AOT exe faylini bog‘lash, SCM orqali LocalService bilan start/stop va haqiqiy CPU/RAM mezonlari disposable Windows runnerda tekshirilishi qolgan.
