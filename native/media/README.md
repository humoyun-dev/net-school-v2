# B02 — H.264 uchun Go transporti

Bitta jarayon bitta namoyish xonasiga ulanadi. O‘qituvchi tomonda allaqachon kodlangan H.264 kadrlarini LiveKit’dagi bitta `SCREEN_SHARE` video trekiga uzatadi. Tomoshabin tomonda shu xonadagi bitta H.264 ekran trekidan kadrlarni qayta yig‘adi. Ekran tanlash, rozilik, ulashish belgisi, namoyish ijarasi va dekoder ota jarayonga tegishli. [ADR 0020](../../docs/adr/0020-teacher-screen-share.md) · [Rasmiy LiveKit Go SDK](https://github.com/livekit/server-sdk-go/tree/v2.20.1)

## C# bilan kanal shartnomasi

C# jarayonni argumentsiz, `UseShellExecute = false`, yo‘naltirilgan stdin, stdout va stderr bilan ishga tushiradi. Ikkilik oqimlar uchun `StandardInput.BaseStream` va `StandardOutput.BaseStream` ishlatiladi. Har blok **4 baytli belgisiz big-endian uzunlik** va aynan shuncha baytdan iborat. Uzunlik prefiksni hisoblamaydi. Bitta `Read` butun blokni qaytarmasligi mumkin. C# tomonida `BinaryPrimitives.ReadUInt32BigEndian`, `WriteUInt32BigEndian` va `ReadExactlyAsync` ishlatish mumkin.

Birinchi stdin bloki 1–16 384 bayt UTF-8 JSON. Quyidagilar maydon shaklini ko‘rsatadi. Haqiqiy token faqat meros olingan kanalga yoziladi.

```json
{"origin":"https://hub.example.edu","url":"wss://hub.example.edu","room":"47eca519-b7f4-47fc-bb89-e9cc02b98e71","role":"publish","token":"<vaqtinchalik hub tokeni>","fps":15}
```

- `origin` C# mijozining ishonchli hub sozlamasidan, `room` esa ayni namoyishning kutilgan `showId` qiymatidan olinadi. Xona identifikatori kichik harflarda kanonik UUID. Kutilgan qiymatlarni tokenning o‘zidan olish tekshiruvni ma’nosiz qiladi. `url`, `token` va `role` — hub bergan `ShowAccess` maydonlari. Port ishlatilsa ikkala manzilda ham bir xil yoziladi. Yo‘l, so‘rov parametri va fragment berilmaydi.
- `publish` rolida C# JSON blokini yuborgach, stdout’dan bitta blokni o‘qiydi. Uzunligi **9**, tanasi aynan ASCII **`published`** (yangi qatorsiz). Sidecar buni `PublishTrack` muvaffaqiyatidan keyin, bind yoki birinchi kadrni kutishdan oldin yozadi. Bu trek ro‘yxatga olinganini bildiradi. Tomoshabin kadrni olgani alohida hodisa. Nashr davomida boshqa stdout bloki kelmaydi. C# shu tasdiqdan keyin kadr yuborishni boshlaydi.
- `publish` uchun qolgan stdin bloklarining har biri **bitta to‘liq Annex B access unit**, 1–2 097 152 bayt. Bitta NAL yoki bitta RTP paketi har doim ham kadr bo‘lavermaydi. 3 yoki 4 baytli start-kodlar qabul qilinadi. Media Foundation AVCC chiqarsa, C# har bir NAL uzunlik prefiksini start-kodga almashtiradi. Birinchi AU hamda keyingi tiklanish nuqtalarida SPS, PPS va IDR bitta blokda bo‘lsin.
- `fps=15` uchun 1280×720, `fps=30` uchun 1920×1080 profil e’lon qilinadi. Enkoder sessiya davomida o‘lcham va tezlikni saqlaydi. B-kadrlarsiz, muntazam IDR bilan kodlang. Sintetik sinov har yarim soniyada IDR yuboradi. Sidecar rang formatini o‘zgartirmaydi va qayta kodlamaydi.
- `watch` uchun C# birinchi blokdan keyin stdin’ni ochiq saqlaydi. Stdout xuddi shu uzunlik prefiksida dekoder uchun Annex B AU beradi. Dekoder o‘lchamni SPS’dan oladi. RTP bo‘lagi yo‘qolsa yoki tartibi buzilsa, qabul qiluvchi SPS/PPS/IDR bilan keyingi butun kadrni kutadi. Dekoderga eski kadrlarni navbatlab qo‘ymaslik C# vazifasi. Barcha yozish/o‘qishlar mahalliy OS kanali bilan chegaralangan.
- Ikkala rolda faqat video uzatiladi. Ota jarayon stdin’ni yopib sessiyani tugatadi. Rozilik qaytarilganda yoki oyna yopilganda C# kadr olishni darhol to‘xtatib, jarayonni ham tugatishi kerak. Qabul qiluvchi 20 soniya davomida birorta to‘liq kadrni chiqara olmasa yopiladi. Qayta ulanish yangi jarayon, ayni namoyish va hubdan olingan yangi ruxsat bilan boshlanadi.

## Ulanish chegarasi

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

Skript modullarni `go.sum` bilan tekshiradi, binarlarni yig‘adi, so‘ng test klientining internet tarmog‘ini uzadi. Alohida ichki Docker tarmog‘ida LiveKit 1.13.11 ishlaydi. Host portlari e’lon qilinmaydi. SFU aniq ichki IP va faqat loopback STUN manzilini e’lon qiladi. Skript vaqtinchalik CA, server sertifikati, LiveKit kaliti va xonalarni o‘zi yaratadi. Maxfiy fayllar konteynerning `/dev/shm` xotirasida turadi. Credential berish va xona yaratish faqat test dasturida bajariladi. Yakunda konteynerlar va tarmoq o‘chiriladi.

Haqiqiy Nest `/rtc` proksisini tekshirish uchun repo ildizida quyidagi buyruqlarni bajaring. `--nest` avval odatiy sintetik va rad etish sinovlarini o‘tkazadi. So‘ng o‘sha LiveKit, Go binarlari, FFmpeg va ichki tarmoqda Nest sinovini bajaradi. Go binarlari bir marta yig‘iladi. Nest va sinov yordamchilari uchun Node paketlari repodagi lockfile bo‘yicha vaqtinchalik Docker volume’iga o‘rnatiladi. Hostga Node yoki pnpm o‘rnatish talab qilinmaydi.

```sh
./native/media/test-interop.sh --nest
```

`--nest` repodagi joriy `startTestApp`ni vaqtinchalik PGlite bilan ishga tushiradi. O‘qituvchi HTTPS orqali kiradi, dars va namoyish boshlaydi. Bir sintetik qurilma eski heartbeat va tomosha yo‘lini tekshiradi. Ikkinchi qurilma uchun vaqtinchalik profildan Go brokeri imzolangan holat so‘rovini yuboradi va aynan shu namoyishga token oladi. Media jarayonlari tokenlarni stdin orqali olib, Nest’ning localhost sertifikatiga ishonib uning `/rtc` yo‘liga ulanadi. Video ichki LiveKit’dan o‘tadi. Dars holati qayta tasdiqlanadi va o‘qituvchi namoyishni yopgach broker keyingi tekshiruvda chiqadi. [Nest sinovi](../../apps/api/test/migration/media-interop.ts)

FFmpeg 7.1 har profil uchun to‘rt soniyalik harakatlanuvchi sintetik video tayyorlaydi. Sinov kadrlarni soat bo‘yicha yuboradi, kelgan kadrlarning VCL baytlari va tartibini tekshiradi, xotirada dekodlaydi. Hisobot yuborilgan va qabul qilingan AU sonini, birinchi kadr vaqtini, qabul tezligini hamda stdin’ga yozishni boshlashdan stdout’dan to‘liq AU o‘qilguncha p95 vaqtni beradi. Bu vaqtga Windows’da tasvir olish, apparat enkoderi, dekoder va oynaga chizish kirmaydi.

GraphicsCapturePicker, Media Foundation apparat va dasturiy enkoderlari, Windows dekoderi, rozilikni bekor qilish va eng sust PC’da ekran kechikishi hali sinalmagan. 1→30 va 100→3000 yuk sinovlari hamda B06 qabul qarori ochiq.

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
