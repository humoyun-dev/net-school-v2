# A01/A03 · Hub bazasidagi qurilmalar inventari

Buyruqni repo ildizida bajaring. `netschool_inventory` o‘rniga tegishli NetSchool PostgreSQL bazasiga o‘qish huquqini beruvchi mahalliy libpq xizmati nomini yozing.

```sh
PGSERVICE=netschool_inventory psql -X -v ON_ERROR_STOP=1 -P pager=off -f scripts/migration/inventory.sql
```

- **Hisob.** `bino_jami` — binoda ro‘yxatga olingan, `retired_at` bo‘sh barcha talaba mijozlari. `xona_jami` bo‘sh xona uchun ham chiqadi. `xonasiz_jami` — binosi ma’lum, xonasi biriktirilmagan qurilmalar. `os_kesimi` tegishli xona yoki xonasiz guruhni OS va versiyaga ajratadi. Umumiy son uchun faqat `bino_jami` satrlarini qo‘shing.
- **OS.** Oila oxirgi imkoniyatlar hisobotidan olinadi. Windows uchun helper kuzatgan build raqami, Linux/macOS uchun taniladigan nashr matnidagi raqamli versiya yoki helper bildirgan asosiy versiya (`major`) chiqadi. OS oilasi raqamni talqin qilishga yetmasa, u `helper` deb belgilanadi. `nomalum` — qiymat yetishmaydi yoki tanilmadi. Jami satrlarida OS ustunlari bo‘sh.
- **Platforma.** `platforma_kesimi` har bir OS va versiyani mijozning arxitekturasi hamda oxirgi bildirgan grafik sessiyasi bo‘yicha ajratadi. `amd64` va `x86_64` qiymatlari `x64`, `aarch64` esa `arm64` sifatida sanaladi. `none` sessiyasiz holatni, `nomalum` yetishmayotgan yoki tanilmagan qiymatni bildiradi. Companion o‘z jarayoni arxitekturasini yuboradi. Emulyatsiya mavjud mashinada protsessor turini joyida tekshiring. Wayland hisoboti XWayland borligini tasdiqlamaydi.
- **Aloqa.** Hub soati bo‘yicha talaba mijozi heartbeat’i 30 soniyadan yangi, helper holati esa 90 soniyadan oshmagan bo‘lsa `yangi`. Eski xabar `eski`, yo‘q yoki kelajakdagi vaqt `nomalum`. Har ikkala uchlik yig‘indisi satrdagi qurilmalar soniga teng. MeshAgent’ning joriy ulanishi bu SQL manbalarida saqlanmaydi.
- **Qabul chegarasi.** Natija ro‘yxatdan o‘tgan mijozlarni sanaydi. Fizik PC va o‘qituvchi ish joylari soni, kommutatorlar topologiyasi hamda A03 uchun 30 ta haqiqiy PC dagi dars o‘lchovlari joyida qayd etiladi.

## Xonani joyida sanash

Hubdan inventar nusxasini oling va har bir xona uchun bitta qatorli ish varag‘ini yarating. Python 3 skripti faqat mahalliy CSV fayllarini o‘qiydi.

```sh
PGSERVICE=netschool_inventory psql -Xq --csv -v ON_ERROR_STOP=1 -f scripts/migration/inventory.sql -o inventar.csv &&
  python3 scripts/migration/room-survey.py inventar.csv > xona-shabloni.csv
```

1. Shablon nusxasini `xona-varagi.csv` nomi bilan saqlang. Jadval dasturida UTF-8 kodlash va vergul ajratkichini tanlang. Joyida sanalgan `fizik_talaba_pc`, `fizik_oqituvchi_pc` va tekshirilgan `tarmoq_yoli`ni kiriting. Masalan, `SW-12 → bino uplinki → hub`. Nolni `0` bilan yozing. Kuzatuv yetishmasa katakni bo‘sh qoldiring.
2. Bir xil nomli binolar va xonalar `tashkilot_id`, `bino_id`, `xona_id` orqali ajratiladi. Hubga kiritilmagan xonani qo‘shish uchun tegishli tashkilot va bino IDlarini ko‘chiring, xona nomini yozing va `xona_id`ni bo‘sh qoldiring.
3. Inventarni qayta eksport qiling. Quyidagi buyruq joriy ro‘yxatni to‘ldirilgan varaq bilan solishtirib, natijani alohida faylga yozadi.

```sh
python3 scripts/migration/room-survey.py inventar.csv xona-varagi.csv > xona-natijasi.csv
```

`farq_talaba_pc` joyida sanalgan talaba PC sonidan hubda shu xonaga biriktirilgan sonni ayiradi. Musbat farq xonada ko‘proq PC borligini bildiradi. `son_mos` ikkala son tengligini, `tafovut` farqni, `tekshirilmagan` esa ma’lumot chala ekanini bildiradi. Hubda mos xona topilmasa `hubda_yoq` chiqadi. Bino bo‘yicha solishtirishda inventardagi `xonasiz_jami`ni ham ko‘rib chiqing.
