# ADR 0033: hub IP'si almashganda kompyuterlar uni o'zi topadi

Sana: 2026-12-25 · Holat: qabul qilindi

## Kontekst

Kompyuter hub manzilini ro'yxatdan o'tishda bir marta oladi (`device.json` dagi `hubOrigin`), sertifikat ham shu IP uchun chiqariladi. Router hubga boshqa IP bersa hamma kompyuter aloqani yo'qotardi va har biriga qo'lda borish kerak edi.

## Variantlar

1. **Kompyuter tarmoqdan qidiradi (tanlandi).** Hub kodi o'zgarmaydi.
2. **Hub o'zini e'lon qiladi (mDNS/broadcast)** — rad etildi: hub Docker ichida, broadcast LAN'ga chiqmasligi mumkin, boshqa VLAN'ga umuman o'tmaydi; ikkala hubga (Go, NestJS) kod kerak.
3. **`hubOrigin` ni qayta yozish** — rad etildi: profil qat'iy sxemali va helper'da ham nusxasi bor; yarim yo'lda uzilsa kompyuter hubsiz qoladi.

## Qaror

- **`hubOrigin` hubning doimiy nomi bo'lib qoladi**: URL, imzo, sertifikatdagi nom tekshiruvi o'zgarmaydi. Faqat TCP ulanadigan IP almashadi (`HubLocator`, `SocketsHttpHandler.ConnectCallback`). TLS yumshatilmaydi: soxta hub CA kalitisiz sertifikat ko'rsata olmaydi.
- Hub 1–2 daqiqa javob bermasa (yoki eski IP'da boshqa qurilma tursa) qidiriladi: ma'lum manzillar, so'ng ularning va kompyuterning o'z /24 tarmoqlari. Faqat xususiy IPv4, 32 ta parallel ulanish, urinishlar orasi 1 daqiqadan 5 daqiqagacha o'sadi va har kompyuterda tasodifiy siljiydi.
- Topilgan manzil `%ProgramData%\NetSchool\service\hub-address` da saqlanadi.
- Ekran ko'rsatuvi: hub bergan `url` ishlatilmaydi, `hubOrigin` ning `wss` shakli olinadi; topilgan IP `NetSchool.Media.exe` ga `address` maydonida o'tadi.
- Hubda `infra/compose/init.sh --move <yangi IP>`: yangi sertifikatda eski manzillar ham qoladi, `.env` yangilanadi. CA kaliti kerak, shuning uchun hub buni o'zi qilmaydi.

## Oqibatlar

- Hub tomoni avtomatik emas: IP almashsa kimdir `--move` ni ishga tushiradi. Eng ishonchlisi baribir DHCP bandlash.
- Hub kompyuterlar tarmog'idan ham, o'zining oldingi /24 tarmog'idan ham boshqa tarmoqqa o'tsa topilmaydi.
- DNS nomli hub qidirilmaydi: DNS yozuvi yangilanadi.
- MeshAgent (masofadan boshqarish) o'z manzilini alohida saqlaydi va hubga ergashmaydi: IP almashgach qayta o'rnatiladi. Yechimi sinovdan keyin.
- O'qituvchi ilovasi va panelda yangi manzil yoziladi.
- Uzoq uzilishda tarmoq skaneri kabi ko'rinadi: maktabda IDS bo'lsa hub porti istisnoga qo'shiladi.
