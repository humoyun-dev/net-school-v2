# Windows o‘quvchi oynasi uchun tomosha ruxsati

O‘quvchi oynasi yonidagi `NetSchool.Watch.exe` ni oddiy foydalanuvchi sifatida, argumentsiz, stdin va stdout quvurlari bilan ishga tushiradi. Broker Windows Known Folder API orqali `%ProgramData%\NetSchool\companion` katalogini topadi. Administrator huquqi bilan ishga tushirilsa yoki quvur tekshiruvi o‘tmasa, profil ochilmaydi.

Broker `device.json` dagi qurilma identifikatori va HTTPS origin’ini tekshiradi. `device.key` dagi Ed25519 PKCS#8 kalitidan olingan ochiq kalit profildagi SPKI qiymatiga teng bo‘lishi kerak. `hub-ca.pem` mavjud bo‘lsa, sertifikatlari REST so‘rovlarida tizim ishonch omboriga qo‘shiladi. Bu faqat jarayon xotirasida amal qiladi. Media jarayonining WSS ulanishi uchun hub CA sertifikati Windows tizimida avvaldan ishonchli bo‘lishi kerak. Yo‘naltirilgan HTTP so‘rovi rad etiladi.

### Ota jarayon uchun protokol

1. Broker Companion imzosi bilan `GET /api/v1/device/show/status` dan `lessonId` va `showId` oladi.
2. `GET /api/v1/device/show?showId=<showId>` ruxsatini so‘raydi. Imzoga query bilan birga aynan shu yo‘l kiradi. Javobdagi rol `watch`, WSS manzilining hosti va porti profildagi origin bilan bir xil bo‘lishi shart.
3. Broker statusni yana o‘qiydi. Ikkala UUID ham o‘zgarmaganida stdout’ga bitta hello chiqaradi. Har bir blok oldida uning baytlardagi uzunligi to‘rt baytli **big-endian uint32** shaklida keladi. Birinchi blok ko‘pi bilan 16 KiB UTF-8 JSON bo‘lib, `origin`, `url`, `room` (showId), `role` (`watch`), `token` va `fps` (15) maydonlarini saqlaydi. Oyna faqat shu birinchi blokni media jarayoniga uzatadi.
4. Keyingi tekshiruvlar har 5 soniyada bajariladi. Shu dars va ko‘rsatuv yana tasdiqlansa, stdout’da `00 00 00 06` uzunligidan so‘ng olti ASCII bayt (`active`) keladi. Ruxsat qayta so‘ralmaydi. Har bir HTTP so‘rov va stdout’ga yozish uchun muddat 3 soniya.

Ota jarayon ko‘rish davomida stdin’ni ochiq tutadi. Stdin EOF bekor qilishni bildiradi (chiqish kodi **0**). O‘qituvchi ko‘rsatuvni tugatsa, navbatdagi status 409 qaytaradi va broker stdout’ni yopib **1** bilan chiqadi. Shu kod identifikator almashishi, TLS, profil, aloqa yoki protokol xatosida ham qaytadi. Argument berilsa yoki stdio quvur bo‘lmasa kod **2**. Oyna stdout EOF olganda media jarayonini ham yopishi kerak. Broker profil fayllarini faqat o‘qish uchun ochadi. Broker qurilmani ro‘yxatga olish, heartbeat yoki boshqaruv amallarini bajarmaydi.

### Mahalliy tekshiruv

Quyidagi buyruqlar Go 1.26 bilan repo ildizidan bajariladi.

```sh
cd native/helper
go test -race -count=2 ./cmd/netschool-watch ./internal/hub
go vet ./cmd/netschool-watch ./internal/hub
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -o /tmp/NetSchool.Watch.exe ./cmd/netschool-watch
go test -c -o /tmp/b02-watch-tests ./cmd/netschool-watch
```

Nest sinovida ota jarayon `/tmp/b02-watch-tests -test.run=^TestNestWatchBroker$` ni ishga tushirib, faqat shu jarayonga `B02_TEST_WATCH_PROFILE=/dev/shm/<vaqtinchalik-katalog>` beradi. Sinov sintetik `device.json`, `device.key` va `hub-ca.pem` ni shu katalogdan o‘qiydi. Linux’dagi Node socketpair uchlari test binarida haqiqiy quvurlarga ulanadi. Chiqishda `PASS` yoki boshqa matn yozilmaydi. Oddiy binarda profil yo‘lini muhit orqali tanlash imkoni yo‘q.

Go sinovlari vaqtinchalik profil, mahalliy HTTPS server va yangi test CA bilan ishlaydi. Windows x64 uchun yig‘ish Known Folder, foydalanuvchi ruxsatlari va haqiqiy Windows quvurlarining maqsadli qurilmadagi tekshiruvini almashtirmaydi.
