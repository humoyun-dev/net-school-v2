# B02 — H.264 uchun Go transporti

Bitta jarayon bitta namoyish xonasiga ulanadi. O‘qituvchi tomonda allaqachon kodlangan H.264 kadrlarini LiveKit’dagi bitta `SCREEN_SHARE` video trekiga uzatadi. Tomoshabin tomonda shu xonadagi bitta H.264 ekran trekidan kadrlarni qayta yig‘adi. Ekran tanlash, rozilik, ulashish belgisi, namoyish ijarasi va dekoder ota jarayonga tegishli. [ADR 0020](../../docs/adr/0020-teacher-screen-share.md) · [Rasmiy LiveKit Go SDK](https://github.com/livekit/server-sdk-go/tree/v2.20.1)

## C# bilan kanal shartnomasi

C# jarayonni argumentsiz, `UseShellExecute = false`, yo‘naltirilgan stdin, stdout va stderr bilan ishga tushiradi. Ikkilik oqimlar uchun `StandardInput.BaseStream` va `StandardOutput.BaseStream` ishlatiladi. Har blok **4 baytli belgisiz big-endian uzunlik** va aynan shuncha baytdan iborat. Uzunlik prefiksni hisoblamaydi. Bitta `Read` butun blokni qaytarmasligi mumkin. C# tomonida `BinaryPrimitives.ReadUInt32BigEndian`, `WriteUInt32BigEndian` va `ReadExactlyAsync` ishlatish mumkin.

Birinchi stdin bloki 1–16 384 bayt UTF-8 JSON. Quyidagilar maydon shaklini ko‘rsatadi. Haqiqiy token faqat meros olingan kanalga yoziladi.

```json
{"origin":"https://hub.example.edu","url":"wss://hub.example.edu","room":"47eca519-b7f4-47fc-bb89-e9cc02b98e71","role":"publish","token":"<vaqtinchalik hub tokeni>","fps":15}
```

- `origin` C# mijozining ishonchli hub sozlamasidan, `room` esa ayni namoyishning kutilgan `showId` qiymatidan olinadi. Xona identifikatori kichik harflarda kanonik UUID. Kutilgan qiymatlarni tokenning o‘zidan olish tekshiruvni ma’nosiz qiladi. `url`, `token` va `role` — hub bergan `ShowAccess` maydonlari. Port ishlatilsa ikkala manzilda ham bir xil yoziladi. Yo‘l, so‘rov parametri va fragment berilmaydi.
- `publish` rolida C# JSON blokini yuborgach, stdout’dan bitta blokni o‘qiydi. Uzunligi **9**, tanasi aynan ASCII **`published`** (yangi qatorsiz). Sidecar buni `PublishTrack` muvaffaqiyatidan keyin, bind yoki birinchi kadrni kutishdan oldin yozadi. Bu trek ro‘yxatga olinganini bildiradi. Tomoshabin kadrni olgani alohida hodisa. C# shu tasdiqdan keyin kadr yuborishni boshlaydi. Oddiy nashrda stdout faqat shu tasdiqni beradi.
- `clockOffsetMs` (ixtiyoriy, butun son): hub vaqti minus shu kompyuter vaqti. Token muddati (`nbf`, `exp`, 10 daqiqalik chegara) shu tuzatilgan vaqt bo‘yicha tekshiriladi: hub 600 s token beradi, shuning uchun tuzatishsiz soati bir necha soniyagina orqada qolgan kompyuter ham har qanday tokenni rad etardi. O‘quvchi xizmati va o‘qituvchi ilovasi uni hubning `Date` sarlavhasidan oladi (1 s kesilish ustiga qo‘shilgan). Yubormaydigan mijoz uchun 0; chegaraning o‘zi o‘zgarmaydi.
- Nashriyotchi birinchi blokda `"keyframeFeedback":true` yuborsa, `published` dan keyin uzunligi **8** bo‘lgan ASCII `keyframe` bloklarini ham o‘qiydi. Ular nashr trekiga tegishli RTCP PLI yoki FIR so‘rovidan keladi. Go so‘rovlarni birlashtiradi va ko‘pi bilan har 250 ms da bitta blok yozadi. C# enkoderga so‘rovni keyingi ruxsatli xom kadr oldidan uzatadi. `watch` roli bu maydonni yubormaydi.
- `publish` uchun qolgan stdin bloklarining har biri **bitta to‘liq Annex B access unit**, 1–2 097 152 bayt. Bitta NAL yoki bitta RTP paketi har doim ham kadr bo‘lavermaydi. 3 yoki 4 baytli start-kodlar qabul qilinadi. Media Foundation AVCC chiqarsa, C# har bir NAL uzunlik prefiksini start-kodga almashtiradi. Birinchi AU hamda keyingi tiklanish nuqtalarida SPS, PPS va IDR bitta blokda bo‘lsin.
- `fps=15` uchun 1280×720, `fps=30` uchun 1920×1080 profil e’lon qilinadi. Enkoder sessiya davomida o‘lcham va tezlikni saqlaydi. B-kadrlarsiz, muntazam IDR bilan kodlang. Sintetik sinov har yarim soniyada IDR yuboradi. Sidecar rang formatini o‘zgartirmaydi va qayta kodlamaydi.
- `watch` uchun C# birinchi blokdan keyin stdin’ni ochiq saqlaydi. Stdout xuddi shu uzunlik prefiksida dekoder uchun Annex B AU beradi. Dekoder o‘lchamni SPS’dan oladi. RTP bo‘lagi yo‘qolsa yoki tartibi buzilsa, qabul qiluvchi SPS/PPS/IDR bilan keyingi butun kadrni kutadi. Trekdan kadr oxiri kelib, dekodlashni boshlash hali imkonsiz bo‘lsa, ayni trekka sekundiga ko‘pi bilan bitta PLI yuboradi. Dekoderga eski kadrlarni navbatlab qo‘ymaslik C# vazifasi. Barcha yozish/o‘qishlar mahalliy OS kanali bilan chegaralangan.
- Ikkala rolda faqat video uzatiladi. Ota jarayon stdin’ni yopib sessiyani tugatadi. Rozilik qaytarilganda yoki oyna yopilganda C# kadr olishni darhol to‘xtatib, jarayonni ham tugatishi kerak. Qabul qiluvchi 20 soniya davomida birorta to‘liq kadrni chiqara olmasa yopiladi.
- Xonadagi ekran treki H.264 bo‘lmasa (masalan, eski panel VP8 si), `watch` obuna bo‘lmaydi va kutmasdan **chiqish kodi 3** bilan tugaydi. Boshqa barcha xatolarda kod 1. stderr matni ikkalasida bir xil.
- Qisqa uzilishda jarayon yopilmaydi: SDK o‘zi qayta ulanadi (davom ettirish yoki to‘liq qayta ulanish), nashriyotchi trekni qayta nashr qiladi, tomoshabin eng yangi trekka o‘tadi. Qayta ulanish paytida nashr kadrlari tashlanadi. Jarayon faqat ulanish butunlay yo‘qolganda (SDK ~1 daqiqada taslim bo‘ladi, xona o‘chirildi, ayni identifikator boshqa joydan ulandi) 0 kodi bilan chiqadi; shundan keyin ota jarayon yangi ko‘rsatuv yoki yangi ruxsat oladi.

## Ulanish chegarasi

`address` (ixtiyoriy, IP): hub boshqa manzilda topilgan bo‘lsa TCP shu yerga ulanadi, sertifikat baribir `origin` nomi bilan tekshiriladi.

WSS uchun tizim CA ombori va aynan sozlangan hub nomi tekshiriladi. Jarayon HTTP diagnostikasi, boshqa signalizatsiya origin’i hamda mintaqaviy server qidiruvini ishlatmaydi. SDK va transport diagnostikalari bostirilgan. Xato uchun stderr’da faqat doimiy xabar chiqadi. Jarayon API kaliti olmaydi. Tokenning xona, rol, amal muddati va grantlari yuborishdan oldin tekshiriladi. Imzoni LiveKit tekshiradi. Ulanganidan so‘ng sidecar haqiqiy xona nomini ham solishtiradi, shundan keyingina trek bilan ishlaydi. WebRTC media manzillari ishonchli SFU bergan ICE sozlamalariga bog‘liq.

Go SDK `/rtc` upgrade so‘rovida Bearer tokenni `Authorization` sarlavhasida yuboradi. Nest proksisi uni LiveKit’ga uzatadi. O‘qituvchi kutilgan `showId`ni namoyishni boshlash javobidan, qurilma esa imzolangan heartbeat javobidagi `lesson.show` maydonidan oladi. Go jarayonlari bilan bu yo‘l `--nest` sinovida tekshiriladi. [Hub signalizatsiya proksisi](../../apps/api/src/modules/media/signal-proxy.ts)

## Yig‘ish

Go 1.26.12 bilan repo ildizidan Windows x64 binarini kross-kompilyatsiya qilish mumkin.

```sh
(cd native/media && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -mod=readonly -o /tmp/netschool-media.exe .)
```

Go 1.26.12, LiveKit Go SDK v2.20.1 hamda Pion WebRTC v4.2.26 bilan yig‘ish tekshirildi. Modul versiyalari `go.mod`da, nazorat yig‘indilari `go.sum`da saqlanadi.

## Sinovni takrorlash

Repo ildizidan Docker hamda Bash bilan ishga tushiring.

```sh
./native/media/test-interop.sh
```

`TestReconnectLiveKit` signalizatsiya yo‘lini uzib to‘liq qayta ulanishni, nashriyotchi almashishini va xona o‘chirilishini tekshiradi. Skript modullarni `go.sum` bilan tekshiradi, binarlarni yig‘adi, so‘ng test klientining internet tarmog‘ini uzadi. Alohida ichki Docker tarmog‘ida LiveKit 1.13.11 ishlaydi. Host portlari e’lon qilinmaydi. SFU aniq ichki IP va faqat loopback STUN manzilini e’lon qiladi. Skript vaqtinchalik CA, server sertifikati, LiveKit kaliti va xonalarni o‘zi yaratadi. Maxfiy fayllar konteynerning `/dev/shm` xotirasida turadi. Credential berish va xona yaratish faqat test dasturida bajariladi. Yakunda konteynerlar va tarmoq o‘chiriladi.

Haqiqiy Nest `/rtc` proksisini tekshirish uchun repo ildizida quyidagi buyruqlarni bajaring. `--nest` avval odatiy sintetik va rad etish sinovlarini o‘tkazadi. So‘ng o‘sha LiveKit, Go binarlari, FFmpeg va ichki tarmoqda Nest sinovini bajaradi. Go binarlari bir marta yig‘iladi. Nest va sinov yordamchilari uchun Node paketlari repodagi lockfile bo‘yicha vaqtinchalik Docker volume’iga o‘rnatiladi. Hostga Node yoki pnpm o‘rnatish talab qilinmaydi.

```sh
./native/media/test-interop.sh --nest
```

`--nest` repodagi joriy `startTestApp`ni vaqtinchalik PGlite bilan ishga tushiradi. O‘qituvchi HTTPS orqali kiradi, dars va namoyish boshlaydi. Bir sintetik qurilma eski heartbeat va tomosha yo‘lini tekshiradi. Ikkinchi qurilma uchun vaqtinchalik profildan Go brokeri imzolangan holat so‘rovini yuboradi va aynan shu namoyishga token oladi. Media jarayonlari tokenlarni stdin orqali olib, Nest’ning localhost sertifikatiga ishonib uning `/rtc` yo‘liga ulanadi. Video ichki LiveKit’dan o‘tadi. Dars holati qayta tasdiqlanadi va o‘qituvchi namoyishni yopgach broker keyingi tekshiruvda chiqadi. [Nest sinovi](../../apps/api/test/migration/media-interop.ts)

FFmpeg 7.1 har profil uchun to‘rt soniyalik harakatlanuvchi sintetik video tayyorlaydi. Sinov kadrlarni soat bo‘yicha yuboradi, kelgan kadrlarning VCL baytlari va tartibini tekshiradi, xotirada dekodlaydi. Hisobot yuborilgan va qabul qilingan AU sonini, birinchi kadr vaqtini, qabul tezligini hamda stdin’ga yozishni boshlashdan stdout’dan to‘liq AU o‘qilguncha p95 vaqtni beradi. Bu vaqtga Windows’da tasvir olish, apparat enkoderi, dekoder va oynaga chizish kirmaydi.

GraphicsCapturePicker, Media Foundation apparat va dasturiy enkoderlari, Windows dekoderi, rozilikni bekor qilish va eng sust PC’da ekran kechikishi hali sinalmagan. Eng sust fizik sinfda 1→30, kampusda 100→3000 yuk sinovlari va B06 qabul qarori ochiq.

### 2026-12-21 dagi sintetik natija

Linux/arm64 Docker, Go 1.26.12, alohida LiveKit 1.13.11. O‘lchov `./native/media/test-interop.sh --nest` bilan, ommaviy STUN va tashqi tarmoqsiz olindi. Bitta yig‘ishda 5 ta yuqori darajali Go testi o‘tdi. Guruhlarni takror sanamasdan, 11 ta holat bajarildi: 5 ta rad etish sinovi, 3 ta kanal/ruxsat/RTP testi va 3 ta video oqimi. Hech biri o‘tkazib yuborilmadi.

| Signalizatsiya | Profil | Olingan/yuborilgan AU | Birinchi AU | Qabul tezligi | Kanal → kanal p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| Sinov proksisi | 1280×720 | 46/60 | 1,074 s | 15,0 kadr/s | 34 ms |
| Sinov proksisi | 1920×1080 | 90/120 | 1,117 s | 30,0 kadr/s | 40 ms |
| Nest `/rtc` | 1280×720 | 46/60 | 1,081 s | 15,0 kadr/s | 33 ms |
| Nest `/rtc`, Go brokeri bilan | 1280×720 | 46/60 | 1,075 s | 15,0 kadr/s | 31 ms |

720p ikkala sinovida birinchi qabul qilingan kadr indeksi 14, 1080p sinovida esa 30. Shu nuqtadan oxirigacha har bir kadr tartib bilan yetib keldi. Publisher ikkala profilda ham birinchi AU’dan oldin yagona `published` blokini qaytardi. Yaroqsiz imzo, boshqa xona, ishonchsiz CA, noto‘g‘ri kadr, katta yoki kesilgan blok hamda yo‘qolgan RTP bo‘lagi sinaldi. Sinov proksisi Bearer qiymatini xato javobida aks ettirganda ham jarayon diagnostikasida faqat doimiy xabar qoldi. `go vet`, Windows x64 kross-yig‘ishi va `go mod verify` o‘tdi. `govulncheck` Linux/arm64 va Windows/amd64 uchun topilma qaytarmadi.


Nest qatorida proksining `8fe1df7` versiyasi sinaldi. Imzosiz qurilma so‘rovi va boshqa kalit bilan imzolangan Bearer uchun HTTP 401 qaytdi. O‘qituvchi namoyishni to‘xtatgach, qurilmaning navbatdagi tomosha so‘rovi 409 oldi. Bu sinov C# oynasini ishga tushirmaydi.

Joriy Nest bilan `TestNestMedia` bir xil darsda ikkala profilni ketma-ket uzatdi. Go brokeri bergan tomosha ruxsati ikkala oqimni ham ochdi. 720p/15 da 60 kadrning 53 tasi yetdi (7–59), 1080p/30 da 120 kadrning 105 tasi yetdi (15–119). Kanalga yozishdan o‘qishgacha p95 mos ravishda **34 ms** va **39 ms**. To‘rtta media jarayoni stdin yopilganda toza chiqdi. Hub namoyishni yopgach, qurilmaning keyingi imzolangan tomosha so‘roviga `409` qaytdi.

## Bitta nashriyotchi va 30 ta tomoshabin

```sh
./native/media/test-interop.sh --classroom
```

Bu rejim `classroom` build tegi bilan yig‘iladi. Skript faqat shu chaqiruvda Go testiga `B02_TEST_CLASSROOM=1` beradi. Oddiy sinov, `--nest` va PR tekshiruvlari sinf yukini ishga tushirmaydi. Linux/arm64 fixture vaqtinchalik CA bilan himoyalangan Go sinov proksisi orqali ichki LiveKit 1.13.11 ga ulanadi. Har bir tomoshabin alohida Go media jarayonida ishlaydi va ayni xonaga o‘zining bir daqiqalik, faqat tomosha qilishga ruxsat beruvchi tokenini stdin’dan oladi. SFU’dagi ishtirokchilar ro‘yxatidan 30 ta alohida identifikator, ularning ruxsatlari va o‘qituvchining yagona ekran treki tekshiriladi.

FFmpeg xotirada 1280×720 o‘lchamli, 3 Mbit/s li (o‘qituvchi enkoderi 720p/15 bilan bir xil) sintetik H.264 AU tayyorlaydi; klip ko‘pi bilan 450 AU va uzun yurishda takrorlanadi. Sinov barcha tomoshabin jarayonlarini ishga tushiradi va trek uchun `published` kelgach, ulanishlar tayyor bo‘lishini kutmasdan, 6 soniya davomida sekundiga 15 AU yuboradi. Har bir stdout mustaqil o‘qiladi. To‘liq AU o‘qilgan payt qayd qilinadi va VCL baytlarining xeshi yuborilgan AU indeksiga moslanadi. Hisobda boshlang‘ich kadrlar ham bor. Oxirgi yozuvdan keyin barcha tomoshabinlarga bir xil 1 soniya beriladi. Shu chegaradan kech kadrlar alohida sanaladi.

- **Birinchi AU** vaqti birinchi jarayonni ishga tushirish boshlanishidan tegishli tomoshabin stdout’idan birinchi to‘liq AU o‘qilguncha o‘tgan vaqtdir. 30 qiymatning p95’i va eng kech olgan jarayon alohida chiqariladi.
- **Kanal p95** har tomoshabin uchun mos AU nashriyotchining stdin’iga yozila boshlanganidan tomoshabinning stdout’idan to‘liq o‘qilguncha o‘lchanadi. p95 tartiblangan `N` ta qiymatning `ceil(0.95 × N)`-o‘rnidagi qiymatidir. Yo‘qolgan AU kechikish taqsimotiga kirmaydi va yo‘qotish ustunida sanaladi.
- Sinov 30 ta stdout’da aynan bir xil manba AU olinganini tekshiradi. Uzatish davomida, birinchi AU yozilishidan boshlab, har bir soniyalik oraliqda nechta jarayon kamida bitta noyob AU o‘qiganini ham chiqaradi. Kamida bitta oraliqda 30 ta jarayonning barchasi qatnashishi shart. Bunda yakuniy kutish soniyasi hisobga kirmaydi.

Sinf rejimida har bir konteynerga ko‘pi bilan 4 CPU, 3 GiB xotira va 768 ta PID ajratiladi. FFmpeg binari olinadigan konteyner ishga tushirilmaydi. Klient konteyneriga yig‘ish bilan birga 480 s, SFU’ga 120 s, Go sinovlariga jami 100 s beriladi. Media uzatishda host portlari e’lon qilinmaydi, Docker tarmog‘i ichki, STUN manzili loopback. Maktab qurilmasi, ekran va pilot kalitlari ishlatilmaydi. Natija Go kanalidan Go kanaligacha bo‘lgan transportni o‘lchaydi. Eng sust sinf kompyuteridagi Windows tasvir olish, dekodlash va monitor kechikishi fizik 1→30 sinovini talab qiladi.

`--rooms N` N ta xonani (har birida bitta nashriyotchi va 30 tomoshabin) ketma-ket ochadi va hammasi ulangach yana `--seconds S` (standart 6) davomida hammasiga uzatadi. Har xona alohida hisoblanadi: kadr olmagan tomoshabin, birinchi kadridan keyin yo‘qolgan AU, tartib xatosi yoki 15 kadr/s ni ushlay olmagan nashr sinovni yiqitadi; ulanishgacha o‘tgan AU yo‘qotish emas, lekin soni yoziladi. `--url wss://… --ca … --lab-hub` (kalit `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` dan, xona boshqaruvi `--admin-url`) yukni tashqi LiveKit’ga beradi: [F04 runbook’i](../../docs/poc/migration-f-load.md). Port oralig‘i bilan sozlangan LiveKit har ishtirokchiga bitta UDP port oladi.

Quyidagi 2026-12-21 natijalari o‘sha paytdagi klip (90 AU, kam bitrate) bilan olingan.

### 2026-12-21 dagi 1→30 o‘lchovi

Go 1.26.12 bilan sinov 7,52 s davom etdi. SFU 1 ta nashriyotchi va 30 ta tomoshabinning huquqlarini tasdiqladi. 30 ta urinishdan **30 ta jarayon** ayni namoyishdan kadr oldi. Nashriyotchiga AU yozilayotgan oltita ketma-ket soniyalik oraliqning har birida 30 ta stdout’ning barchasidan noyob AU o‘qildi. Oxirgi oraliq oxirgi AU yozilishi bilan tugaydi.

**2 280 / 2 700** mumkin bo‘lgan AU yetkazildi. Har bir tomoshabinda dastlabki 0–13 indekslar yetishmadi (jami 420 ta). 14–89 indekslarning barchasi hammaga tartib bilan keldi. Har bir qatorda teskari tartib, takror, noma’lum VCL va muddatdan kech o‘qilgan AU soni nol. Vaqtlar eng yaqin millisekundgacha yaxlitlangan.

| Tomoshabin | Olingan / yuborilgan AU | Yetishmagan AU | Olingan indekslar | Birinchi AU, ms | Kanal p95, ms |
| --- | ---: | ---: | --- | ---: | ---: |
| watch-01 | 76/90 | 14 | 14-89 | 1265 | 69 |
| watch-02 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-03 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-04 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-05 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-06 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-07 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-08 | 76/90 | 14 | 14-89 | 1267 | 69 |
| watch-09 | 76/90 | 14 | 14-89 | 1267 | 69 |
| watch-10 | 76/90 | 14 | 14-89 | 1265 | 68 |
| watch-11 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-12 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-13 | 76/90 | 14 | 14-89 | 1267 | 69 |
| watch-14 | 76/90 | 14 | 14-89 | 1266 | 70 |
| watch-15 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-16 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-17 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-18 | 76/90 | 14 | 14-89 | 1266 | 68 |
| watch-19 | 76/90 | 14 | 14-89 | 1265 | 68 |
| watch-20 | 76/90 | 14 | 14-89 | 1266 | 68 |
| watch-21 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-22 | 76/90 | 14 | 14-89 | 1267 | 69 |
| watch-23 | 76/90 | 14 | 14-89 | 1266 | 70 |
| watch-24 | 76/90 | 14 | 14-89 | 1265 | 69 |
| watch-25 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-26 | 76/90 | 14 | 14-89 | 1266 | 70 |
| watch-27 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-28 | 76/90 | 14 | 14-89 | 1266 | 69 |
| watch-29 | 76/90 | 14 | 14-89 | 1265 | 68 |
| watch-30 | 76/90 | 14 | 14-89 | 1266 | 69 |

Birinchi AU bo‘yicha p95 **1 267 ms**, eng kech olgan jarayon **watch-13** (1 267 ms). Tomoshabinlar orasida eng katta kanal p95 **70 ms** bo‘ldi. Stdin yopilgach, 31/31 jarayon 0 kodi bilan chiqdi. SFU’da 0 ishtirokchi qoldi va xona o‘chirilgach qidiruvda ham 0 ta xona qaytdi. Skript konteynerlari va ichki tarmog‘ini olib tashladi.

## Kech qo‘shilgan tomoshabinlar

`./native/media/test-interop.sh` avval bitta tomoshabinga oqimni ochadi. Jonli oqimga yana bitta tomoshabin qo‘shiladi. `--classroom` buyrug‘i bilan 29 tasi birgalikda qo‘shiladi. Har ikki sinov 1280×720 da 15 kadr/s va 1920×1080 da 30 kadr/s bilan bajariladi. Sinov kodlangan manbaning profilini, o‘lchamini va SPS ichida yozilgan kadr tezligini tekshiradi. LiveKit ham xonada kutilgan o‘lchamdagi bitta H.264 ekran trekini ko‘rsatishi kerak.

Odatiy tayanch kadrlar oralig‘i 12 soniya. Kech ulanish boshlanganidan keyin nashriyotchi trek uchun tayanch kadr so‘rovini olsa, sinovdagi FFmpeg yangi SPS/PPS/IDR yaratadi. Har bir yangi tomoshabinning 8 soniyasi bor. FFmpeg avval uning birinchi kadrini mustaqil ochadi. So‘ng boshqa dekoder shu kadr va keyingi beshta kadrning o‘lchami, tartibi va 16×9 katakdagi piksel qiymatlarini manba bilan solishtiradi. Bir nechta RTCP so‘rovi bitta bildirishnomaga birlashishi mumkin.

| Profil | Kech qo‘shilib tasvir olganlar | Ulanishdan birinchi kadrgacha, ms | So‘rovdan birinchi kadrgacha, ms | Ulanishdan mustaqil dekodgacha, ms |
| --- | ---: | ---: | ---: | ---: |
| 720p/15 | 1/1 | 309 | 107 | 353 |
| 1080p/30 | 1/1 | 282 | 75 | 334 |
| 720p/15 | 29/29 | 693 | 129 | 961 |
| 1080p/30 | 29/29 | 1 026 | 64 | 1 316 |

2026-12-21 dagi Linux/arm64 sinovida Go binarlari mahalliy keshdan oflayn yig‘ildi. Ikkala rejimda ham klient va SFU konteynerlarining har biriga 4 CPU va 3 GiB xotira ajratildi. 29 tomoshabinli qatorlarda p95 ko‘rsatilgan. CSV dagi vaqt belgilari birinchi manba kadridan boshlab butun millisekundlarda yozilgan. Ulanish vaqti tegishli Go jarayonini ishga tushirishdan boshlanadi. Birinchi kadr vaqti jarayonning chiqish kanalidan to‘liq AU o‘qilgan payt, mustaqil dekod vaqti esa FFmpeg birinchi kadrni tekshirib bo‘lgan payt. Har bir sinfda 31/31 jarayon stdin yopilganda toza chiqdi. Kadrlar 16×9 katakdan hosil qilingan. Haqiqiy ish stolining uzatish hajmi, Windows apparat enkoderining tayanch kadr so‘roviga javobi va ikki monitor orasidagi kechikish fizik sinovda o‘lchanadi. [60 ta ulanishning kadr raqamlari va vaqt belgilari](../../docs/poc/results/b02-kech-ulanish-2026-12-21.csv)

Talaba `0.1.2` bilan 2026-12-21 dagi sinf sinovida 29/29 tomoshabin odatiy 12 soniyalik tayanch kadr oralig‘i tugashidan oldin tasvir oldi. Tomoshabin ishga tushishidan birinchi to‘liq AU gacha p95 **1 838 ms**, birinchi mustaqil FFmpeg dekodigacha p95 **1 895 ms** bo‘ldi. Tegishli tayanch kadr so‘rovidan AU kelguncha p95 **87 ms** bo‘ldi. Bu hisobga Windows’da ekrandan olish va monitorga chizish kirmaydi.

Oldingi `85bc3c2` talaba transporti yangi nashriyotchi bilan ham alohida sinaldi. Bitta talaba yangi tayanch kadrni so‘rovdan 40 ms o‘tib oldi. Ishga tushishdan birinchi mustaqil dekodgacha 233 ms o‘tdi. 29 talabaning birga qo‘shilish natijasi yangilangan talaba transporti bilan olingan.

Talaba `0.1.3` RTP vaqt belgisi almashganda oldingi chala kadrni tashlaydi. Paketlar ketma-ket kelgan bo‘lsa, keyingi to‘liq SPS/PPS/IDR darhol qabul qilinadi. Haqiqiy paket yo‘qotilishi, chala FU-A yoki tayanch kadrsiz kelgan P kadr dekoderga berilmaydi. Bir xil 720p/15 sinf sinovi har bir qabul qiluvchi bilan uch martadan o‘tkazildi. Har safar bitta tomoshabin oqimni ko‘rayotganda 29 tasi kech qo‘shildi. Jadval uch sinovdagi p95 qiymatlarining eng kichigi va eng kattasini ko‘rsatadi.

| Kech qo‘shilgan 29 tomoshabin | Talaba 0.1.2 | Talaba 0.1.3 |
| --- | ---: | ---: |
| Ishga tushishdan birinchi to‘liq AU gacha | 1 886–2 168 ms | 770–827 ms |
| Ishga tushishdan birinchi mustaqil FFmpeg dekodigacha | 1 904–2 207 ms | 842–912 ms |
| Tayanch kadr so‘rovidan birinchi AU gacha | 70–83 ms | 48–85 ms |

Yangilangan qabul qiluvchi bilan dastlabki sinovda nashriyotchi ham shu manbadan yig‘ildi. Keyingi ikki sinovda faqat talaba yangilandi. O‘qituvchi `0.1.4` dagi `3a0cb1d` nashr yo‘lida birinchi AU gacha p95 825 va 827 ms, mustaqil dekodgacha 912 va 901 ms bo‘ldi.

### Katta 1080p tayanch kadri

Student `0.1.4` RTP bo‘laklarining sarlavhalarini ham 2 MiB kadr limitiga qo‘shardi. Birorta paket yo‘qolmasa ham limitga yaqin to‘liq tayanch kadr tashlab yuborilardi. `0.1.5` talaba kanaliga yoziladigan Annex B baytlarini hisoblaydi. Yig‘ilayotgan NAL uchun to‘rt baytli prefiks, tiklanadigan bir baytli sarlavha va bo‘laklardagi tasvir ma’lumoti hisobga kiradi. Oldingi NALlar egallagan joy ham shu 2 MiB ichida.

```sh
(cd native/media && go test -run '^TestAssemblerAnnexBSize$' -count=1)
```

Go sinovi Pion bilan paketlab, 2 097 152 baytli kadrni baytma-bayt tekshiradi. Sinov SPS/PPS oldin kelgan holatni ham qamrab oladi. 2 097 153 baytli kadr rad etilgach, oluvchi keyingi to‘liq IDR bilan tasvirni tiklaydi.

2026-12-21 dagi alohida sinovda FFmpeg 7.1 bitta 1920×1080 tayanch kadr va undan keyin ikkita P kadr kodladi. Profil Constrained Baseline, tezlik 30 kadr/s. Birinchi kadrdagi 2 096 628 baytning 2 096 014 bayti kodlangan tasvirga tegishli edi. Pion uni 1 770 ta RTP paketiga ajratdi. Ularning yuk qismi jami 2 100 148 bayt, qayta yig‘ilgan Annex B esa 2 096 624 bayt bo‘ldi.

| Bir xil uch kadrli oqim | Kadrlar tartib bilan yetib kelgan holat |
| --- | --- |
| Pion, barcha paketlar tartib bilan | Eski oluvchi 0/3, yangi oluvchi 3/3 |
| Mahalliy LiveKit 1.13.11, eski nashriyotchi | Eski oluvchi 0/3. Yangi oluvchi bilan ketma-ket uch yurish 0/3, 3/3 va 3/3 |
| LiveKit orqali kelgan oqim, paketdagi Windows dekoderi | Wine 10 x64 va OpenH264 uchala kadrni to‘liq 1920×1080 o‘lchamda ochdi |

Har bir LiveKit yurishida sinov boshidagi va oxiridagi kichik tayanch kadr yetib keldi. Yangi oluvchidagi muvaffaqiyatli yurishda 6 220 800 piksel manba videosining mustaqil dekodi bilan solishtirildi. Har rang kanali bo‘yicha eng katta farq 1/255 bo‘ldi, alfa har pikselda 255 chiqdi. Birinchi muvaffaqiyatsiz yurishda yo‘qotishning qaysi tarmoq bo‘g‘inida sodir bo‘lgani aniqlanmagan.

Kech qo‘shilish alohida tekshirildi. Avvaldan ulangan talaba katta kadrni ochdi. Kech qo‘shilgan talaba tayanch kadr so‘raganda eski nashriyotchi to‘rt javob yubordi. Talabaga har javobning 1 770 paketidan 1 289–1 591 tasi yetdi. Har safar oxirgi paket kelganiga qaramay, oluvchi chala kadrni dekoderga bermadi.

### Kech qo‘shilgan talabaga katta kadr yuborish

O‘qituvchining Go jarayoni H.264 trekidagi RTP paketlarini 24 Mbit/s gacha tezlikda yuboradi. Kanal bo‘sh turganda dastlabki 15 000 bayt darhol o‘tadi. Katta kadr uchun ayni yozuvchi kutadi. Alohida paket navbati yaratilmaydi. Dars namoyishi to‘xtatilsa yoki ulanish yopilsa, kutayotgan yozuv bekor qilinadi. Enkoderning 720p va 1080p uchun o‘rtacha bitreytlari 3 va 6 Mbit/s bo‘lib qoladi.

Mahalliy LiveKit sinovida bitta talaba namoyishni avvaldan ko‘rayotgan paytda ikkinchisi qo‘shildi. Sinov o‘qituvchisi birinchi tayanch kadr so‘rovini ushlab turdi va keyingi haqiqiy so‘rovga katta IDR bilan javob berdi. Yangi nashriyotchi bilan ikkita mustaqil o‘lchovda 1 770 paketning hammasi keldi. Birinchi paketdan oxirgisigacha 702 va 698 ms o‘tdi. Hisoblagichsiz ikki yurishda ham kech qo‘shilgan talaba tayanch kadrni va undan keyingi ikkita kadrni oldi. So‘rovdan uchinchi kadrgacha 1 429 va 1 466 ms o‘tdi. Bu tiklanish vaqti. Davom etayotgan namoyishning monitordagi p95 kechikishi [kamera sinovida](../../docs/poc/migration-display-latency.md) o‘lchanadi.

```sh
bash native/media/test-interop.sh --large-au
```

Bu buyruq videoni joyida yaratadi. 2 096 554 baytli tayanch kadrda 2 095 940 bayt kodlangan tasvir bor. Sinov uchala kadrning piksel xeshlarini manba dekodi bilan solishtiradi. Yangilangan dastur bilan uchala kadr 8 soniyalik qabul oynasida keldi. Eski yuboruvchi bilan ikki javobdan keyin ham uchta kadrdan birortasi kelmadi.
