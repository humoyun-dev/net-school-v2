# Panelning yangi ko'rinishi: "sinf doskasi"

Sana: 2026-12-23. Holat: egasi namunalarni tasdiqladi (2026-12-23), hamma sahifa o'tkazildi va ko'rikdan o'tdi (2026-12-24).

## Nega

Egasi: panel foydalanuvchi uchun qiyin va eski ko'rinadi. Faqat rangni almashtirish (6445eb9) yetmadi. Skrinshotlarda
topilgan sabablar: 13px matn va 24–28px tugmalar; 11 ta teng menyu bandi; bosh sahifada faqat xona nomlari; sinf
sahifasida har plitkada texnik yozuvlar va ularni yopib turgan panel; ro'yxat qatorlarida 3–5 tadan uzun tugma; amal
bajarilgani haqida javob yo'q.

## Maqsad

- O'qituvchi xonani ochib, darsni boshlab, hammaga xabar yuborishni yo'riqnomasiz bajaradi.
- Admin bosh sahifada qaysi xonada dars borligini, nechta kompyuter yoniqligini va kim yordam so'raganini ko'radi.
- Texnik holat faqat muammo bo'lganda ko'rinadi.

Maqsad emas: yangi API endpointlari (Nest va Go hublari bir xil qoladi), yangi kutubxona yoki shrift, qorong'i mavzu.

## Yondashuvlar

1. Faqat ranglarni yangilash — sinab ko'rildi, egasi rad etdi.
2. **Tanlangan:** mavjud komponentlar (Tailwind, Radix) ustida poydevor, menyu va sahifalarni qayta qurish.
3. Yangi UI kutubxonasi — hamma sahifa va test qayta yoziladi, foydasi yo'q.

## Qoidalar

- **Rang.** Oq kartalar, `#f4f6f5` fon. Doska yashili (`--primary`, `--board`) — asosiy amal va dars ketayotgan xona.
  Sariq (`--hand`) faqat yordam so'rovi va ogohlantirish. Qizil faqat xavfli amal va xato.
- **Matn.** Asosiy 15px, eng kichigi 12px; faqat `text-xs … text-2xl` nomlari, piksel yozilmaydi.
- **O'lcham.** Tugma va maydon 40px; qatordagi belgi-tugma 32px, `aria-label` va izoh bilan.
- **Bitta asosiy tugma.** Sahifada to'liq rangli tugma bitta; qolganlari hoshiyali.
- **Xona xaritasi** (`SeatMap`) — panelning o'ziga xos belgisi: har kompyuter bitta kichik ekran (to'la — yoniq, bo'sh —
  o'chiq, sariq — yordam so'rayapti). Yonida son doim matn bilan ham yoziladi.
- **Menyu.** Xonalar; Boshqaruv; Nazorat; Tashkilot. Telefonda tugma bilan ochiladi.
- **Ro'yxat qatori.** Ko'p ishlatiladigan amal ko'rinib turadi, qolgani "⋯" menyusida; o'chirish oxirida va qizil.
- **Javob.** Muvaffaqiyat — pastda qisqa xabar (`toast`); bo'sh holat nima qilishni aytadi; xato joyida chiqadi.
- **So'z.** Foydalanuvchi tilida: "Yoniq", "Aloqa yo'q", "Cheklovlar"; "agent", "siyosat", "presence" emas.

## Bosh sahifa ma'lumoti

`useOverview`: admin/IT uchun `GET /sites/:id/devices`, o'qituvchi uchun faqat o'z xonalari `GET /rooms/:id/devices`;
har xonaga `GET /events?roomId=`: birinchi marta to'liq snapshot, keyin `after=<cursor>`; snapshot faqat dars yoki yordam
hodisasi kelganda qayta olinadi. 15 soniyada bir marta, yashirin tabda to'xtaydi. Xato bo'lsa o'sha xonaning oxirgi holati
qoladi, 403 bergan xona qayta so'ralmaydi.

## Tekshirilmagan

Haqiqiy ekran o'quvchi (NVDA, VoiceOver) va haqiqiy Windows kompyuterlardagi dars: test hubda egasi bilan birga.
