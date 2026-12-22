# ADR 0020: o'qituvchi ekranini sinfga uzatish

Sana: 2026-12-08 · Holat: qabul qilingan (egasi tekshiruvini kutmoqda) · Kontekst: P2a, spec §3, §5 · Dizayn: [p2a-teacher-show](../superpowers/specs/2026-12-08-p2a-teacher-show-design.md)

## Qaror

- **Standart o'rnatishda o'chiq.** LiveKit alohida `infra/compose/compose.media.yaml`da; usiz API'da media yo'q: panelda tugma, `/rtc` yo'li va ochiq portlar ham yo'q.
- Signalizatsiya hub'ning o'z TLS'i orqali (`/rtc` WebSocket proxy, panel cookie'si media serverga uzatilmaydi); media to'g'ridan-to'g'ri (DTLS-SRTP, UDP yoki TCP 7881).
- Token: HS256, 10 daqiqa, xona = dars. O'qituvchi faqat ekranini publish qiladi, kompyuter faqat tomosha qiladi. Xonani faqat hub yaratadi (`auto_create: false`); to'xtatish va dars tugashi xonani outbox orqali o'chiradi.
- **Ko'rsatuv ijarasi:** har ko'rsatuvning o'z xonasi bor. Boshlash javobidagi `showId` yangilash va to'xtatish so'rovlarida majburiy query parametridir. Eski oynaning so'rovi yangi ko'rsatuvga ta'sir qilmaydi. Panel 10 s da yangilaydi, 30 s jim bo'lsa hub tugatadi (tab yopilgan, aloqa uzilgan).
- **Qotib qolmaslik:** tomosha oynasi hub bilan aloqa uzilsa, ulanolmasa, 20 s video kelmasa yoki ekran bloklansa yopiladi.
- **Companion:** faqat bitta alohida oyna va sessiya tarmoqqa chiqadi: sahifa so'rovlari faqat hub origin'iga, WebRTC media esa `LIVEKIT_NODE_IP` media portlariga (ommaviy STUN o'chirilgan). Sertifikat tekshiruvi **almashtirilmaydi** — hub CA'si Windows ishonch omboriga o'rnatiladi (fail-closed). Qolgan oynalar avvalgidek `connect-src 'none'`.
- Kadrlar hech qayerga yozilmaydi.
- LiveKit server 1.13.11 va `livekit-client` 2.24.1 — ikkalasi Apache-2.0.

## Cheklovlar

- UDP media, TURN va "cheklangan UDP" qabul bandi sinalmagan; 30 qabul qiluvchida yuk o'lchanmagan.
- Desktop qobig'idan ulashish dastlab ishlamas edi; 2026-12-17 dan ishlaydi (pastdagi qo'shimcha). Haqiqiy PC'da sinalmagan.
- Ovoz uzatilmaydi.
- Haqiqiy Windows kompyuterida sinalmagan; tomosha oynasining bloklash overlay'iga nisbatan tartibi ham.
- LiveKit kaliti `.env`da va `docker inspect`da ko'rinadi (`secrets/` + `key_file`ga o'tkazish mumkin).
- Compose 101 ta UDP port ochadi; e2e bitta UDP port bilan ishlaydi — production sozlamasi sinalmagan.
- Tomosha tokeni 10 daqiqalik, lekin ulangan sessiyani faqat xonani o'chirish uzadi.

## O'quvchi ekranini sinfga ko'rsatish (2026-12-08)

- O'qituvchi kompyuter kartochkasidan tanlaydi (dars egasi yoki bino admini; kompyuter shu darsda va online). **O'quvchidan hech nima so'ralmaydi** (egasining qarori). Uzatilayotgan paytda o'quvchi ekranida kichik, bosishni to'smaydigan "Ekraningiz sinfga ko'rsatilmoqda" yozuvi turadi (**mening qarorim**, egasi tasdiqlamagan): aks holda o'quvchi parol terayotganini butun sinf ko'rayotganidan bexabar qoladi.
- Bir darsda bitta ko'rsatuv. Taqdim etuvchi faqat `screen_share` publish; sinfdoshlar va o'qituvchi faqat subscribe; sinfdoshlar qurilma id'sini ko'rmaydi.
- Kompyuter qulflansa, oflayn bo'lsa (60 s), dars tugasa yoki o'qituvchi to'xtatsa uzatish tugaydi. Kadrlar saqlanmaydi.
- Haqiqiy ekranni olish (Windows) hali sinalmagan: uchdan-uchga sinovda ekran o'rniga rasm uzatiladi.
- Yangilash tartibi: avval hub, keyin kompyuterlar. Eski Companion taqdim eta olmaydi.

## Mahalliy Windows tomoshabini (2026-12-21)

Talaba o‘qituvchi boshlagan namoyishni oddiy foydalanuvchi sessiyasidan ochadi. Qurilma kaliti bilan imzolangan `GET /api/v1/device/show/status` faqat faol `lessonId` va `showId`ni qaytaradi. Bu so‘rov qurilmaning heartbeat vaqtini yangilamaydi. Tomoshabin `GET /api/v1/device/show?showId=<id>` orqali aynan shu namoyishga subscribe ruxsatini oladi. Ijara tugasa, ID almashsa, taqdimotchi talaba bo‘lsa, qurilma darsdan chiqarilsa yoki unga qulf qo‘yilsa, tegishli so‘rov `409 not_showing` bilan yopiladi. Eski Companion parametrsiz grant marshrutidan foydalanishda davom etadi.

Go brokeri har 5 soniyada dars va ko‘rsatuv holatini tekshiradi. Windows oynasi tasdiq kelmay qolsa 12 soniyada, dekodlangan kadr kelmasa 20 soniyada ikkala jarayonni to‘xtatadi. Windows sessiyasi qulf yoki uzilish xabarini berganda ko‘ruvchi darhol yopiladi. B02 prototipida broker Companion profili bilan ishlaydi. D01 bosqichida qurilma identifikatori va foydalanuvchi sessiyasi orasidagi mahalliy kanal yangi xizmatga ko‘chadi. [Windows talaba ko‘ruvchisi](../../native/dotnet/NetSchool.Student.Windows/README.md)

## D04: ko‘rsatuv xizmat orqali ochiladi (2026-12-21)

Go brokeri (`NetSchool.Watch.exe`) Windows paketidan chiqdi. Ruxsatni qurilmaning yagona imzolovchisi, ya’ni `NetSchoolStudent` xizmati oladi va o‘quvchi sessiyasidagi oynaga sessiya quvuri orqali beradi (`show`, `showClose`, `showConfirm`). Oyna hubga ulanmaydi. U faqat `showFailed` yubora oladi.

- **O‘qituvchi ko‘rsatuvi.** Heartbeat `lesson.show` bersa va ekran qulflanmagan bo‘lsa xizmat `GET /device/show/status`, so‘ng `GET /device/show?showId=<id>` ni chaqiradi. Holat har 5 soniyada hubdan qayta tekshiriladi va natija oynaga `showConfirm` bo‘lib boradi. Hub `409 not_showing` desa yoki id almashsa oyna yopiladi. Berilgan signal manzili profildagi hubning `wss` shakliga aynan teng bo‘lmasa ruxsat rad etiladi (token boshqa hostga ketmasin). Oyna asosiy displeyni qoplaydi, eng ustda turadi va o‘quvchi uni yopa olmaydi. Hubdan kelgan hech narsa chizilmaydi, faqat dekodlangan kadr.
- **Oyna yopiladi:** lock, hub bilan aloqa uzilishi (heartbeat xatosi), `show` id almashishi yoki yo‘qolishi, 12 soniya `showConfirm` kelmasligi, 20 soniya dekodlangan kadr kelmasligi, Windows sessiyasi qulflanishi yoki uzilishi, quvur uzilishi. Oyna o‘zi aniqlagan sabablarda `showFailed{showId}` yuboriladi va xizmat shu id ni 60 soniya qayta ochmaydi. Eski id dan kelgan `showFailed` va `showClose` joriy oynaga ta’sir qilmaydi.
- **O‘quvchi taqdimoti.** Hub holat yo‘lida taqdimotchi bor ko‘rsatuvga `409` beradi (`teacherOnly`). Shuning uchun taqdimotchi qurilma (`publish`) va sinfdosh (`watch`, yashirin) ruxsatni parametrsiz `GET /device/show` dan oladi. Bu yo‘lda hub holatni tasdiqlamaydi: davomiylik heartbeat `lesson.show` bilan (id o‘zgarsa, yo‘qolsa yoki aloqa uzilsa to‘xtaydi), `showConfirm` esa har 5 soniyada heartbeat tirik ekanida boradi. Hubning o‘zi taqdimotchi kompyuter `2 × STALE_AFTER_MS` jim bo‘lsa ko‘rsatuvni tugatadi. Hub CA Windows ishonch omborida bo‘lishi shart (Media.exe tizim omborini ishlatadi). **Amalga oshiruvchi qarori (hub o‘zgarmaydi, egasi tasdiqlamagan):** shu sababli taqdimotda 12 soniyalik tasdiq hub tomondan emas, xizmatning heartbeat holatidan keladi.
- **Rozilik so‘ralmaydi** (egasining qarori). `role=publish` ruxsati kelganda UI yuqori o‘ng burchakda «Ekraningiz sinfga ko‘rsatilmoqda» belgisini chizadi. U `WS_EX_TRANSPARENT` bilan bosishga xalaqit bermaydi va fokus olmaydi. Belgi chizilib tasdiqlanmaguncha (`RenderConfirm`) ekran olinmaydi. Har kadrdan oldin belgi ko‘rinib turgani tekshiriladi. Asosiy displey tanlash oynasisiz olinadi (`GraphicsCaptureItem` HMONITOR orqali, Windows 10 1903+; bo‘lmasa GDI), 720p/15 H.264 ga kodlanadi va `NetSchool.Media.exe` (`role=publish`) orqali nashr qilinadi. UAC/Win+L paytida kadr yuborilmaydi, nashr tugamaydi. Lock, aloqa uzilishi, dars tugashi yoki o‘qituvchi to‘xtatganda nashr va belgi to‘xtaydi.
- WGC ekran olish kodi `NetSchool.Teacher` dan `NetSchool.Media.Windows` ga ko‘chdi (`GraphicsFrames`) va o‘qituvchi ko‘rigi bilan umumiy. Boshqarish: o‘qituvchi o‘quvchi taqdimotini React paneldan boshlaydi (WPF da tugma yo‘q).
- **Sinalmagan:** haqiqiy WGC, Media Foundation kodlovchi/dekoder, Go sidecar va LiveKit bilan to‘liq yo‘l, kamera bilan ekrandan ekrangacha kechikish, ko‘p monitor, eng sust PC da 1 → 30 namoyish fizik Windows’da. Wine’da faqat oyna, quvur va jarayon mantiqi sinaldi. [Windows talaba ko‘ruvchisi](../../native/dotnet/NetSchool.Student.Windows/README.md)

## Desktop qobig'idan ekran ulashish (2026-12-17)

- O'qituvchi ekranini endi desktop qobig'idan (`apps/desktop`) ham ulashishi mumkin, faqat brauzer panelidan emas. Qobiq `session.setDisplayMediaRequestHandler` orqali panelning mavjud `getDisplayMedia` chaqiruvini bajaradi; panel kodi o'zgarmagan.
- Bitta ekran bo'lsa avtomatik tanlanadi; bir nechta bo'lsa (proyektor + monitor) kichik tanlash oynasi chiqadi. Bekor qilish, ekran yo'qligi yoki xato bo'lsa ulashish rad etiladi.
- Butun ekran, faqat video; ovoz uzatilmaydi (yuqoridagi cheklov o'zgarmaydi).
- **Ulashish belgisi (egasi tanladi):** oyna trayga yashirilganda ulashish ko'rinmay davom etmasligi uchun, ulashish paytida tray belgisi qizil nuqtali "ulashilmoqda" belgisiga almashadi (tooltip "NetSchool — ekran ulashilmoqda"), menyuda "Ulashishni to'xtatish" paydo bo'ladi va oyna yashirilsa bir marta OS bildirishnomasi chiqadi. To'xtatish panelning o'z funksiyasini ishga tushiradi (trek, LiveKit, hub ko'rsatuvi yopiladi). Tray yaratilmasa, oynani yopish ilovani yopadi (aks holda qaytarib bo'lmas edi). Belgi sahifa navigatsiyasi yoki renderer qulashida tiklanadi.
- **Ko'prik va chegarasi:** asosiy oynada minimal preload `window.netschoolDesktop = { sharing(on), onStop(cb) }`; boshqa hech narsa ochilmaydi, main jo'natuvchini va asosiy freymni tekshiradi. Panel uni mavjud bo'lsa chaqiradi, oddiy brauzerda no-op. Bu asl "panel kodi o'zgarmaydi" qoidasidan ongli chetlanish: aniq holat va haqiqiy to'xtatish uchun kerak. Belgi ishonchli hub sahifasi holatni to'g'ri xabar qilishiga tayanadi; buzilgan hub sahifasi belgisiz ham ekranni olishi mumkin edi, shuning uchun bu **xavfsizlik chegarasi emas, halollik belgisi**.
- Windows bildirishnomasi ("Ekran hali ham sinfga ulashilmoqda. To'xtatish uchun tray belgisini o'ng tugma bilan bosing yoki oynani oching.") ilova `uz.netschool.desktop` AppUserModelID bilan o'rnatilganini talab qiladi: kelajakdagi P2e installer shu appId'ni ishlatishi shart, o'rnatilmagan `electron .` ishga tushirishda u chiqmasligi mumkin. Focus Assist (displey proyektorga dublikat qilinganda odatda yoqiq) va Windows 11 tray overflow bildirishnomani/nuqtani yashirishi mumkin: haqiqiy kompyuterda sinash kerak.
- Qolgan xavf: tray, oynani trayga yopish, ko'p monitorli tanlash oynasi va Windows o'chirilishi/chiqishida ilovaning yopilishi haqiqiy Windows kompyuterida sinalmagan. Belgining o'qilishi, `uz.netschool.desktop` AppUserModelID bilan bildirishnoma, tray orqali to'xtatishning uchdan-uchga ishlashi va Focus Assist/taqdimot rejimi ham sinalmagan. Dizayn: [tray va ulashish](../superpowers/specs/2026-12-17-teacher-desktop-tray-share-design.md).
