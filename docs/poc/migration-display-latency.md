# B02 · Manbadan monitorgacha kechikish

O‘qituvchi monitordagi raqam o‘zgargan paytdan talaba monitorida shu raqam birinchi ko‘ringuncha vaqt olinadi. Ikki ekran bitta o‘zgarmas kadr tezligidagi kameraga sig‘ishi kerak. Sinov oynalarini yonma-yon va taxminan bir balandlikda joylang. Kamera faqat sintetik raqamlarni ko‘rsin.

1. Windows o‘qituvchi kompyuterida oddiy foydalanuvchi sifatida `./scripts/migration/show-markers.ps1 -Count 60` ni PowerShell’dan ishga tushiring. Faol sinov darsida shu oynani tanlang, oluvchilarni tekshiring va namoyishni tasdiqlang.
2. Talaba kompyuterlarida namoyishni oching. Ikkala monitorda `0000` ko‘ringach kamerani boshlang va manba oynasida **Boshlash**ni bosing. Raqamlar turli vaqt oralig‘ida almashadi. Bir va 30 ta faol oluvchi bilan 720p/15 va 1080p/30 profillarining har birini alohida o‘lchang. O‘qituvchi oynasida ko‘rsatilgan apparat yoki dasturiy enkoderni, grafik adapter va drayver versiyasini, monitor chastotalari va paket versiyalarini qayd eting. Enkoder almashsa, shu nuqtadan boshlab alohida o‘lchov yozing.
3. Har bir raqam uchun manbada va talaba oynasida to‘liq raqam birinchi ko‘ringan kamera kadrining indeksini belgilang. Har bir o‘lchangan qurilma uchun ikkala indeks bir yozuvga tegishli bo‘lsin. Ko‘rinmagan raqam uchun oxirgi ustunni bo‘sh qoldiring. 30 ta faol oluvchidan bittasi o‘lchansa, hisobotga bitta o‘lchangan oluvchi kiriting.

```csv
pc,marker,source_frame,display_frame
1,1,100,116
1,2,320,338
1,3,570,
```

```sh
python3 scripts/migration/display-latency.py frames.csv --fps 240 --markers 3 --receivers 1
```

CSV misolidagi qiymatlar sun’iy. Hisoblagich har bir qurilma uchun ko‘ringan raqamlar soni, yo‘qolganlar, p95 va eng katta kechikishni chiqaradi. Yetishmagan raqam bo‘lsa, 150 ms chegarasiga moslik aniqlanmagan qoladi. 240 kadr/s kamerada bir kadr taxminan 4,17 ms. Mezonga yaqin natijaga kamera aniqligini ham qo‘shib baho bering. Birinchi video kadrining ulanish vaqti alohida o‘lchanadi. [Qabul mezonlari](../superpowers/plans/2026-12-21-dotnet-go-ish-jadvali.md)
