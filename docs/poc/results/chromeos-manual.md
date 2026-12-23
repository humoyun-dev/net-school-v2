# ChromeOS — qo'lda qabul runbook'i (P3b, 1-bo'lak)

Holat: **hech narsa sinalmagan**. Boshqariladigan Chromebook va Chrome Web Store'dagi (unlisted) kengaytma kerak; ikkalasi ham egasida. Hamma qator `pending`. Natijalar bo'lganda shu fayl to'ldiriladi va [capability matrix](../capability-matrix.md) yangilanadi ([ADR 0026](../../adr/0026-chromeos-extension.md)).

## Tayyorlash (Google Admin)

1. **Kengaytmani do'konga chiqarish** (egasi): `pnpm build:extension:chromeos` natijasi (`extensions/chromeos/dist/`) Chrome Web Store'ga unlisted sifatida yuklanadi. Kengaytma ID'si shundan keyin ma'lum bo'ladi.
2. **Majburan o'rnatish:** Admin konsoli → Devices → Chrome → Apps & extensions → Users & browsers → kerakli OU → `+` → ID bo'yicha qo'shish → "Force install". Faqat o'quv Chromebook'lari OU'siga qo'llang.
3. **Hub tokeni:** panel → Kompyuterlar → Kompyuter qo'shish → Chromebook'lar (muddati ko'pi bilan 365 kun, bir marta ko'rsatiladi; "Kompyuterlar chegarasi"ga OU'dagi Chromebook'lar sonini yozing). Token `chrome://policy`da o'quvchiga ko'rinadi, shuning uchun uni faqat shu OU uchun yarating.
4. **Managed policy** (Policy for extensions, JSON):

   ```json
   { "hubOrigin": { "Value": "https://hub.maktab.uz" }, "enrollmentToken": { "Value": "nsk_..." } }
   ```

   `hubOrigin` faqat `https://host[:port]`, yo'lsiz.
5. **Hub CA'si:** Devices → Networks → Certificates → hub CA'sini yuklang ("Use this certificate as an HTTPS certificate authority"). TLS tekshiruvi o'chirilmaydi.
6. **Inkognito:** Users & browsers → Incognito mode → "Disallow" (yumshoq blok inkognitoni qamramaydi).
7. **Kirish qoidalari** (Devices → Chrome → Settings → Device va Users & browsers):
   - Guest mode → "Disable guest mode" (mehmon seansida kengaytma yo'q).
   - Sign-in restriction → faqat maktab domeni (`*@maktab.uz`).
   - Multiple sign-in access → "Block multiple sign-in access" (ikki profil bitta Chromebook'da bir-birini kutishga majbur qiladi, ADR 0026 risk 2).
   - Foydalanuvchilar qurilma bilan **affiliated** bo'lishi shart (qurilma va foydalanuvchi bir Google Workspace tashkilotida). Aks holda `getDirectoryDeviceId()` bo'sh qaytadi va kengaytma `no_machine_id` bilan ro'yxatdan o'tmaydi.
   - DeveloperToolsAvailability'ni standart holatda qoldiring (majburan o'rnatilgan kengaytmalarda dev tools yopiq); "Allow" qilinsa o'quvchi kengaytma ichida kod ishlata oladi.
8. **OU:** kengaytma, sertifikat, inkognito va kirish siyosatlari bir xil OU'ga tegishli ekanini tekshiring.

## Tokenni almashtirish va qurilmani olish

- **Almashtirish (muddat tugashidan oldin yoki token sizsa):** (1) panelda yangi ChromeOS tokeni chiqaring; (2) Google Admin'da kengaytma siyosatidagi `enrollmentToken`ni yangisiga almashtiring va siyosat Chromebook'larga yetishini kuting (`chrome://policy` → "Reload policies"); (3) shundan keyingina panelda eski tokenni bekor qiling. Tartib buzilsa (eskisi avval bekor qilinsa yoki muddati o'tib ketsa) Chromebook'lar keyingi foydalanuvchi almashganda ishlamay qoladi.
- **Chromebook'ni olish:** panelda qurilmani hisobdan chiqarish faqat shu profilni to'xtatadi; Chromebook'ga boshqa (yangi yoki avval kirgan) profil kirsa — umumiy Chromebook'da keyingi o'quvchi — u yangi qurilma bo'lib qayta ro'yxatdan o'tadi. Butunlay olish uchun Chromebook'ni kengaytma majburan o'rnatilgan OU'dan chiqaring.

## Tekshiruvlar

| # | Tekshiruv | Kutilgan natija | Holat |
|---|---|---|---|
| 1 | Chromebook'ga kirish; `chrome://policy`da `hubOrigin`/`enrollmentToken` ko'rinadi | Kengaytma o'rnatilgan, siyosat yuklangan | pending |
| 2 | Kengaytma ro'yxatdan o'tadi (`chrome.enterprise.deviceAttributes` haqiqiy qurilmada `machineId` beradi) | Panelda yangi qurilma, `os: chromeos` | pending |
| 3 | Xona setkasida onlayn ko'rinadi | Presence ~30 s ichida yashil | pending |
| 4 | Dars boshlab "bloklash" | Har oynada blok sahifasi, o'qituvchi matni, boshqa saytlar ochilmaydi, havolalar ham blok sahifasiga | pending |
| 5 | Blokni olish | Oldingi tablar qaytadi | pending |
| 6 | Hub'ni o'chirib blok lease'i tugashini kutish | Lease tugagach blok o'zi ochiladi | pending |
| 7 | Popup → "Yordam so'rash" | Panelda yordam so'rovi | pending |
| 8 | Chiqib, boshqa profil bilan kirish (profil almashtirish) | Qurilma ikkilanmaydi, eski profil to'xtagach (≤30 s, keyin backoff) kaliti almashadi, auditda `device.rekeyed` | pending |
| 9 | Tokenni panelda bekor qilish; keyin boshqa profil bilan kirish | Yangi claim rad etiladi, qurilma yozuvi o'chmaydi, lekin yangi profil ulanmaydi (popup "ro'yxatdan o'tmagan"); kengaytma claim'ni har 30 s emas, 1 soatgacha o'sib boruvchi oraliqda qaytaradi | pending |
| 10 | Panelda capability'lar va xona setkasi | Plitkada "ChromeOS · yumshoq blok" belgisi (MeshAgent holati o'rnida); `classroom.overlay` yumshoq; masofaviy ekran, quvvat, dastur `unsupported` | pending |
| 11 | Inkognito, `chrome://` sahifalari, blokdan oldin ochilgan popup/PWA oynalari | Bloklanmaydi (ma'lum cheklov) — plitkadagi "ChromeOS · yumshoq blok" belgisi buni ko'rsatadi | pending |
| 12 | Qurilmani panelda hisobdan chiqarish | O'sha profil qayta ro'yxatdan o'tmaydi (`device_retired`, takroriy claim yo'q); boshqa (yangi yoki avval kirgan) profil yangi qurilma bo'lib kiradi | pending |
| 13 | Directory API device ID o'quvchiga ko'rinadimi (`chrome://policy`, `chrome://system`, qurilma holati sahifasi)? | Javob ADR 0026 risk 1 ga yoziladi (ko'rinsa — `machineId` ma'lum deb hisoblanadi) | pending |
| 14 | Darsda o'quvchi oddiy sayt ochiq; o'qituvchi panelida shu Chromebook plitkasi | Faol tab miniaturasi ko'rinadi (`classroom.thumbnails` `degraded`: faqat faol tab); `chrome://` sahifasida kadr kelmaydi, ish buzilmaydi | pending |
| 15 | Bazaviy siyosatda saytni bloklab (P2c), Chromebook'da shu saytni ochish; keyin darsda allowlist | Sayt kengaytmaning "bloklangan" sahifasiga tushadi; allowlist tashqarisidagi saytlar ham; siyosat olinsa qoidalar tozalanadi; hub o'chsa dars allowlist'i ~120 s dan keyin bazaviyga qaytadi | pending |
| 16 | O'qituvchi "xabar yuborish"; ChromeOS bildirishnoma sozlamalari yoqilgan va yopiq | Bildirishnoma chiqadi (matn to'liq), popup'da oxirgi xabar; buyruq receipti `succeeded`; bildirishnomalar o'chiq bo'lsa natija qayd etiladi | pending |

## Natija

Hali to'ldirilmagan. `passed` faqat haqiqiy Chromebook'da ko'rilgandan keyin yoziladi.
