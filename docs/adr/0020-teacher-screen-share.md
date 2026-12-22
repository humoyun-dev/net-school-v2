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
- Media bitta UDP mux portdan (7882) o'tadi (2026-12-22, egasining qarori; avval 50000–50100 oralig'i edi: har ishtirokchi bittadan port olardi va ko'pi bilan 3 to'liq xona sig'ardi). Mac mashqida (30 tomoshabinli xonalar, 3 Mbit/s): 4 xona yo'qotishsiz (kanal p95 0,4–0,6 s), 5 xonada ikki yurishda 31–52 % kadr yo'qoldi; `7882-7897` (16 port) va keng port oralig'i shu sharoitda 5 xonada yo'qotishsiz (kanal p95 ≈ 50 ms). `rtc.batch_io` yordam bermadi (81 %). Haqiqiy hub va maktab tarmog'ida sinalmagan.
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

## Desktop qobig'idan ekran ulashish (2026-12-17)

- O'qituvchi ekranini endi desktop qobig'idan (`apps/desktop`) ham ulashishi mumkin, faqat brauzer panelidan emas. Qobiq `session.setDisplayMediaRequestHandler` orqali panelning mavjud `getDisplayMedia` chaqiruvini bajaradi; panel kodi o'zgarmagan.
- Bitta ekran bo'lsa avtomatik tanlanadi; bir nechta bo'lsa (proyektor + monitor) kichik tanlash oynasi chiqadi. Bekor qilish, ekran yo'qligi yoki xato bo'lsa ulashish rad etiladi.
- Butun ekran, faqat video; ovoz uzatilmaydi (yuqoridagi cheklov o'zgarmaydi).
- **Ulashish belgisi (egasi tanladi):** oyna trayga yashirilganda ulashish ko'rinmay davom etmasligi uchun, ulashish paytida tray belgisi qizil nuqtali "ulashilmoqda" belgisiga almashadi (tooltip "NetSchool — ekran ulashilmoqda"), menyuda "Ulashishni to'xtatish" paydo bo'ladi va oyna yashirilsa bir marta OS bildirishnomasi chiqadi. To'xtatish panelning o'z funksiyasini ishga tushiradi (trek, LiveKit, hub ko'rsatuvi yopiladi). Tray yaratilmasa, oynani yopish ilovani yopadi (aks holda qaytarib bo'lmas edi). Belgi sahifa navigatsiyasi yoki renderer qulashida tiklanadi.
- **Ko'prik va chegarasi:** asosiy oynada minimal preload `window.netschoolDesktop = { sharing(on), onStop(cb) }`; boshqa hech narsa ochilmaydi, main jo'natuvchini va asosiy freymni tekshiradi. Panel uni mavjud bo'lsa chaqiradi, oddiy brauzerda no-op. Bu asl "panel kodi o'zgarmaydi" qoidasidan ongli chetlanish: aniq holat va haqiqiy to'xtatish uchun kerak. Belgi ishonchli hub sahifasi holatni to'g'ri xabar qilishiga tayanadi; buzilgan hub sahifasi belgisiz ham ekranni olishi mumkin edi, shuning uchun bu **xavfsizlik chegarasi emas, halollik belgisi**.
- Windows bildirishnomasi ("Ekran hali ham sinfga ulashilmoqda. To'xtatish uchun tray belgisini o'ng tugma bilan bosing yoki oynani oching.") ilova `uz.netschool.desktop` AppUserModelID bilan o'rnatilganini talab qiladi: kelajakdagi P2e installer shu appId'ni ishlatishi shart, o'rnatilmagan `electron .` ishga tushirishda u chiqmasligi mumkin. Focus Assist (displey proyektorga dublikat qilinganda odatda yoqiq) va Windows 11 tray overflow bildirishnomani/nuqtani yashirishi mumkin: haqiqiy kompyuterda sinash kerak.
- Qolgan xavf: tray, oynani trayga yopish, ko'p monitorli tanlash oynasi va Windows o'chirilishi/chiqishida ilovaning yopilishi haqiqiy Windows kompyuterida sinalmagan. Belgining o'qilishi, `uz.netschool.desktop` AppUserModelID bilan bildirishnoma, tray orqali to'xtatishning uchdan-uchga ishlashi va Focus Assist/taqdimot rejimi ham sinalmagan. Dizayn: [tray va ulashish](../superpowers/specs/2026-12-17-teacher-desktop-tray-share-design.md).
