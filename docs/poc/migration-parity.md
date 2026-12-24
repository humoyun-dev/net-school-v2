# Funksiya tengligi jadvali (H05)

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 22. [18 mezon](migration-criteria.md) yonida shu jadval eski tizim bajarayotgan vazifalar yangi tizimda ham borligini kuzatadi.

Qatorlar uch manbadan, manbadagi tartibda olingan: [D rejasi](../superpowers/plans/2026-12-21-d-bosqichi-dotnet-mijozlar.md)ning «Companion → vazifa» (D raqamli 22 qator) va «Windows Go helper → vazifa» (18 qator) inventarlari hamda [A02 jadvali](../superpowers/plans/2026-12-20-dotnet-go-migratsiya.md) (6 qator). Qator oxiridagi belgi D vazifasi yoki A02.

Katak grammatikasi `capability-matrix.md` dagidek: `not_tested`, `passed (dalil)`, `partial (dalil)`, `failed (dalil)`. `passed` faqat `results/<fayl>.json#<qadam>` yoki `results/<fayl>-manual.md` dalili bilan qabul qilinadi (`node scripts/poc/criteria.mjs` tekshiradi). Tekshiruvchi bayonnoma qaysi mijozda o‘tganini ajratmaydi: eski Electron yoki Go helper bayonnomasi bu jadvalda dalil emas, buni qatorni yopayotgan odam tekshiradi.

Qatorlar ro‘yxati `scripts/poc/criteria.mjs` dagi `PARITY_ROWS` da mahkamlangan: qatorni qo‘shish, o‘chirish yoki matnini o‘zgartirish ikkala joyda qilinadi.

Hozircha hech bir qator haqiqiy qurilmada o‘lchanmagan, shuning uchun hammasi ochiq. Mac, Wine va lab yurishlari qatorni yopmaydi.

| Vazifa | Holat |
| --- | --- |
| Profil (`device.json`, `device.key`, `hub-ca.pem`), buzilgan ro‘yxat holati · D1 | not_tested |
| Ed25519 `NSDEV1` imzosi, soat farqini tuzatish · D1 | not_tested |
| HubClient: CA biriktirish, fail-closed TLS, control/poll yo‘laklari, hajm chegarasi, oqim · D1 | not_tested |
| Heartbeat, `tls_error`/`rejected`/`offline` holatlari, backoff · D2, D10 | not_tested |
| Buyruqlarni qayta ishlash, natija keshi, kvitansiyani qayta yuborish · D2 | not_tested |
| Overlay ijarasi (120 s, `sequence`, monoton va uptime soati, rebootdan keyin tiklanmaydi) · D2 | not_tested |
| Capability hisoboti · D2 | not_tested |
| Yordam so‘rash va qaytarib olish, Ctrl+Alt+Y holat oynasi · D2, D4 | not_tested |
| Xabar oynasi va chizilganini tasdiqlash · D4 | not_tested |
| Interfeys tillari: uz, ru, en · D4 | not_tested |
| Bitta nusxa, sinov build’i bayrog‘i, renderer xavfsizligi, IPC jo‘natuvchisini tekshirish · D3, D4 | not_tested |
| Overlay oynalari, qayta yuklash cheklovi (o‘rniga supervisor) · D5, D3 | not_tested |
| Kuchli bloklash: o‘rta IL hook, HKCU `LockPolicy` (o‘rniga SYSTEM guard va HKU siyosati) · D12 | not_tested |
| Miniatura (JPEG, WS, 4409/4000 yopish kodlari) · D6 | not_tested |
| Ekran yozuvi: ijara, belgi, spool, yuklash, D: katalogi, kompyuterdagi yaxlit video, 7 kun va 2–15 GiB chegarasi · D7 | not_tested |
| O‘qituvchi ekranini ko‘rish · D9 | not_tested |
| O‘quvchi ekranini sinfga ko‘rsatish va uning belgisi · D9 | not_tested |
| Dars faylini qabul qilish va topshiriq yuborish · D11 | not_tested |
| P2c siyosati: bazaviy kesh, dars ijarasi, kvitansiya, web pipe, `web.filter` · D15 | not_tested |
| Oboi qo‘riqchisi va maktab oboi rasmi · D14 | not_tested |
| Ro‘yxatdan o‘tish (`nse_`/`nsk_`, MachineGuid, `helper-key`/`set-hub`), bir qadamli `setup` (0–6 kodlari) · D17 | not_tested |
| Windows paketi, `.nsu` to‘plami, reliz · D18 | not_tested |
| SCM xizmati, xizmat DACL, qayta ishga tushirish · D3 | not_tested |
| UI ni sessiyada ishga tushirish: tozalangan muhit, himoyalangan SD, supervisor · D3 | not_tested |
| Himoyalangan ma’lumot katalogi (ACL, reparse point’ga qarshi) · D3, D18 | not_tested |
| `lock-state` so‘rovi, `lock.json`, helper holati hisoboti · D12 | not_tested |
| SYSTEM klaviatura guard’i va uning quvuri · D12 | not_tested |
| Bloklash vaqtidagi reyestr siyosati va jurnali, drift · D12 | not_tested |
| Process guard · D13 | not_tested |
| Ctrl+Alt+Del (WEKF) va jurnali · D13 | not_tested |
| OS siyosati: AppLocker, `allowedApps`, olib turish, `standardUser`, `lockWallpaper`, `applocker-restore` · D14 | not_tested |
| Brauzer: majburiy kengaytma, native messaging manifesti va ACL, native host rejimi · D15 | not_tested |
| Dasturlarni o‘rnatish va olib tashlash (P2g), paketlar · D16 | not_tested |
| Hisob amallari va inventari · D16 | not_tested |
| Uyquga ketmaslik, MeshAgent kuzatuvi va tiklash · D16 | not_tested |
| Voqealar jurnali, log chegarasi, soat · D16 | not_tested |
| `install`, `uninstall`, `helper-key`, `set-hub` · D17 | not_tested |
| `.nsu` o‘z-o‘zini yangilash va 3 daqiqada qaytish · D18 | not_tested |
| `netschool-watch` tomosha brokeri (vazifasi xizmatga o‘tadi) · D9 | not_tested |
| Unix helper va `hubstatus`: o‘zgarmaydi, faqat oldin ro‘yxatdan o‘tgan kompyuterda (pastdagi Unix ro‘yxati) · D19 | not_tested |
| `apps/companion`: talaba oynasi, ekran namoyishi, IPC; dars holati va ro‘yxatdan o‘tish xatti-harakati · A02 | not_tested |
| `apps/desktop` va panel ko‘prigi: o‘qituvchi oynasi, oyna tanlash; panel brauzerda mustaqil ham ishlaydi · A02 | not_tested |
| `pack-{win,linux,mac}.mjs`: yangi mijoz paketi va ro‘yxatdan o‘tish `ELECTRON_RUN_AS_NODE` siz (Unix qismi pastdagi ro‘yxatda) · A02 | not_tested |
| `release.mjs`, `auto-update`, helper `install`/`session`/`update`: yangilanish paketi, mijozni ishga tushirish, relizni tanlash va qaytarish · A02 | not_tested |
| Electron e2e sinovlari va Companion yadrosini import qiluvchi ssenariylar yangi mijoz ssenariylari bilan almashadi · A02 | not_tested |
| `pnpm-lock.yaml` va `spikes/keyboard-hook`: yig‘ish va o‘rnatish yo‘llari toza muhitda Electron’siz (H) · A02 | not_tested |

## Unix’da yo‘qolgan vazifalar (jadvaldan tashqarida)

D qarori 5 va egasining 2026-12-22 dagi qarori: Electron Linux/macOS’dan ham olib tashlanadi, yo‘qotishlar qabul qilingan. Laboratoriyalarda faqat Windows kompyuterlari bor. Batafsil ro‘yxat D rejasining 19-vazifasida (`native/dotnet/NetSchool.Student.Unix/README.md`, «Migratsiyadan keyingi vazifalar»).

O‘rnatish va xizmat ko‘rsatish:

- ro‘yxatdan o‘tkazish (`enroll`);
- `.deb`, `.rpm` va `.pkg` paketlari (Linux/macOS paketlovchilari);
- `netschool-helper install --companion-dir`;
- helper’ni paneldan `.nsu` bilan yangilash;
- tray, sessiyada avtostart va `relaunch-watch`.

Dars vazifalari:

- o‘qituvchi xabari oynasi va uning tasdig‘i;
- ekranni qoplaydigan yumshoq overlay;
- yordam so‘rash va so‘rovni bekor qilish;
- dars materialini qabul qilish va ishni topshirish;
- ekran miniaturalari;
- o‘qituvchi ekranini ko‘rish, o‘quvchi ekranini sinfga ko‘rsatish va uning belgisi;
- holat oynasi, interfeysning ruscha va inglizcha tili.

Panel va hub tomonida:

- onlayn holat: heartbeat’ni faqat Companion yuboradi, qurilma oflayn ko‘rinadi va dars buyruqlari yetmaydi;
- capability hisoboti yangilanmaydi;
- brauzer extension’iga web qoidalarini uzatuvchi `web.sock` yo‘li (`web-socket`).

Ataylab olib tashlangan (yo‘qotish emas): `NETSCHOOL_COMPANION_LOCALE`. Helper `NETSCHOOL_*` o‘zgaruvchilarini allaqachon tozalagani uchun u ishlab chiqarishda hech qachon ishlamagan (ADR 0014).

Xuddi shunday o‘qituvchi ilovasining (`apps/desktop`) tray belgisi ko‘chirilmaydi: D rejasiga ko‘ra WPF oynasiga tray kerak emas, ulashish belgisi oyna sarlavhasida va vazifalar panelida ko‘rinadi, kichraytirilgan oynada esa ulashish B02 qoidasi bo‘yicha to‘xtaydi.
