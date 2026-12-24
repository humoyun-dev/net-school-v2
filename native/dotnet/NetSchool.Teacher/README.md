# Windows x64 o‘qituvchi ilovasi

Repo ildizidan .NET 10 SDK va `native/media/go.mod` da ko‘rsatilgan Go talqini bilan prototipni yig‘ing.

```sh
dotnet publish native/dotnet/NetSchool.Teacher/NetSchool.Teacher.csproj \
  -c Release -r win-x64 --self-contained true -o native/dotnet/NetSchool.Teacher/bin/publish
```

`publish` katalogini butunligicha ishlating. `NetSchool.Teacher.exe` WPF oynasini ochadi. Yonidagi `NetSchool.Media.exe` faqat sinfga ulashish tasdiqlanganda ishga tushadi. Paket .NET va WPF muhitini o‘zi bilan olib keladi. Video uchun Windows Graphics Capture, Direct3D va Media Foundation H.264 enkoderi kerak. Hubda media yoqilgan va `/rtc` Go klientining Bearer sarlavhasini uzatadigan talqin (`8fe1df7` yoki undan keyingi mos reliz) bo‘lishi kerak. Imzolangan o‘rnatuvchi E02 bosqichiga tegishli.

O‘qituvchi ilovasi nashr so‘rovida `keyframeFeedback: true` yuboradi. Uni shu publish bilan yig‘ilgan `NetSchool.Media.exe` bilan birga tarqating. Yon jarayon `published` tasdig‘idan keyin `keyframe` bloklarini yuborishi mumkin. Bir nechta so‘rov kelganda enkoder keyingi ruxsatli kadr oldidan tayanch kadrni bir marta so‘raydi. Enkoder bu imkoniyatni qo‘llamasa, odatdagi kodlash davom etadi. Kanal uzilishi yoki yaroqsiz blok shu media jarayonini to‘xtatadi.

Qisqa uzilishda media jarayonining o‘zi qayta ulanadi. Jarayon tugab qolsa (media server qayta ishga tushdi), ilova tanlangan manba va rozilikni saqlaydi: joriy `showId` ni yangilab ko‘radi va hub uni hali faol desa yangi ko‘rsatuv boshlab, yangi jarayon va enkoder bilan qayta nashr qiladi (5 s oralig‘ida, ko‘pi bilan 30 marta). Hubning `4xx` javobi ulashishni tugatadi. O‘tmay qolgan yangilash (tarmoq, `5xx`) ulashishni uzmaydi. Qayta ulanish paytida holat yozuvi «ulashilmoqda» bo‘lib qoladi. Cheklov: ko‘rik ruxsati tekshiruvi (`/me` va faol dars) o‘zgarmagan, shuning uchun hub API ga yetib bo‘lmasa ulashish 5 s dagi keyingi tekshiruvda to‘xtaydi.

## Darsda ishlatish

1. Ishonchli HTTPS hub manzilini kiriting va o‘qituvchi hisobiga kiring. «Filial · xona» ro‘yxatidan biriktirilgan xonani tanlang. Bo‘sh xonada dars nomini ixtiyoriy kiriting va «Darsni boshlash» tugmasini bosing. Davomiylik dastlab 45 daqiqa, ruxsat etilgan oraliq 5–480 daqiqa. Dars yozib olish ruxsatisiz ochiladi. Faol darsda matnli xabar yuborish va qurilmalarning javob sonini yangilash mumkin.
2. Mahalliy ko‘rikni oching va Windows tanlash oynasida ko‘rsatmoqchi bo‘lgan manbani tanlang. Ko‘rikda tasvir faqat o‘qituvchi oynasida ko‘rinadi.
3. Sinfga uzatish uchun ulashish tugmasini bosing. Tanlangan nom, filial va xona ID lari, dars ID si va oluvchilar sonini tekshiring. Tasvir sifatini tanlab tasdiqlang. Tanlov o‘zgarsa yoki hub ruxsatni tasdiqlamasa uzatish ochilmaydi.
4. To‘xtatish tugmasi ko‘rik va uzatishni yopadi. Manba yopilishi, o‘qituvchi oynasining kichraytirilishi, dars yoki sessiya almashishi ham uzatishni to‘xtatadi. Origin, xona va nashr ruxsati shu namoyish ID siga bog‘langan.
5. O‘zingiz ochgan darsni yopish uchun «Darsni yakunlash» tugmasini bosing. Tasdiqlash oynasida xona va darsni tekshiring. Tasdiqlash ko‘rik va ulashishni to‘xtatadi. Kompyuterlar qayta yuklanmaydi.

Xona tanlanganda va «Darsni yangilash» bosilganda «Xonadagi kompyuterlar» ro‘yxati yuklanadi. Faol dars bo‘lmasa ham xonaga biriktirilgan kompyuterlar ko‘rinadi. Bir xil nomli kompyuterlar qurilma ID si bilan farqlanadi. Companion holati oxirgi xabarning yangiligini, MeshAgent holati esa agentning ulanishini ko‘rsatadi. «Holati noma’lum» hub agentning holatini aniqlay olmaganini, «bog‘lanmagan» esa qurilma MeshAgent bilan bog‘lanmaganini anglatadi. Ro‘yxat yuklanmasa, «Darsni yangilash» orqali qayta urining.

«Darsni yangilash» tanlangan xonadagi ochiq yordam so‘rovlarini ham yangilaydi. Har bir satrda qurilma ID si, mahalliy so‘ralgan vaqt va so‘rov ID si ko‘rsatiladi. Biriktirilgan xonaning so‘rovlarini ko‘rish mumkin. Dars egasi kerakli satrni tanlab, «Tanlangan so‘rovni yopish» tugmasini bosadi. Ilova hisob, dars, qurilma va ochiq so‘rovni hubda qayta tekshiradi. So‘rov ochiq ro‘yxatdan chiqqani yangi snapshot bilan tasdiqlanadi. Javob uzilsa, darsni yangilang.

Aloqa uzilsa, ilova xonaning joriy holatini yangilaydi. Yangilash ham ishlamasa, «Darsni yangilash» tugmasini bosing. Oldingi amal hali ham o‘rinli bo‘lsa, uni ayni so‘rov kaliti va mazmuni bilan takrorlash mumkin. Xona holatining o‘zgarishi oldingi so‘rov bajarilganini o‘z-o‘zidan tasdiqlamaydi.

Ro‘yxat faqat o‘qituvchi roli bor filiallardagi katalog va hisobga biriktirilgan xona ID lari asosida tuziladi. Nomlar bir qatorda ko‘rsatiladi. Bir xil ko‘rinadigan nomlarga ID qo‘shiladi. Katalog to‘liq yuklangach, nomi topilmagan eski xona yoki filial ID bilan ko‘rinadi. Yuklashda xato bo‘lsa, «Xonalar ro‘yxatini qayta yuklash» orqali yana urinib ko‘ring. Sessiya muddati tugasa, qayta kiring.

Faol namoyishda tanlangan filial va xona nomi, tasvir sifati yonida ishlayotgan H.264 enkoderi ko‘rinadi. Apparat enkoderi shu dars davomida dasturiy enkoderga o‘tsa, holat yozuvi yangilanadi. Bu ma’lumot faqat o‘qituvchi oynasida ko‘rsatiladi.

Ulashishni tasdiqlashdan oldin 1280 × 720, 15 kadr/s yoki 1920 × 1080, 30 kadr/s profilini tanlash mumkin. Manbaning tomonlar nisbati saqlanadi. Enkoder ulgurmasa navbatda eng yangi xom kadr qoladi. Tasvir o‘zgarmasa oxirgi kadr har soniyada va tayanch kadr so‘ralganda qayta kodlanadi, shuning uchun qimirlamay turgan slaydda ham o‘quvchi oynasi uzilmaydi. Go jarayoni trek ochilganini tasdiqlaydi. Talaba ekranidagi birinchi kadr va tasvir kechikishi qabul qiluvchida alohida o‘lchanadi. [Kanal formati va sintetik LiveKit sinovi](../../media/README.md)

## Buyruqlar, natijalar va jonli yangilanish

Faol darsda dars egasi xonani bloklaydi yoki ochadi: «Bloklash matni» ixtiyoriy (200 belgigacha), «Bloklash» va «Ochish» tugmalari. «Xonadagi kompyuterlar» ro‘yxatida bir nechta qatorni tanlash (Ctrl bilan) buyruqni faqat shu kompyuterlarga yuboradi. Tanlov bo‘lmasa, buyruq darsdagi barcha kompyuterlarga boradi. Dars yangilanganda darsda qolgan kompyuterlar tanlovda qoladi. Tanlanganlarning hammasi darsdan chiqib ketgan bo‘lsa, birinchi bosish buyruq yubormaydi va sababini aytadi. Har bosish alohida `Idempotency-Key` bilan yuboriladi. Har kompyuterning qatorida unga tegishli eng yangi buyruq natijasi chiqadi: kutmoqda, yuborildi, qabul qilindi, bajarildi, xato (sabab bilan), muddat o‘tdi yoki bekor qilindi. «Buyruqlar natijasi» ostida oxirgi beshta buyruqning holatlar bo‘yicha soni turadi. Matnlar tizim tiliga ko‘ra uz, ru yoki en.

Ro‘yxat, yordam so‘rovlari va natijalar `GET /api/v1/events?roomId=…&after=<seq>&wait=25` long-poll bilan o‘zi yangilanadi. Aloqa uzilsa, ilova oxirgi `seq` dan davom etadi va urinishlar orasida `Backoff` (1–30 s) kutadi. Hub kursor eskirganini bildirsa, holat to‘liq qayta yuklanadi. Boshqa dars boshlansa yoki tugasa, dars tasdiqlangan yo‘l bilan qayta o‘qiladi. 401 sessiyani tugatadi.

«Panelni brauzerda ochish» hub manzilini tizim brauzerida ochadi (`UseShellExecute`). Fayllar, miniaturalar, siyosat, masofaviy ekran, yozuvlar va o‘quvchi taqdimoti React panelda qoladi. WPF ichida WebView2 yoki `WebBrowser` yo‘q.

Ilovaning bitta nusxasi ishlaydi (`Local\NetSchool.Teacher` mutexi). Ikkinchi ishga tushirish mavjud oynani oldinga chiqaradi. Sinfga ulashish davomida oyna sarlavhasida «Sinfga ulashilmoqda» yozuvi va vazifalar panelida qizil belgi ko‘rinadi. Oyna kichraytirilsa ulashish to‘xtaydi, shuning uchun tray kerak emas.

## Tekshirish

Katalog doirasi, bir xil nomlar, eski ID lar, dars ochish va yakunlash, noaniq so‘rovni takrorlash, xatodan keyin qayta yuklash, yordam so‘rovini aniq ID bo‘yicha yopish, buyruq natijalari matni, jonli kuzatuv, uzilgandan keyin davom etish, eskirgan kursor, panelni ochish, yagona nusxa, ko‘rik ruxsati va media javoblarini ekransiz tekshirish uchun:

```sh
dotnet run -c Release --project native/dotnet/NetSchool.Teacher/checks/SessionCheck.csproj -- --portable
```

Windows x64 sinov muhitida quyidagi buyruq haqiqiy Media Foundation enkoderiga sun’iy tasvir beradi. Ish stolini tanlash talab qilinmaydi. Boshqa OS da `-- --portable` parametrini qo‘shish rang konversiyasi va kadr formatiga oid tekshiruvlarni bajaradi.

```sh
dotnet run -c Release --project native/dotnet/NetSchool.Media.Windows/checks/EncoderCheck.csproj
```

WPF boshqaruvini qabul qilish uchun haqiqiy Windows’da manba tanlash va bekor qilishni, birinchi kadrni, oluvchilar o‘zgarishini, hub uzilishini va to‘xtatishni tekshiring. B06 qarori uchun 1 → 1 va 1 → 30 sinovlari hamda eng sust kompyuterning CPU, GPU va kechikish o‘lchovlari kerak.
