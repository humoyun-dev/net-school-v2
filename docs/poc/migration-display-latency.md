# B02 · Manbadan monitorgacha kechikish

O‘qituvchi monitordagi raqam o‘zgargan paytdan talaba monitorida shu raqam birinchi ko‘ringuncha vaqt olinadi. Ikki ekran bitta o‘zgarmas kadr tezligidagi kameraga sig‘ishi kerak. Sinov oynalarini yonma-yon va taxminan bir balandlikda joylang. Kamera faqat sintetik raqamlarni ko‘rsin.

1. Windows o‘qituvchi kompyuterida oddiy foydalanuvchi sifatida `powershell -ExecutionPolicy Bypass -File scripts\migration\show-markers.ps1 -Count 60` ni PowerShell’dan ishga tushiring. Faol sinov darsida shu oynani tanlang, oluvchilarni tekshiring va namoyishni tasdiqlang.
2. Talaba kompyuterlarida namoyishni oching. Ikkala monitorda `0000` ko‘ringach kamerani boshlang va manba oynasida **Boshlash**ni bosing. Raqamlar turli vaqt oralig‘ida almashadi. Bir va 30 ta faol oluvchi bilan 720p/15 va 1080p/30 profillarining har birini alohida o‘lchang. O‘qituvchi oynasida ko‘rsatilgan apparat yoki dasturiy enkoderni, grafik adapter va drayver versiyasini, monitor chastotalari va paket versiyalarini qayd eting. Enkoder almashsa, shu nuqtadan boshlab alohida o‘lchov yozing.
3. Har bir raqam uchun manbada va talaba oynasida to‘liq raqam birinchi ko‘ringan kamera kadrining indeksini belgilang. Har bir o‘lchangan qurilma uchun ikkala indeks bir yozuvga tegishli bo‘lsin. Ko‘rinmagan raqam uchun oxirgi ustunni bo‘sh qoldiring. 30 ta faol oluvchidan bittasi o‘lchansa, hisobotga bitta o‘lchangan oluvchi kiriting.

```csv
pc,marker,source_frame,display_frame
1,1,100,116
1,2,320,338
1,3,570,
```

```sh
python3 scripts/migration/display-latency.py frames.csv --fps 240 --markers 3 \
  --receivers 1 --active-receivers 30 --profile 720p/15
```

CSV misolidagi qiymatlar sun’iy. `--receivers 1 --active-receivers 30` bilan hisobot 30 ta oluvchi faol bo‘lgan paytda kamera bilan o‘lchangan bitta PC natijasini beradi. Profil yoki faol oluvchilar soni kiritilmasa, tegishli maydon `null` bo‘ladi.

Kamera tezligiga tasvir olingan paytdagi kadr/s qiymatini kiriting. Sekinlashtirilgan videoning ijro tezligi boshqa bo‘lishi mumkin. Har ikki ekranda raqamdan oldingi kadrni ham tekshiring. Kadr tushib qolgan yoki takrorlangan yozuvni qayta oling.

Hisoblagich har bir PC uchun ko‘ringan va yo‘qolgan raqamlar sonini, p95 hamda maksimal kechikishni chiqaradi. Har bir ekrandagi o‘zgarish ikkita kamera kadri orasida ro‘y beradi. Shu sababli p95 ning pastki va yuqori chegarasi kadrlar farqidan hisoblangan qiymatdan bir kamera kadri oralig‘igacha farq qiladi. Masalan, 240 kadr/s da 36 kadr farq 150 ms baho va 145,83–154,17 ms oraliq beradi. `within_150ms` qiymati oraliqning yuqori uchi 150 ms dan oshmasa `true`, pastki uchi 150 ms dan oshsa `false` bo‘ladi. Oraliq mezonni kesib o‘tsa yoki raqam yetishmasa, qiymat `null` qoladi. Bu chegaralar faqat kamera kadrlarining vaqt aniqligini qamraydi. Birinchi video kadrigacha ulanish vaqti alohida o‘lchanadi. [Qabul mezonlari](../superpowers/plans/2026-12-21-dotnet-go-ish-jadvali.md)
