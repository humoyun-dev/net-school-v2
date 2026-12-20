# B02 · Windows uchun xotirada H.264 kodlash

`H264Encoder` chaqiruvchi bergan yuqoridan pastga joylashgan BGRA8 satrlarini BT.709 cheklangan diapazonli NV12 ga aylantiradi. Media Foundation’ning sinxron Microsoft H.264 MFT’i Baseline profilida kodlaydi. 1280×720 uchun 15 kadr/s va 3 Mbit/s, 1920×1080 uchun 30 kadr/s va 6 Mbit/s tanlangan. Bit tezligi sozlamasi o‘rtacha qiymat. Vaqt tamg‘alari qabul qilingan kadr tartib raqamidan 100 ns birliklarda hisoblanadi. [Microsoft H.264 encoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder)

## O‘qituvchi ilovasidan chaqirish

Bitta MTA ishchi oqimida yarating, chaqiring va yoping. Chaqiruvchi tanlangan oynadan ruxsat bilan olingan pikselni profil o‘lchamiga tayyorlaydi. `stride` baytlarda, musbat. Ijaraga olingan massivning ortiqcha dumi va satr oxiridagi to‘ldirgich o‘qilmaydi. Kadr olish, oynani tanlash, audio, fayl, tarmoq va Go kanalini boshqarish bu kutubxonaning vazifasiga kirmaydi.

```csharp
using NetSchool.Media.Windows;

using var encoder = new H264Encoder(1280, 720, 15);
encoder.Encode(bgra, stride, emit); // Har bir ruxsatli kadr uchun.
```

`Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)` sinxron. Har bir `emit` chaqiruvi egasi chaqiruvchiga o‘tadigan bitta Annex B access unit beradi. MFT kadrni ichkarida ushlasa, hozircha chiqish bo‘lmasligi mumkin. IDR oldidan SPS va PPS keladi; namunada ular yetishmasa, joriy H.264 chiqish turining `MF_MT_MPEG_SEQUENCE_HEADER` atributi ishlatiladi. AUD bo‘lsa birinchi NAL bo‘lib qoladi. [Go kanal formati](../../../native/media/protocol.go)

Chiqishni tabiiy tugatishda `Drain(Action<byte[]> emit)` bir marta qolgan kadrlarni beradi. Rozilik bekor bo‘lsa, `Drain`ni o‘tkazib, egasi `Dispose()` qiladi. Chaqiruvchi davom etayotgan `emit` ichida yuborishdan oldin namoyish hali ruxsatli ekanini tekshiradi. Callback tugamaguncha keyingi kadr olinmaydi. Callback yoki kodek xatosidan so‘ng obyekt yopiladi.

## Chegaralar

- Bir kirish satri ko‘pi bilan 16 KiB. MFT ko‘pi bilan 16 ta tasdiqlanmagan kirish kadrini ushlab turishi mumkin. Bu chegara to‘lsa sessiya xato bilan tugaydi.
- MFT uchun so‘raladigan bitta mahalliy bufer ko‘pi bilan 8 MiB, parametrlar sarlavhasi 64 KiB, tayyor AU sarlavhasi bilan birga 2 MiB. Chaqiruvchi o‘z navbatini ham cheklaydi.
- Format o‘zgarishida ayni o‘lcham, kadr tezligi va H.264 turi bilan qayta kelishishga bir urinish beriladi. Sinxron COM chaqiruvini tashqaridan bekor qilish kafolatlanmagan.
- **Apparat yo‘li ochiq.** Bu versiya bevosita `CMSH264EncoderMFT` dasturiy kodekini tanlaydi. GPU MFT’larini qidirish, asinxron `NeedInput`/`HaveOutput` hodisalari, qurilma menejeri hamda apparat ishga tushmasa dasturiy kodekka o‘tish amalga oshirilmagan. Windows media komponenti yo‘q bo‘lsa xato qaytadi.

## Tekshiruv

Quyidagi buyruqlar loyiha katalogidan bajariladi. Linux arm64 Docker’da .NET SDK 10.0.405 bilan mustaqil sinovlar, Windows x64 Release yig‘ilishi va self-contained publish tekshirildi.

```sh
docker run --rm -i -v "$PWD:/src" -w /src mcr.microsoft.com/dotnet/sdk:10.0 sh -es <<'CHECK'
dotnet --version
dotnet build checks/EncoderCheck.csproj -c Release -warnaserror
dotnet run --no-build -c Release --project checks -- --portable
dotnet publish checks/EncoderCheck.csproj -c Release -r win-x64 --self-contained true -warnaserror
CHECK
file checks/bin/Release/net10.0/win-x64/publish/EncoderCheck.exe
```

`--portable` BGRA ranglari, satr qadami, profil va AU chegaralari, Annex B prefikslari, AUD va IDR uchun SPS/PPS qo‘shilishini tekshiradi. Windows’da self-contained publish katalogidagi fayllarni birga saqlab, quyidagi buyruq bilan haqiqiy kodek sinovi bajariladi:

```powershell
.\checks\bin\Release\net10.0\win-x64\publish\EncoderCheck.exe
```

Sinov alohida MTA oqimida 720p/15 uchun 31 ta, 1080p/30 uchun 61 ta harakatli sun’iy kadr beradi. Birinchi IDR, SPS/PPS tartibi, oraliq kadr, jonli chiqish, drain’dan so‘ng jami kadr soni va yopilgan obyekt tekshiriladi. Kutish chegarasi 90 soniya. Windows’da bajarilish, dekoder bilan tasvir sifati, GPU va p95 kechikish o‘lchovi hali tasdiqlanmagan.
