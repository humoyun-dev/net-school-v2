# B02 · Windows uchun xotirada H.264 kodlash va ochish

`H264Encoder` chaqiruvchi bergan yuqoridan pastga joylashgan BGRA8 satrlarini BT.709 cheklangan diapazonli NV12 ga aylantiradi. Media Foundation’ning sinxron Microsoft H.264 MFT’i Baseline profilida kodlaydi. 1280×720 uchun 15 kadr/s va 3 Mbit/s, 1920×1080 uchun 30 kadr/s va 6 Mbit/s tanlangan. Bit tezligi sozlamasi o‘rtacha qiymat. Vaqt tamg‘alari qabul qilingan kadr tartib raqamidan 100 ns birliklarda hisoblanadi. [Microsoft H.264 encoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder)

## O‘qituvchi ilovasidan chaqirish

Bitta MTA ishchi oqimida yarating, chaqiring va yoping. Chaqiruvchi tanlangan oynadan ruxsat bilan olingan pikselni profil o‘lchamiga tayyorlaydi. `stride` baytlarda, musbat. Ijaraga olingan massivning ortiqcha dumi va satr oxiridagi to‘ldirgich o‘qilmaydi. Kadr olish, oynani tanlash, audio, fayl, tarmoq va Go kanalini boshqarish bu kutubxonaning vazifasiga kirmaydi.

```csharp
using NetSchool.Media.Windows;

using var encoder = new H264Encoder(1280, 720, 15);
encoder.Encode(bgra, stride, emit); // Har bir ruxsatli kadr uchun.
```

`Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)` sinxron. Har bir `emit` chaqiruvi egasi chaqiruvchiga o‘tadigan bitta Annex B access unit beradi. MFT kadrni ichkarida ushlasa, hozircha chiqish bo‘lmasligi mumkin. IDR oldidan SPS va PPS keladi; namunada ular yetishmasa, joriy H.264 chiqish turining `MF_MT_MPEG_SEQUENCE_HEADER` atributi ishlatiladi. AUD bo‘lsa birinchi NAL bo‘lib qoladi. [Go kanal formati](../../../native/media/protocol.go)

`bool TryRequestKeyFrame()` egasi bo‘lgan MTA oqimida keyingi `Encode` oldidan chaqiriladi. Mavjud MFT’ning `ICodecAPI::SetValue` metodiga `CODECAPI_AVEncVideoForceKeyFrame` uchun `VT_UI4` turidagi 1 beriladi. Kodek so‘rovni qabul qilsa `true` qaytadi. Sozlama keyingi `ProcessInput` kadriga tegishli va undan so‘ng o‘zi nolga qaytadi. Interfeys mavjud bo‘lmasa yoki xossa yozilmasa `false` qaytadi va kodlash davom etadi. Boshqa oqimda, `emit` ichida yoki `Drain` tugagach chaqirish xato. [Microsoft xossa tavsifi](https://learn.microsoft.com/en-us/windows/win32/medfound/codecapi-avencvideoforcekeyframe) · [SetValue qaytish kodlari](https://learn.microsoft.com/en-us/windows/win32/api/icodecapi/nf-icodecapi-icodecapi-setvalue)

Chiqishni tabiiy tugatishda `Drain(Action<byte[]> emit)` bir marta qolgan kadrlarni beradi. Rozilik bekor bo‘lsa, `Drain`ni o‘tkazib, egasi `Dispose()` qiladi. Chaqiruvchi davom etayotgan `emit` ichida yuborishdan oldin namoyish hali ruxsatli ekanini tekshiradi. Callback tugamaguncha keyingi kadr olinmaydi. Callback yoki kodek xatosidan so‘ng obyekt yopiladi.

## Chegaralar

- Bir kirish satri ko‘pi bilan 16 KiB. MFT ko‘pi bilan 16 ta tasdiqlanmagan kirish kadrini ushlab turishi mumkin. Bu chegara to‘lsa sessiya xato bilan tugaydi.
- MFT uchun so‘raladigan bitta mahalliy bufer ko‘pi bilan 8 MiB, parametrlar sarlavhasi 64 KiB, tayyor AU sarlavhasi bilan birga 2 MiB. Chaqiruvchi o‘z navbatini ham cheklaydi.
- Format o‘zgarishida ayni o‘lcham, kadr tezligi va H.264 turi bilan qayta kelishishga bir urinish beriladi. Sinxron COM chaqiruvini tashqaridan bekor qilish kafolatlanmagan.
- **Apparat yo‘li ochiq.** Bu versiya bevosita `CMSH264EncoderMFT` dasturiy kodekini tanlaydi. GPU MFT’larini qidirish, asinxron `NeedInput`/`HaveOutput` hodisalari, qurilma menejeri hamda apparat ishga tushmasa dasturiy kodekka o‘tish amalga oshirilmagan. Windows media komponenti yo‘q bo‘lsa xato qaytadi.

## Talaba ilovasida dekodlash

`H264Decoder` Microsoft dasturiy H.264 transformini MTA ishchi oqimida ochadi. Konstruktor, sinxron `Decode(ReadOnlySpan<byte> annexB, Action<int,int,byte[]> onFrame)`, ixtiyoriy yakuniy `Drain(onFrame)` va `Dispose()` shu oqimda ketma-ket chaqiriladi. Har bir kirish bitta Annex B AU (ko‘pi bilan 2 MiB). Chiqish funksiyasi kenglik, ko‘rinadigan balandlik va egasi chaqiruvchiga o‘tadigan zich BGRA8 massivini oladi. Satr qadami `width * 4`, alfa 255. Bitta chaqiruvda nol yoki bir nechta kadr kelishi mumkin.

```csharp
using var decoder = new NetSchool.Media.Windows.H264Decoder();
decoder.Decode(annexB, onFrame); // Har bir qabul qilingan to'liq AU uchun.
```

Birinchi kadr hamda har bir IDR o‘z SPS/PPS juftini olib keladi. Mahalliy kodlovchi uchun progressiv Baseline 4:2:0, I/P kesimlari, 720p/15 va 1080p/30 qabul qilinadi. SPS dagi kodlangan o‘lcham, crop, tayanch kadrlar, VUI va PPS bog‘lanishi MFT ga uzatishdan oldin tekshiriladi. VUI vaqt bazasini bermasa, kadr tezligi B02 o‘lcham profilidan olinadi. MFT chiqish turini o‘zgartirsa, NV12 qayta kelishiladi. Yangi IDR boshqa B02 profilini boshlasa, avvalgi kadrlar chiqarilib, transform yangidan ochiladi. [Microsoft H.264 dekoderi](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-decoder)

Satr qadami ko‘pi bilan 4096 bayt, mahalliy namuna buferi 8 MiB, bir vaqtda chiqishi kutiladigan AU soni 16 ta. 1080p uchun 1088 tagacha Y satri bo‘lishi mumkin. UV tekisligi joyi kelishilgan geometriya va bufer uzunligidan aniqlanadi. Tashqariga faqat ko‘rinadigan 1920×1080 piksel cheklangan diapazonli BT.709 bo‘yicha o‘girib beriladi. `onFrame` qaytmaguncha keyingi kadrga o‘tilmaydi; interfeys o‘zida ushlab qolgan massivlar sonini cheklashi kerak.

Namoyish tugaganda `Drain` kechikkan kadrlarni chiqaradi. Ruxsat bekor bo‘lsa, `Drain`siz `Dispose` ishlatiladi. Buzilgan AU, kodek yoki callback xatosidan keyin nusxa yopiladi; qayta ulanish yangi dekoder va SPS/PPS li IDR bilan boshlanadi. Jarayon ichidagi sinxron Windows kodek chaqiruvi uchun qat’iy vaqt chegarasi yo‘q.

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

`--portable` rejimida 91 ta tekshiruv o‘tdi. Ular kodlovchi chegaralarini, tayanch kadr so‘rovining GUID va `VT_UI4` qiymatini, `S_OK`, `S_FALSE` va rad javobini, sun’iy libx264 sarlavhalarini, noto‘g‘ri crop, DPB va vaqt bazasini, NV12 satr qadami hamda 1080/1088 tekisliklaridan BGRA ranglarini qamraydi. Windows’da self-contained publish katalogidagi fayllarni birga saqlab, quyidagi buyruq bilan haqiqiy kodek sinovi bajariladi:

```powershell
.\checks\bin\Release\net10.0\win-x64\publish\EncoderCheck.exe
```

Windows tekshiruvi bitta MTA oqimida 720p/15 uchun 31 ta, 1080p/30 uchun 61 ta sun’iy kadrni haqiqiy kodlovchidan dekoderga uzatadi. Chiqishda siljigan ustun, pastki ko‘k tasma, alfa, o‘lcham, massiv egaligi va drain’dan keyin kadrlar soni tekshiriladi. Keyin bitta dekoder ketma-ket ikki profildagi IDR ni ochishi sinaladi. Kutish chegarasi 90 soniya. Linux arm64 da Windows x64 Release publish bajarildi. Windows Media Foundation bilan ushbu sinovning bajarilishi va p95 kechikish hali tasdiqlanmagan.

Har bir profilda birinchi delta kadr chiqqach, sinov navbatdagi kirish kadri uchun tayanch kadr so‘raydi. Kodek qabul qilsa, aynan shu tartib raqamidagi AU ichida SPS, PPS va IDR, undan keyin yana delta kadr borligi tekshiriladi. Rad javobida sinov buni alohida chiqaradi va qolgan kadrlarni dekodlashni tekshiradi.
