# A01/A03 · Hub bazasidagi qurilmalar inventari

Buyruqni repo ildizida bajaring. `netschool_inventory` o‘rniga tegishli NetSchool PostgreSQL bazasiga o‘qish huquqini beruvchi mahalliy libpq xizmati nomini yozing.

```sh
PGSERVICE=netschool_inventory psql -X -v ON_ERROR_STOP=1 -P pager=off -f scripts/migration/inventory.sql
```

- **Hisob.** `bino_jami` — binoda ro‘yxatga olingan, `retired_at` bo‘sh barcha talaba mijozlari. `xona_jami` bo‘sh xona uchun ham chiqadi. `xonasiz_jami` — binosi ma’lum, xonasi biriktirilmagan qurilmalar. `os_kesimi` tegishli xona yoki xonasiz guruhni OS va versiyaga ajratadi. Umumiy son uchun faqat `bino_jami` satrlarini qo‘shing.
- **OS.** Oila oxirgi imkoniyatlar hisobotidan olinadi. Windows uchun helper kuzatgan build raqami, Linux/macOS uchun taniladigan nashr matnidagi raqamli versiya yoki helper bildirgan asosiy versiya (`major`) chiqadi. OS oilasi raqamni talqin qilishga yetmasa, u `helper` deb belgilanadi. `nomalum` — qiymat yetishmaydi yoki tanilmadi. Jami satrlarida OS ustunlari bo‘sh.
- **Aloqa.** Hub soati bo‘yicha talaba mijozi heartbeat’i 30 soniyadan yangi, helper holati esa 90 soniyadan oshmagan bo‘lsa `yangi`. Eski xabar `eski`, yo‘q yoki kelajakdagi vaqt `nomalum`. Har ikkala uchlik yig‘indisi satrdagi qurilmalar soniga teng. MeshAgent’ning joriy ulanishi bu SQL manbalarida saqlanmaydi.
- **Qabul chegarasi.** Natija ro‘yxatdan o‘tgan mijozlarni sanaydi. Fizik PC va o‘qituvchi ish joylari soni, kommutatorlar topologiyasi hamda A03 uchun 30 ta haqiqiy PC dagi dars o‘lchovlari joyida qayd etiladi.
