# B02 · Windows uchun xotirada H.264 kodlash va ochish

`H264Encoder` chaqiruvchi bergan yuqoridan pastga joylashgan BGRA8 satrlarini BT.709 cheklangan diapazonli NV12 ga aylantiradi. Avval tizim tartiblagan apparat H.264 enkoderlari sinab ko‘riladi. Mos drayver topilmasa Microsoft’ning sinxron dasturiy enkoderi ishlatiladi. Ikkala yo‘l ham H.264 Baseline profilini so‘raydi. 1280×720 uchun 15 kadr/s va 3 Mbit/s, 1920×1080 uchun 30 kadr/s va 6 Mbit/s tanlangan. Bit tezligi sozlamasi o‘rtacha qiymat. Vaqt tamg‘alari qabul qilingan kadr tartib raqamidan 100 ns birliklarda hisoblanadi. [Microsoft H.264 encoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder)

## O‘qituvchi ilovasidan chaqirish

Bitta MTA ishchi oqimida yarating, chaqiring va yoping. Chaqiruvchi tanlangan oynadan ruxsat bilan olingan pikselni profil o‘lchamiga tayyorlaydi. `stride` baytlarda, musbat. Ijaraga olingan massivning ortiqcha dumi va satr oxiridagi to‘ldirgich o‘qilmaydi. Kadr olish, oynani tanlash, audio, fayl, tarmoq va Go kanalini boshqarish bu kutubxonaning vazifasiga kirmaydi.

```csharp
using NetSchool.Media.Windows;

using var encoder = new H264Encoder(1280, 720, 15, darsTokeni);
encoder.Encode(bgra, stride, emit); // Har bir ruxsatli kadr uchun.
```

`Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)` sinxron. Har bir `emit` chaqiruvi egasi chaqiruvchiga o‘tadigan bitta Annex B access unit beradi. MFT kadrni ichkarida ushlasa, hozircha chiqish bo‘lmasligi mumkin. IDR oldidan SPS va PPS keladi; namunada ular yetishmasa, joriy H.264 chiqish turining `MF_MT_MPEG_SEQUENCE_HEADER` atributi ishlatiladi. AUD bo‘lsa birinchi NAL bo‘lib qoladi. [Go kanal formati](../../../native/media/protocol.go)

`bool TryRequestKeyFrame()` egasi bo‘lgan MTA oqimida keyingi `Encode` oldidan chaqiriladi. Mavjud MFT’ning `ICodecAPI::SetValue` metodiga `CODECAPI_AVEncVideoForceKeyFrame` uchun `VT_UI4` turidagi 1 beriladi. Kodek so‘rovni qabul qilsa `true` qaytadi. Sozlama keyingi `ProcessInput` kadriga tegishli va undan so‘ng o‘zi nolga qaytadi. Interfeys mavjud bo‘lmasa yoki xossa yozilmasa `false` qaytadi va kodlash davom etadi. Boshqa oqimda, `emit` ichida yoki `Drain` tugagach chaqirish xato. [Microsoft xossa tavsifi](https://learn.microsoft.com/en-us/windows/win32/medfound/codecapi-avencvideoforcekeyframe) · [SetValue qaytish kodlari](https://learn.microsoft.com/en-us/windows/win32/api/icodecapi/nf-icodecapi-icodecapi-setvalue)

Chiqishni tabiiy tugatishda `Drain(Action<byte[]> emit)` bir marta qolgan kadrlarni beradi. Rozilik bekor bo‘lsa, `Drain`ni o‘tkazib, egasi `Dispose()` qiladi. Chaqiruvchi davom etayotgan `emit` ichida yuborishdan oldin namoyish hali ruxsatli ekanini tekshiradi. Callback tugamaguncha keyingi kadr olinmaydi. Callback xatosi sessiyani tugatadi. Kodek almashganda oldin berilgan AU qayta yuborilmaydi.

## Chegaralar

- Bir kirish satri ko‘pi bilan 16 KiB. Dasturiy MFT uchun 16 ta javobsiz kadr chegarasi bor. Apparat yo‘lida sakkizta kadr chiqishni kutishi mumkin. To‘qqizinchisida dasturiy kodekka o‘tiladi. Faqat hali berilmagan tasvirlar sessiya xotirasida saqlanadi va qayta ishlatiladigan massivlar qaytarilayotganda tozalanadi.
- MFT uchun so‘raladigan bitta mahalliy bufer ko‘pi bilan 8 MiB, parametrlar sarlavhasi 64 KiB, tayyor AU sarlavhasi bilan birga 2 MiB. Chaqiruvchi o‘z navbatini ham cheklaydi.
- Format o‘zgarishida ayni o‘lcham, kadr tezligi va H.264 turi bilan qayta kelishishga bir urinish beriladi. Sinxron COM chaqiruvini tashqaridan bekor qilish kafolatlanmagan.

## Apparat enkoderi va dasturiy zaxira

- `MFTEnumEx` NV12 → H.264 yo‘li uchun sakkiztagacha apparat nomzodini tizim belgilagan tartibda tekshiradi. Asinxron MFT so‘raganda unga kirish kadri beriladi, chiqish tayyor bo‘lganda AU olinadi. Kutish bekor qilish tokeniga bog‘langan. [Microsoft asinxron MFT shartnomasi](https://learn.microsoft.com/en-us/windows/win32/medfound/asynchronous-mfts)
- Direct3D 11 ni qo‘llaydigan enkoder uchun drayver ko‘rsatgan adapter ishlatiladi. Identifikator bo‘lmasa, yagona apparat adapteri tanlanadi. DXGI menejeri ulangan yo‘lda xom kadr cheklangan hajmdagi qayta ishlatiluvchi NV12 sirtlariga ko‘chiriladi. MFT menejerni qabul qilmasa, apparat transformiga oddiy NV12 xotira buferi berib ko‘riladi. [D3D11 sirtlari uchun MFT atributi](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-sa-d3d11-aware) · [Media Foundation sirt ajratuvchisi](https://learn.microsoft.com/en-us/windows/win32/api/mfidl/nf-mfidl-imfvideosampleallocatorex-initializesampleallocatorex)
- Ishlayotgan apparat yo‘li uzilsa, dasturiy kodek hali yuborilmagan kadrlarni vaqt tartibida oladi. Yangi oqim SPS/PPS va IDR bilan boshlanadi. O‘qituvchi oynasi profil yonida amaldagi enkoderni ko‘rsatadi. Rozilik qaytarilganda kodek almashtirish va kadr yuborish ham to‘xtaydi.

## Talaba ilovasida dekodlash

`H264Decoder` Microsoft dasturiy H.264 transformini MTA ishchi oqimida ochadi. Konstruktor, sinxron `Decode(ReadOnlySpan<byte> annexB, Action<int,int,byte[]> onFrame)`, ixtiyoriy yakuniy `Drain(onFrame)` va `Dispose()` shu oqimda ketma-ket chaqiriladi. Har bir kirish bitta Annex B AU (ko‘pi bilan 2 MiB). Chiqish funksiyasi kenglik, ko‘rinadigan balandlik va egasi chaqiruvchiga o‘tadigan zich BGRA8 massivini oladi. Satr qadami `width * 4`, alfa 255. Bitta chaqiruvda nol yoki bir nechta kadr kelishi mumkin.

```csharp
using var decoder = new NetSchool.Media.Windows.H264Decoder();
decoder.Decode(annexB, onFrame); // Har bir qabul qilingan to'liq AU uchun.
```

Birinchi kadr hamda har bir IDR o‘z SPS/PPS juftini olib keladi. Manba o‘qituvchi ilovasi ham, brauzer paneli ham bo‘lishi mumkin: progressiv 4:2:0, 8 bitli Baseline, Main va High, kodlangan sirti 1920×1088 dan oshmaydigan har qanday o‘lcham (masalan, 1680×1088 dan kesilgan 1670×1080) va istalgan kadr tezligi qabul qilinadi. SPS dagi kodlangan o‘lcham, o‘ng/pastki crop, tayanch kadrlar, VUI va PPS bog‘lanishi MFT ga uzatishdan oldin tekshiriladi. Bitta IDR da bitta SPS va bitta PPS bo‘ladi; chapdan yoki yuqoridan kesilgan kadr rad etiladi. Rang SPS dagi matritsa (BT.709 yoki BT.601) va diapazon bo‘yicha o‘giriladi, ko‘rsatilmagan bo‘lsa BT.709 deb olinadi. MFT chiqish turini o‘zgartirsa, NV12 qayta kelishiladi. Yangi IDR boshqa o‘lcham yoki profilni boshlasa, avvalgi kadrlar chiqarilib, transform yangidan ochiladi.

SPS kadrlar tartibi almashmasligini bildirsa (Baseline, `pic_order_cnt_type` 2 yoki `max_num_reorder_frames` 0), dekoderda `MF_LOW_LATENCY` yoqiladi: har AU o‘z kadrini darhol beradi. Brauzer o‘zgarmagan ekranda 1–2 soniyada bitta kadr yuboradi, shuning uchun dekoder ushlab qolgan har bir kadr shuncha kechikish bo‘lardi. [Microsoft H.264 dekoderi](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-decoder)

Satr qadami ko‘pi bilan 4096 bayt, mahalliy namuna buferi 8 MiB, bir vaqtda chiqishi kutiladigan AU soni 16 ta. 1080p uchun 1088 tagacha Y satri bo‘lishi mumkin. UV tekisligi joyi kelishilgan geometriya va bufer uzunligidan aniqlanadi. Kenglikda ham shunday: MFT ko‘rinadigan yoki kodlangan o‘lchamni e’lon qilishi mumkin. Tashqariga faqat ko‘rinadigan piksellar beriladi. `onFrame` qaytmaguncha keyingi kadrga o‘tilmaydi; interfeys o‘zida ushlab qolgan massivlar sonini cheklashi kerak.

Ochilmagan oqim `VideoStreamException` beradi. `Code`: `codec` (SPS qo‘llab-quvvatlanmaydi), `decoder_stream` (buzuq AU), `decoder_layout` (MFT chiqishi SPS ga mos emas), `decoder_held` (kadrlar qaytmadi), `decoder` (Media Foundation xatosi). `Details` faqat raqamlar, masalan `sps=1670x1080 coded=1680x1088 idc=66 out=3231564E type=1680x1088 stride=1680 area=1670x1080 size=3655680 buf=2741760 in=4 held=0`. `out` — chiqish turining FOURCC kodi (`3231564E` = NV12), `stride=0` — MFT satr qadamini bermagan, `size` va `buf` — so‘ralgan va kelgan bufer, `in` va `held` — berilgan AU va qaytmagan kadrlar, `hr` — HRESULT, `raw` — rad etilgan SPS baytlari. `H264Decoder.Details` shu raqamlarni istalgan paytda beradi.

Namoyish tugaganda `Drain` kechikkan kadrlarni chiqaradi. Ruxsat bekor bo‘lsa, `Drain`siz `Dispose` ishlatiladi. Buzilgan AU, kodek yoki callback xatosidan keyin nusxa yopiladi; qayta ulanish yangi dekoder va SPS/PPS li IDR bilan boshlanadi. Jarayon ichidagi sinxron Windows kodek chaqiruvi uchun qat’iy vaqt chegarasi yo‘q.

## Tekshiruv

Loyiha katalogidan .NET 10 SDK bilan bajaring. Oxirgi buyruq Windows x64 uchun mustaqil diagnostika faylini yaratadi.

```sh
dotnet build checks/EncoderCheck.csproj -c Release -warnaserror
dotnet run --no-build -c Release --project checks -- --portable
dotnet publish checks/EncoderCheck.csproj -c Release -r win-x64 --self-contained true \
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true \
  -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false -o checks/bin/publish-b02-hardware
```

186 ta portativ tekshiruv rang va H.264 formatini (Chromium va libx264 sarlavhalari bilan), apparat hodisalari tartibini, xatoda navbatdagi kodekka o‘tishni, yuborilgan kadr takrorlanmasligini va bekor qilingan uzatishning yopilishini qamraydi.

Windows’da fayl turgan katalogdan ikkala sinovni bajaring. Oyna tanlash yoki dars ochish talab qilinmaydi.

```powershell
.\EncoderCheck.exe
.\EncoderCheck.exe --hardware-only
```

Birinchi buyruq avtomatik tanlov va majburiy dasturiy rejimni alohida tekshiradi. Har bir rejimda 720p/15 uchun 31 ta va 1080p/30 uchun 61 ta raqamlangan sun’iy kadr kodlanadi va ochiladi. Sinov ishlagan enkoderni chiqaradi, birinchi IDR ni yangi dekoderda ochadi va kadr tartibini piksel bilan tekshiradi. Kodek tayanch kadr so‘rovini qabul qilsa, aynan so‘ralgan kadr ham alohida ochilishi shart. Ikkinchi buyruq ikkala profilning butun oqimini apparat enkoderida va so‘ralgan IDR bilan talab qiladi. Jarayonning vaqt chegarasi 90 soniya.

ARM64 Wine 10 sinovida GStreamer OpenH264 bilan to‘rtta dasturiy holat o‘tdi (`GST_PLUGIN_FEATURE_RANK=openh264enc:512,x264enc:0`). Kodek qo‘shimcha IDR so‘rovini rad etdi. Wine’ning standart x264 enkoderi 16 kadr chegarasida chiqish bermadi. Apparat MFT topilmagani uchun qat’iy apparat sinovi kod 1 bilan tugadi. Windows x64 va fizik drayver uchun natija alohida qayd etiladi. [Ekrandan ekrangacha sinov](../../../docs/poc/migration-display-latency.md)
