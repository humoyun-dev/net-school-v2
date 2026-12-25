# ADR 0030: dars ekran yozuvi (monitoring)

Sana: 2026-12-17 · Holat: qabul qilingan (egasi tekshiruvini kutmoqda) · Kontekst: spec §13 (screen recording), P2i · Dizayn: [screen-recording-design](../superpowers/specs/2026-12-17-screen-recording-design.md)

## Amaldagi qaror (2026-12-20, audit 22–24)

Yangi yozuv standart holatda o‘chiq. Hubda `RECORDINGS_ENABLED=true` bo‘lishi va darsni boshlayotgan vakolatli foydalanuvchi aynan shu dars uchun yozuvni belgilashi shart. Oldingi darslar ruxsatsiz hisoblanadi. Faol a’zoga imzolangan heartbeat orqali ko‘pi bilan 20 soniyalik ruxsat beriladi. Ruxsat darsning belgilangan yakunidan o‘tmaydi. Eski protokolga yozuv yo‘riqnomasi berilmaydi.

Companion har safar yangi ruxsat kutadi. Windows’da ekranning yuqori burchagidagi yozuv belgisi chizilib, ko‘ringach olish boshlanadi. Belgi yo‘qolsa, aloqa xatosi aniqlansa yoki ruxsat tugasa yozuvchi oyna darhol yopiladi. Renderer video treklarini to‘xtatib, oxirgi qisqa bo‘lakni spool’ga beradi. IPC javob bermasa asosiy jarayon 500 ms ichida oynani yopadi. Tugallangan bo‘lak darsdan keyin ham yuklanadi. Hub boshlanishidan oxirigacha bitta uzluksiz ruxsat, dars va qurilma a’zoligi bo‘lganini tekshiradi.

`RECORDINGS_DIR` arxiv joyini bildiradi. Yangi yozuv o‘chiq bo‘lsa ham avvalgi darsli va darssiz yozuvlarga administrator kirishi, audit, saqlash muddati va kvota ishlaydi. O‘chirilayotgan segment `deleting` holatida turadi. Disk xatosidan keyin hub yana urinadi. Keyingi qadamlar va eski oflayn klientlar cheklovi [o‘rnatish yo‘riqnomasida](../../infra/compose/README.md#dars-ekran-yozuvi-monitoring).

O‘rnatilgan Windows Companion ishga tushganda va har soatda eski mahalliy arxivni tekshiradi. Ro‘yxat ma’lumoti yo‘qolsa yoki kesh ochilmasa ham tozalash ishlaydi. Profil va unda qayd etilgan doimiy D: diskdagi arxivlar uchun chegara umumiy. Boshlanganiga yetti kundan oshgan bo‘laklar o‘chiriladi, so‘ng hajm 2 GiB dan oshsa, eng eskilaridan boshlab joy bo‘shatiladi. Bu ish yangi dars yozuvini boshlash uchun ruxsat bermaydi.

## Tarixiy qarorlar

Quyidagi yozuvlar avvalgi versiyalarning rivojlanishini hujjatlashtiradi. Joriy ruxsat, indikator va retention uchun yuqoridagi qaror amal qiladi.

### Dastlabki qaror

- **Standart o'chiq.** `RECORDINGS_DIR` o'rnatilmasa direktiva, endpoint'lar va panel sahifasi ma'lumoti yo'q. Compose'da `RECORDINGS_DIR` o'rnatilgan (qatorni olib tashlash o'chiradi).
- Hub yoqilgan bo'lsa, dars paytida har o'quvchi kompyuteridagi Companion ekranini ~60 s li WebM segmentlarga yozadi: VP8, 2 fps, eni 1280 px, ~250 kbps, **faqat video: ovoz ham, kamera ham yo'q**.
- Segment hub'ga yuboriladi: avval e'lon (declare), keyin imzolangan PUT; (dars, kompyuter, `seq`) bo'yicha idempotent.
- Hub segmentni `RECORDINGS_DIR` ostida fayl sifatida saqlaydi, metadata DB'da (`lesson_recordings`).
- Maktab admini segmentlarni panelning yangi **Yozuvlar** sahifasida (`/admin/recordings`) ko'radi. Sahifa faqat adminlar uchun yangi `recording.view` amali bilan himoyalangan; har yuklab olish auditlanadi (`recording.view`, faqat metadata).
- Retention (`RECORDINGS_RETENTION_DAYS`, 7 kun; 2026-12-20 gacha 14) va kvota (`RECORDINGS_QUOTA_BYTES`, 1 TiB; segment chegarasi `RECORDINGS_MAX_SEGMENT_BYTES`, 32 MiB) maintenance worker'da qo'llanadi.
- Kompyuter tomoni faqat Windows.

## Yondashuvlar

1. **Jonli thumbnail oqimini saqlash** — rad etildi: sifat past (kichik kadrlar, tarmoq uzilishida teshiklar), mavjud thumbnail yo'li "kadr hech qayerga yozilmaydi" qoidasiga qurilgan.
2. **LiveKit Egress** — rad etildi: P2a media serveri ixtiyoriy va standart o'chiq, har kompyuter hub'ga doimiy media oqimi yuborishi kerak bo'lardi (UDP/TURN sinalmagan), egress uchun alohida og'ir komponent.
3. **Kompyuter o'zi yozadi va yuklaydi (tanlandi)** — qo'shimcha komponent yo'q, hub faqat fayl qabul qiladi, tarmoq uzilsa segmentlar kompyuterda to'planadi, mavjud imzolangan hub so'rovlari va Companion yo'lidan foydalaniladi.
4. **MeshCentral sessiya yozuvi** — rad etildi: adapter qatlami MeshCentral ichki saqlashini o'qimaydi/yozmaydi, yozuv MeshCentral'ning o'z formatida va saqlashida bo'lardi, dars/kompyuter bilan bog'lash va retention nazorati yo'q.

## Media qoidasi

Baytlar faqat diskka yoziladi; DB, outbox va auditga **hech qachon** tushmaydi. DB'da faqat metadata (dars, kompyuter, `seq`, hajm, holat). Audit faqat admin ko'rganda yoziladi (`recording.view`, metadata). Bu "kadrlar DB, outbox va auditga yozilmaydi" qattiq qoidasini saqlaydi: fayl diskda, boshqa hech qayerda emas.

## "Ko'rinadigan belgi" chetlashuvi

Arxitektura spesifikatsiyasi avval yozuv uchun "ko'rinadigan holat" talab qilgan edi. **Egasi qaror qildi: o'quvchi ekranida hech qanday belgi bo'lmaydi.** Monitoring vakolatli, chunki kompyuterlar maktab/universitet mulki. Asos — bir martalik yozma foydalanish qoidasi yoki kirish xabari (o'quvchi va o'qituvchi qabul qiladi), har sessiyada ekrandagi indikator emas. Spesifikatsiyadagi gap shunga moslab yangilandi. Bu ADR 0020 dagi "Ekraningiz sinfga ko'rsatilmoqda" yozuvidan farqli qaror: u yerda ekran sinfga ochiladi, bu yerda faqat admin ko'radi. Yozuvni yoqishdan oldin yozma qoida e'lon qilinishi **tashkilot javobgarligi**; hub buni tekshirmaydi.

## Cheklovlar / Qoldiq risklar

- Diskka yozadigan bufer bilan hal qilindi (pastdagi qo'shimchaga qarang): logoff (profil saqlanib qolsa) va qayta ishga tushish spool'dagi tugallangan segmentlarni yo'qotmaydi, ular dars tugagandan keyin ham yuklanadi.
- **Dars muddatidan oldin tugatilsa yozuvning oxiri yo'qoladi.** Tugash paytida hali ochiq bo'lgan segment ichida tugashdan keyin olingan kadrlar bor, shuning uchun hub uni maxfiylik qoidasiga ko'ra qabul qilmaydi (`403`) va u PC'dan ham o'chadi (lab D09 da sintetik yozuvchi bilan ko'rilgan). 2026-12-23 dagi birinchi Windows sinovida 42 s lik dars shu sabab butunlay yo'qoldi (segment 60 s edi). Egasi qarori (2026-12-23): `segmentSeconds` 60 dan **10** ga tushirildi, yo'qotish endi kod bo'yicha ko'pi bilan ~10 s. Narxi: fayl, `declare`/`PUT` va ko'rish auditi yozuvlari ~6 barobar ko'p; 30 kompyuterda o'lchanmagan. To'liq yechim (mijozda kesish yoki tugash vaqtini qurilmaga yuborish) qilinmagan.
- Spool qoldig'i: PC'dagi 1 GiB spool chegarasidan oshadigan juda uzoq oflayn davrda eng eski segmentlar baribir tashlanadi.
- Spool o'quvchining foydalanuvchi profili ostida (`app.getPath('userData')`, har OS-foydalanuvchiga alohida). Logoff'da foydalanuvchi papkasini o'chiradigan profil (mandatory/temporary/roaming profil, ba'zi lab PC'lar) yuborilmagan yozuvni yo'qotadi: bunday PC'larda logoff'dan omon qolish kafolatlanmaydi. Rejalashtirilgan davomi: spool'ni kompyuter bo'yicha umumiy / SYSTEM egalik joyga (helper orqali) ko'chirish.
- Ekranni olish dars o'rtasida o'lsa (ekran qulfi, secure desktop, ekran o'lchami o'zgarishi, monitor uyqusi), yozuv to'xtaydi; Companion shu darsda har 30 s da qayta urinadi (pastdagi 2026-12-20 qo'shimchasi). Uzilish davri yozilmaydi.
- `seq` — epoch-soniya (int32): 2038 gacha yaroqli.
- Olish yashirin Electron oynasida ishlaydi; **haqiqiy Windows kompyuterida sinalmagan**: yashirin oynada MediaRecorder'ning sekinlashtirilishi, uchdan-uchga yuklash, haqiqiy track-end, HiDPI/ko'p monitor, ishga tushishda spool'ni tiklash.
- Kvota organizatsiyalar bo'yicha emas, global; ko'chirish faqat `ready` qatorlarni hisoblaydi (yuklanayotganlar oshishi ≤ `maxSegmentBytes` × kompyuterlar); ko'chirish faol darsning eng eski segmentini kesib tashlashi mumkin.
- WebM segmentlarida davomiylik/cue yo'q (har biri alohida qidirilmaydi); admin pleyeri ularni ketma-ket ulaydi.
- Shifrlash va alohida disk — deployment vazifasi ([compose README](../../infra/compose/README.md#dars-ekran-yozuvi-monitoring)); yozuv zaxiraga faqat shu volume zaxiralansa kiradi.
- Yangilash tartibi: avval hub, keyin kompyuterlar. Eski Companion yozmaydi.

## Qo'shimcha: diskka yozadigan bufer

Sana: 2026-12-17 · Dizayn: [recording-disk-buffer-design](../superpowers/specs/2026-12-17-recording-disk-buffer-design.md)

Yuqoridagi "kompyuterdagi bufer RAM'da" va "oxirgi segment tashlanadi" cheklovlari olib tashlandi.

- **Bufer diskda.** Companion har segmentni doimiy spool papkasiga (`userData/recordings-spool/`) yozadi: avval vaqtinchalik fayl, keyin rename, shuning uchun faqat tugallangan fayllar o'qiladi. `SpoolUploader` papkani eng eskisidan boshlab, darsdan mustaqil bo'shatadi va yangi fayllarni kuzatib turadi; dars tugashi, logoff yoki ilovani qayta ishga tushirish uni to'xtatmaydi (ishga tushganda spool tiklanadi) — profil logoff'da tozalanmasa. Hub yozuvni o'chirib qo'ysa (`409 capability_unavailable`) bo'laklar o'chirilmaydi, qayta uriniladi; o'qishdagi vaqtinchalik xatolar (EBUSY/EACCES/EIO) ham, faqat ENOENT dan tashqari, bo'lakni tashlamaydi.
- `ScreenRecorder.stop()` yuborilmagan yozuvni tashlamaydi va oxirgi to'liq bo'lmagan segmentni (~60 s gacha) ham yozib qo'yadi.
- **Disk chegarasi 1 GiB:** oshsa eng eski segmentlar o'chiriladi. Osilib qolgan yuklash `stop()` da to'xtatiladi, shuning uchun o'chirish/yopish bloklanmaydi.
- **Hub tomoni.** `declare` endi kompyuter a'zo bo'lgan har qanday dars uchun segment qabul qiladi, dars tugagan bo'lsa ham. Tekshiruv a'zolikka asoslangan (shu kompyuter va dars uchun `lesson_devices` qatori), shuning uchun kompyuter faqat o'zi qatnashgan darslarga yuklay oladi (xavfsizlik). Yozuvni olish baribir faqat faol darsda (direktiva); tugagan darsdan keyin yuklangan to'plam shu darsga bog'lanadi.
- Yangi hub env o'zgaruvchisi va migratsiya yo'q (`lesson_recordings`da `lessonId` allaqachon bor).

## Qo'shimcha: dars ichida qayta tiklash va holat panelda

Sana: 2026-12-20

- **Qayta tiklash.** Ekran olish ishga tushmasa yoki yozuv paytida uzilsa (Win+L, UAC oynasi, proyektor ekran o'lchamini o'zgartirishi), `ScreenRecorder` holati `unsupported` bo'ladi va 30 s dan keyin keyingi heartbeat'da shu darsning o'zida qayta urinadi (oldin faqat keyingi darsda). Yana xato bo'lsa yana 30 s kutadi; dars tugasa (`stop()`) holat tozalanadi.
- **Holat hubda.** Companion yozuv holatini mavjud capability hisobotida yuboradi (`PUT /api/v1/device/capabilities`, 30 s da tekshiriladi, faqat o'zgarganda yuboriladi): `classroom.recording` — `available` yoki `degraded` + `reason: capture_failed`. Kalit faqat yozuvchisi bor Companion'da (o'rnatilgan Windows ilovasi) bo'ladi. Heartbeat so'rovi o'zgarmadi, shuning uchun eski hub ham hisobotni qabul qiladi (kalit nomi sxemaga mos); yangilash tartibi o'zgarmaydi.
- **Panel.** Dars oynasidagi kompyuter plitkasida `degraded` bo'lsa "Yozuv to'xtadi" belgisi (izohda: ekran qulflangan bo'lishi mumkin, 30 s da qayta urinadi). Har holat o'zgarishi mavjud `device.capabilities_changed` auditiga tushadi.
- **Qoldiq:** belgi 30 s gacha kechikadi; yuklash holati (spool to'planib qolgani) panelda ko'rsatilmaydi, uni Yozuvlar sahifasidagi uzilishlar ko'rsatadi.

## Qo'shimcha: birinchi haqiqiy Windows sinovi

Sana: 2026-12-20 · [runbook](../poc/results/windows-x64-2026-12-20-recording-manual.md)

Haqiqiy Windows noutbukida topilgan va tuzatilgan uchta xato:

- **Ruxsat nomi.** Electron 45 `chromeMediaSource: 'desktop'` getUserMedia uchun `display-capture` ruxsatini so'raydi (`media` emas; haqiqiy Electron'da tekshirildi). Yozuv va o'quvchi taqdimoti sessiyalari faqat `media`ga ruxsat berardi, shuning uchun ekran olish har safar `NotAllowedError` bilan yiqilardi. Endi ikkalasi faqat `display-capture`ga ruxsat beradi (kamera va mikrofon rad).
- **Hub papkasi egasi.** API image'i `/var/lib/netschool/recordings`ni yaratmasdi, volume `root` egaligida ulanardi va har yuklash `EACCES` (500) bilan yiqilardi. Image endi papkani `node` egaligida yaratadi; mavjud volume bir marta `chown node:node` bilan tuzatiladi ([compose README](../../infra/compose/README.md#dars-ekran-yozuvi-monitoring)).
- **Panel pleyeri.** Panel CSP'da `media-src` yo'q edi, `default-src 'self'` `blob:` URL'ni bloklardi va hech bir bo'lak o'ynamasdi. Endi `media-src 'self' blob:`; pleyer `muted` (ovoz yo'q), avtomatik ijro bloklanmaydi.

Diagnostika: ekran olish xatosi qisqa kod bilan hubga boradi: `classroom.recording` `reason: capture_failed:<kod>` (masalan `gum_NotAllowedError`, `start_timeout`, `track_ended`); kod bo'lmagan matn `error` bo'ladi.

## Qo'shimcha: kompyuterdagi 7 kunlik nusxa va 720p

Sana: 2026-12-20 · Egasi qarori

- **Kompyuterda ham saqlanadi.** Hub qabul qilgan bo'lak spool'dan o'chirilmaydi, `recordings-archive` papkasiga ko'chadi: `%APPDATA%\netschool-companion\recordings-archive\` (Companion ishlayotgan Windows foydalanuvchisining papkasi). Har soatda va ishga tushganda 7 kundan eski bo'laklar o'chiriladi, jami 2 GiB dan oshsa eng eskilari ham o'chiriladi (taxminan haftasiga 0,5 GB). Fayllar WebM (VP8): Windows'ning "Kino va TV" ilovasi yoki brauzerda ochiladi. Hub rad etgan yoki spool chegarasida tashlangan bo'lak arxivga tushmaydi.
- **Tanlangan joy:** foydalanuvchi papkasi (egasi tanladi). O'quvchi o'z papkasidagi videoni ko'ra yoki o'chira oladi; hubdagi nusxa baribir qoladi. Boshqa Windows foydalanuvchisi uni ko'rmaydi (administratordan tashqari). Rad etilgan variant: faqat SYSTEM kira oladigan umumiy papka (helper orqali) — himoyaliroq, lekin ko'proq ish. **Risk:** domen va roaming profilli kompyuterlarda `AppData\Roaming` serverga sinxronlanadi (haftasiga ~0,5 GB): bunday joyda arxivni o'chirish yoki SYSTEM papkaga ko'chirish kerak bo'ladi.
- **Hub retention 7 kun** (`RECORDINGS_RETENTION_DAYS` standarti 14 dan 7 ga). `.env`da boshqa qiymat berilgan bo'lsa u ishlaydi.
- **720p.** Yozuv o'lchami nisbat saqlanib 1280×720 qutisiga sig'adi (`captureSize`): 16:9 → 1280×720, 16:10 → 1152×720, 4:3 → 960×720; kichik ekran kattalashtirilmaydi. Hubga ham shu fayl yuboriladi (alohida qayta kodlash yo'q). 2 fps va ~250 kbps chegarasi o'zgarmadi: haqiqiy ish stolida daqiqasiga ~185 KB.


## Qo'shimcha: doimiy yozuv, D: disk va aniqroq tasvir

Sana: 2026-12-20 · Egasi so'rovi ("dars boshlanmasa ham PC yonishi bilan yozilsin", "C: to'lgan, D:ga yozilsin", "720p emas, aniq emas"); egasi savolsiz bajarishni so'radi, quyidagi tanlovlar — bajaruvchining · Dizayn: [always-on-recording-design](../superpowers/specs/2026-12-20-always-on-recording-design.md)

- **Doimiy yozuv.** Hubda yozuv yoqilgan bo'lsa (`RECORDINGS_DIR`) dars bo'lmagan qurilmaga heartbeat yuqori darajadagi `recording` yo'riqnomasini beradi; Companion foydalanuvchi Windows'ga kirgan butun vaqt yozadi. Darsda yo'riqnoma `lesson.recording`da va bo'lak darsga bog'lanadi; darssiz bo'lak `lesson_id` NULL bilan faqat kompyuterga bog'lanadi (qisman noyob indeks `(device_id, seq) where lesson_id is null`). `declare`da `lessonId` ixtiyoriy: yo'q bo'lsa org/sayt qurilmadan olinadi. Alohida yoqish sozlamasi yo'q. Kirish ekrani (hali hech kim kirmagan) yozilmaydi: Companion foydalanuvchi sessiyasida ishlaydi.
- **Oflayn boshlash.** Oxirgi yo'riqnoma Companion keshida saqlanadi va ishga tushishda hub javobini kutmasdan yozuv boshlanadi (kabelni uzib kirish yozuvni to'xtatmaydi). Hub yozuvni o'chirsa (yo'riqnoma kelmasa) yoki qurilmani rad etsa (`rejected`) kesh tozalanadi va yozuv to'xtaydi; o'chirish kompyuterga keyingi ulanishda yetadi.
- **D: disk.** `GetDriveTypeW('D:\\')` doimiy disk bo'lsa spool, arxiv va yuklash temp'i `D:\NetSchool\yozuvlar\<foydalanuvchi>-<12 hex>` ostida; nom tasodifiy (boshqa o'quvchi oldindan yarata olmaydi), ruxsatlar har ishga tushishda `icacls /inheritance:r` bilan faqat shu foydalanuvchi, Administrators va SYSTEM'ga qo'yiladi; xato bo'lsa — avvalgidek profil (C:). Avvalgi C:'dagi bo'laklar D:'ga ko'chiriladi (nusxa + o'chirish). Qoldiq risk: papka egasi tekshirilmaydi (kod izohida).
- **Sifat.** O'lchov (Mac hub, 41 bo'lak): haqiqiy oqim ~19 kbit/s (cheklov 250), 1280×720, ~1 kadr/s — siqish emas, kichraytirish xiralashtirardi (1920×1080 ekran 1280×720 ga). Endi `maxWidth` 1920 (1080p qutisi), cheklov 600 kbit/s, ekran track'ida `contentHint = 'detail'`; kodek VP8 qoladi. Panel pleyeri ekran balandligining 85% gacha.
- **Panel.** Yozuvlar sahifasida "Ko'rinish: Darslar / Kompyuterlar": xona → kompyuter → sana → shu kunning barcha bo'laklari (`GET /api/v1/devices/:id/recordings?from&to`, ko'pi bilan 2 kun, `recording.view`). Darssiz bo'lakni yuklab olish ham auditlanadi (`lessonId: null`).
- **Hajm.** O'lchangan oqim bilan bir kompyuter ~5–10 MB/soat; 30 kompyuter, 8 soat — kuniga ~1–2,5 GB. Kvota (`RECORDINGS_QUOTA_BYTES`) va 7 kunlik retention odatda yetadi; harakatli ekran (video) ko'p bo'lsa oqim 600 kbit/s gacha (~270 MB/soat) o'sadi.
- **Huquqiy asos.** Foydalanish qoidasi dars tashqarisidagi kuzatuvni ham qamrashi kerak (tashkilot javobgarligi).
- **Haqiqiy Windows'da sinalmagan:** D: aniqlash va `icacls`, oflayn boshlash, 1080p va `contentHint` ta'siri, kirishdan keyin darssiz yozuv.

## Qo'shimcha: .NET mijozi (D bosqichi, D02 Task 7)

Sana: 2026-12-21 · Holat: lokal Mac'da tekshirilgan, fizik Windows qatori ochiq (D bosqichi runbook'i)

Yozuv Electron Companion'dan `NetSchoolStudent` xizmatiga va o'quvchi sessiyasidagi `NetSchool.Student.exe` ga ko'chdi. Hub shartnomasi o'zgarmadi (v1 `declare` + `PUT content`); yozuv faqat ruxsatli darsda (egasi qarori 2026-12-20, audit 22) va ko'rinadigan belgi bilan.

- **Ish taqsimoti.** UI (o'quvchi sessiyasi) belgini chizadi, ekranni oladi va xotirada MP4 bo'lagini yig'adi; SYSTEM xizmati bo'lakni quvurdan oladi, spool'ga yozadi va hubga yuklaydi. UI hubga ulanmaydi va diskka yozmaydi. Dars identifikatori, fayl nomi va yo'li UI dan kelmaydi: xizmat bo'lakni faqat o'zi ochgan sessiyaga, o'zi bergan darsga va sessiya vaqtiga mos bo'lsa, `ftyp` sarlavhasini tekshirib yozadi.
- **Tartib.** `recording` -> UI belgini chizadi va chizilganini `RenderConfirm` bilan tasdiqlaydi -> `recordingStarted` -> kadr olish. Har kadrdan oldin belgi ko'rinayotgani, kirish ish stoli `Default` ekani va ruxsat muddati tekshiriladi. Xizmat ruxsatni `min(expiresAt - hozir, leaseMs - o'tgan) - 500 ms` da to'xtatadi; UI muddatni o'z monoton soatida ham sanaydi: hub ruxsati ko'pi bilan 20 s, shuning uchun xizmat har heartbeat'da `recordingLease{gen,leaseMs}` bilan UI muddatini yangilaydi; yangilanish kelmasa (xizmat yoki quvur o'ldi) UI o'zi to'xtaydi.
- **Format.** WebM/VP8 uchun Windows'da o'rnatilgan kodlovchi yo'q, shuning uchun H.264/MP4: B02 `H264Encoder` (Media Foundation) + boshqariladigan `Mp4SegmentWriter` (progressiv `ftyp, moov, mdat`, har bo'lak SPS/PPS va IDR bilan boshlanadi, kadr vaqti haqiqiy olish vaqti). Kodlovchi faqat 1280x720/15 (3 Mbit/s) va 1920x1080/30 (6 Mbit/s) profillarini qabul qiladi: hubning `maxWidth` profilni tanlaydi (1920 va ekran >= 1920 bo'lsa 1080p), `fps` olish tezligi, `bitrateKbps` e'tiborga olinmaydi (kodlovchi o'rtacha bit tezligi E02 gacha o'zgarmaydi). Nisbat saqlanadi, bo'sh joy qora. Bo'lak `segmentSeconds` da yoki 24 MiB ga yetganda yopiladi (hub chegarasi 32 MiB).
- **Saqlash.** Spool SYSTEM va Administrators'niki: D: doimiy lokal NTFS bo'lsa `D:\NetSchool\yozuvlar\service\{spool,archive,upload-tmp}`, aks holda `%ProgramData%\NetSchool\service\recordings\...`. D: zanjiridagi biror daraja ishonchsiz bo'lsa (eski Companion `D:\NetSchool\yozuvlar` ni o'quvchi sifatida yaratgan) ildiz qayta egallanmaydi (ichida eski yozuvlar bor), ProgramData'ga o'tiladi va sabab jurnalga yoziladi; Task 18 o'rnatuvchisi ildizni qayta egallaydi. Spool 1 GiB, arxiv 7 kun / 2 GiB (Electron bilan bir xil).
- **Eski Companion arxivlari.** SYSTEM xizmati ularga tegmaydi: papkani o'quvchi boshqaradi (junction yoki object-manager havolasi), nom tekshiruvi esa faqat oxirgi komponentni qamraydi, shuning uchun SYSTEM yo'l orqali ixtiyoriy faylni o'chirishi, ochishi yoki ko'chirishi mumkin edi. Profildagi `recordings-{spool,archive}` ni o'quvchi sessiyasidagi UI o'quvchining o'z huquqi bilan tozalaydi (7 kun / 2 GiB, ishga tushganda va soatiga). Yuborilmagan eski `.webm` bo'laklar yuklanmaydi (qabul qilingan yo'qotish: o'quvchi dars, `seq` va vaqtni tanlab soxta bo'lak kirita olmasin). D: dagi eski papkalar Task 18 o'rnatuvchisi daraxtni qayta egallaguncha qoladi. Xizmatning o'z arxivi va spool'i alohida byudjetda.
- **D: ishonchi.** Zanjir (`D:\NetSchool\yozuvlar\service\...`) har yozish, arxivlash va tozalashdan oldin qayta tekshiriladi. Ildiz (`D:\`) DACL'i administrator/SYSTEM/TrustedInstaller bo'lmagan SID'ga ildizning o'ziga DELETE_CHILD, WRITE_DAC yoki WRITE_OWNER bersa (masalan, «Everyone: Full control») D: tanlanmaydi: o'quvchi `D:\NetSchool` ni qayta nomlab o'rniga junction qo'ya oladi. Fizik runbook'ga qo'shiladi.
- **Qora kadr.** Qulflangan seans, ekran saqlagich yoki himoyalangan oyna qora kadr beradi: bunday kadr yozilmaydi va miniatura sifatida yuborilmaydi. Faqat qora tekshiriladi (kanal <= 8): bir rangli, lekin qora bo'lmagan to'liq ekranli slayd haqiqiy kadr.
- **Hub qoldig'i (C bosqichi).** Hub MP4 baytlarini qabul qiladi (tur tekshirmaydi), lekin yuklab olish nomi `.webm` va panel pleyeri bo'laklarni ketma-ket ulaydi (WebM'da shunday ishlaydi; MP4 bo'laklarini ulab bo'lmaydi). Go hubda bo'lak turi magic baytlar bo'yicha (`ftyp` yoki EBML) aniqlanib, nom va `Content-Type` shunga qarab berilishi, panel esa MP4 bo'laklarini alohida ijro etishi kerak.

## Qo'shimcha: o'quvchiga yozuv ko'rsatilmaydi (.NET mijozi)

Sana: 2026-12-23 · Egasi qarori (birinchi haqiqiy Windows sinovidan keyin)

Birinchi fizik sinovda «Ekraningiz yozib olinmoqda» belgisi ekranda chiqqach, egasi o'quvchiga yozuv to'g'risida **hech qanday bildirish bo'lmasligini** so'radi — Electron davridagidek (u paytda o'quvchi uchun yozuv UI'si yo'q edi). Bu yuqoridagi «Ko'rinadigan belgi chetlashuvi» va dastlabki egasi pozitsiyasiga (foydalanuvchi qoidasi / kirish ekrani ogohlantirishi) qaytish.

- **Suzuvchi belgi olib tashlandi.** `NetSchool.Student.Windows` da yozuv uchun `RecordingIndicator` o'rniga ko'rinmas `NullRecordingIndicator` ulandi (`Program.cs`). Kadr olish endi belgi chizilishiga bog'lanmaydi (`RecordingCapture` dagi `IsShownNow`/`ShowAsync` gate no-op bo'ladi).
- **Holat oynasidagi yozuv qatori olib tashlandi** (`StatusWindow`): o'quvchi Ctrl+Alt+Y panelida ham yozuv holatini ko'rmaydi.
- **O'zgarmaydi:** dars ruxsati + ijara (lease) baribir shart; hub `classroom.recording` holati, admin «Yozuvlar» sahifasi va audit izlari o'zgarmaydi; «Ekraningiz sinfga ko'rsatilmoqda» belgisi (ADR 0020) ko'rinadigan qoladi.
- **Huquqiy asos:** o'quvchi monitoring haqida foydalanish qoidasi orqali ogohlantiriladi — bu **tashkilot javobgarligi**, hub tekshirmaydi.

## Qo'shimcha: kompyuterda ham bitta yaxlit video (.NET mijozi)

Sana: 2026-12-24 · Egasi qarori ("PC'ning o'zida ham, hubda ham 1 ta fayl", bo'lak-bo'lak yozuv hech qayerda bo'lmasin, sifat o'zgarmasin) · Holat: Mac'da tekshirilgan, fizik Windows qatori ochiq ([7.11](../poc/migration-d-windows.md))

- **Natija.** Kompyuterdagi arxivda har dars uchun bitta `<sana>_<soat-daqiqa>_dars_<id>.mp4`, darssiz (imtihon) yozuvda har kun uchun bitta `<sana>_imtihon.mp4` (kompyuterning mahalliy vaqti). Bo'laklar faqat spool'da, hub qabul qilguncha turadi (hub shartnomasi o'zgarmadi); hub rad etgan bo'lak avvalgidek kompyuterda ham qolmaydi.
- **Qanday.** Hub bo'lakni qabul qilgach uning namuna baytlari video oxiriga o'zgarishsiz qo'shiladi va indeks (`moov`) qayta yoziladi (`RecordingVideo`). Qayta kodlash yo'q. Tartib buzilmaydi: yuklovchi eng eskidan birma-bir yuboradi va vaqtinchalik xatoda o'sha bo'lakda to'xtab turadi. O'lchov: sinov kompyuterining 239 haqiqiy bo'lagi 3 ta videoga birlashdi, dekodlangan har bir kadr hubdagi `ffmpeg concat` natijasi bilan bir xil. Eski versiyadan qolgan bo'laklar birinchi tozalashda birlashadi.
- **Tok uzilishi.** Eski `moov` ning nusxasi avval `upload-tmp` ga yoziladi. Yozish yarim qolsa video o'sha holatga qaytariladi va bo'lak qaytadan qo'shiladi; bo'lak video diskka tushgandan keyingina o'chiriladi. Disk to'lib qolsa ham eski indeks joyiga qaytariladi, video ochiladigan holda qoladi.
- **Istisnolar.** Ekran formati kun o'rtasida o'zgarsa (720p/1080p) yoki video buzilgan bo'lsa davomi `_2` faylida: bitta trekdagi ikki format hamma pleyerda ochilmaydi. Video band bo'lsa (kimdir ko'ryapti) faqat shu videoning yangi bo'laklari arxivda kutadi va bo'shagach ulanadi.
- **Muddat va joy.** Video oxirgi lahzasidan 7 kun turadi. Hajm 15 GiB gacha (o'lchangan ~230 MB/soat, 7 kun × 8 soat ≈ 13 GB), diskda 10 GiB bo'sh qolishi uchun kamayadi, lekin 2 GiB dan kam emas; hajm uchun eng eski videodan boshlab o'chiriladi, eng yangi video esa faqat muddati bilan o'chadi. Eski Companion papkasi uchun 2 GiB o'zgarmadi.
- **Rad etilgan variantlar.** Fragmentli MP4 (faqat oxiriga qo'shish, nusxa kerak emas): Windows pleyerida davomiylik va surish tekshirilmagan, oddiy MP4 esa hubdagi video bilan bir xil turda. Kun oxirida birlashtirish: kun davomida bo'laklar ko'rinib turardi va kun oxirida katta fayl qayta yozilardi.
- **Ma'lum chegaralar.** Tok uzilishi va disk to'lishi Linux'da sinalgan, NTFS'da emas (7.11). Yozuv C: dan D: ga o'tgan bo'lsa ProgramData'da qolgan video va bo'laklar har soatda faqat muddat bo'yicha (7 kun) o'chiriladi; zanjirning har darajasi avval tekshiriladi, ishonchsiz bo'lsa hech narsaga tegilmaydi. Kadrsiz `.moov` indeks nusxasi u yerda qolishi mumkin. Bu Windows ACL'ida sinalmagan (7.12). U yerdagi yuborilmagan bo'laklar D: ga ko'chirilmaydi: yozuv C: ga qaytmasa hubga bormaydi. Teskari holatda (D: ishonchsiz bo'lib qolib, yozuv C: ga o'tgan) SYSTEM D: dagi eski arxivga tegmaydi: D: qayta ishonchli bo'lguncha u o'zi tozalanmaydi, kerak bo'lsa administrator o'chiradi. N−1 versiyaga qaytilsa u yaxlit videolarni tanimaydi: [E05](../poc/migration-e-release.md#e05--n1-ga-qaytish).

## Qo'shimcha: imtihon oynalari, bitta video va uning keshi

Sana: 2026-12-24 · To'liq kod ko'rigida topilgan kamchiliklar bo'yicha · Ikkala hub (Go va NestJS) bir xil ishlaydi

- **Imtihon yozuvi oynalari.** `device_recordings` endi oynalar ro'yxati: `enabled_at`, `disabled_at` (null — hozir yoqiq, kompyuterda bittadan ko'p emas). O'chirish oynani yopadi, o'chirib tashlamaydi. Darssiz bo'lak qaysidir oyna ichida **boshlangan** bo'lsa qabul qilinadi: o'chirish paytida ochiq turgan bo'lak ham, kompyuterda yuborilmay qolganlari ham keyin keladi. O'chirilgandan keyin boshlangan bo'lak rad etiladi. Avval qator o'chirilardi va shu bo'laklar yo'qolardi. Yoqiq kompyuterni qayta yoqish `enabled_at` ni surmaydi. Yopilgan oyna saqlash muddati tugagach tozalanadi, qurilma chiqarilsa (retire) oynasi yopiladi. Yoqish hubda yozuv o'chiq bo'lsa `capability_unavailable` beradi, o'chirish har doim ishlaydi.
- **Imtihon ro'yxatidagi `state`.** `recording` — oyna ochilgandan beri kelgan eng yangi bo'lakning oxiri 3 daqiqadan (`EXAM_CONFIRM_MS`) eski emas. `starting` — hali bo'lak yo'q, lekin yoqilganiga 3 daqiqa bo'lmagan. `silent` — yoqilgan, video kelmayapti. Avval panel yoqilgan va tarmoqda turgan har kompyuterni "yozilmoqda" derdi.
- **Kompyuter soati.** Mijozlar (.NET va Electron Companion) bo'lak vaqtini kompyuter soatida emas, hub soatida yozadi: farq har heartbeat'dagi ruxsatdan (`expiresAt` minus `leaseMs`) olinadi, oralig'i monoton soat bilan sanaladi. Shuning uchun yozuv paytida kompyuter soati surilsa ham bo'lak yo'qolmaydi, hub soati surilsa keyingi bo'laklar yangi vaqtda boradi. Avval soati 10–20 soniyadan ortiq oldinda yoki orqada bo'lgan kompyuterning videosi `403` bilan yo'qolardi. Zaxira sifatida hub 30 soniya (imzo oynasi) farqqa chidaydi: bo'lakning oxiri hub soatidan shuncha oldinda, imtihon bo'lagining boshi yoqilgan paytdan shuncha oldin bo'lishi mumkin. Kompyuterdagi arxiv muddati (7 kun) .NET mijozda hub va kompyuter soatining kichigi bilan sanaladi: sana xato oldinga ketsa yosh video o'chmaydi, orqada qolsa video kechroq o'chadi. Hub vaqti hali kelmagan bo'lsa birinchi ikki o'tishda (xizmat ishga tushganda va 10 daqiqadan keyin) muddat bo'yicha hech narsa o'chmaydi, keyin kompyuter soati ishlatiladi: hubga bir soatcha ulana olmagan va sanasi oldinga ketgan kompyuterda yosh video ham o'chishi mumkin. Electron Companion ham ruxsat qoldig'ini endi kompyuter soati bilan emas, hub hisoblagan `leaseMs` bilan sanaydi.
- **Birlashtirilgan video.** Birlashtirish uni ochgan so'rov bilan yashaydi: odam ketsa to'xtaydi, chegarasi 30 daqiqa (avval Go hubida 30 soniya edi va uzun kun ochilmasdi). Natija vaqtinchalik papkada (`netschool-merge`) saqlanadi: kalit — bo'laklar ro'yxatining xeshi, ko'pi bilan 4 fayl, oxirgi ishlatilganidan 1 soat keyin o'chadi, hub qayta ishga tushgach birinchi ochishda papka tozalanadi. Bir vaqtda bitta birlashtirish ketadi. Javob `Range` ni qo'llaydi (206, 416, `ETag`), shuning uchun videoni surish ishlaydi va yuklab olish qayta birlashtirmaydi. Ruxsat (`recording.view`) har so'rovda tekshiriladi, audit esa har keshlangan video va har administrator uchun bir marta yoziladi: surish so'rovlari auditni to'ldirmasin.
- **Kvota.** Endi faqat har daqiqadagi tozalash ushlaydi, yuklash arxivni har bo'lakda qayta sanamaydi: chegara bir daqiqalik yuklashga oshib turishi mumkin. Dars fayllarini tozalashdagi xato yozuvlar tozalashini to'xtatmaydi. Xona yozuvlari ro'yxatida bo'laklar yo'q, faqat kompyuterlar.
- **WebM WebM'ligicha qoladi.** Eski Companion bo'laklari qayta kodlanmasdan `.webm` ga birlashadi. Bir oraliqda ham WebM, ham MP4 bo'lsa hub `capability_unavailable` bilan rad etadi: ularni bitta faylga faqat qayta kodlab qo'shish mumkin. **Egasi hal qiladi** (qayta kodlash yoki ikkita video), ungacha yozuv hubda saqlanib turadi.
- **Imtihonda qayta yuklash va yangilanish.** Dars tugagandagi avtomatik qayta yuklash (hamma bosqichi) ochiq oynali kompyuterda darsdagidek bekor bo'ladi. NetSchool'ning `update` amali ham oyna yopilguncha kutadi, lekin keyingi partiyalarni to'smaydi ([ADR 0021](0021-self-update.md)). Administrator qo'lda bergan qayta yuklash bajariladi.
- **Sinalmagan:** haqiqiy Windows kompyuterda imtihon tugagach kech kelgan bo'laklar va hub diskida uzun kunlarni birlashtirish vaqti.

## Qo'shimcha: har dars va har imtihon alohida bitta video, alohida papka va bo'lim

Sana: 2026-12-25 · Egasi qarori ("dars tugamaguncha bitta fayl, yangi dars — yangi fayl, imtihonlar alohida saqlansin") · 2026-12-24 dagi "imtihon kuniga bitta video" qoidasini va paneldagi kunlik birlashgan ko'rinishni bekor qiladi · Holat: Mac'da tekshirilgan, fizik Windows qatori ochiq ([7.11](../poc/migration-d-windows.md))

- **Qoida.** Bitta dars — har kompyuter uchun bitta video. Bitta imtihon («Yozuvni boshlash»dan «To'xtatish»gacha) — har kompyuter uchun bitta video; o'chib yonsa yoki hisobdan chiqib kirsa ham o'sha fayl davom etadi. Dars yarim tundan o'tsa ham bitta, imtihon esa har kuni yangi video (oxirgi band). Dars va imtihon hech qachon bitta videoda aralashmaydi. Imtihon paytida yozuvli dars boshlansa, o'sha qism dars videosiga tushadi (dars ruxsati avvalgidek ustun).
- **Kompyuterda.** Arxiv ichida `darslar\<sana>\<soat-daqiqa>_dars_<id>.mp4` va `imtihonlar\<sana>\<soat-daqiqa-soniya>_imtihon.mp4` (kompyuterning mahalliy vaqti). Imtihon nomi u yoqilgan paytdan: hub ruxsatda `startedAt` (`device_recordings.enabled_at`) yuboradi, bo'lak nomida `exam-<ms>` bo'lib turadi. Eski hub uni yubormaydi, unda avvalgidek kuniga bitta `imtihon.mp4`. 0.9.14 gacha yozilgan papkasiz videolar ko'chirilmaydi: muddati (7 kun) bilan o'chadi. Muddat va hajm chegarasi hamma papkaga umumiy, bo'shagan sana papkasi o'chiriladi.
- **Hubda.** Hub avvalgidek kichik bo'laklarni saqlaydi, odamga esa doim bitta video beradi. `GET /devices/:id/recording.mp4` ga ixtiyoriy `lessonId` qo'shildi: berilsa faqat shu darsning, berilmasa faqat darssiz (imtihon) bo'laklari olinadi. Oraliq 31 kungacha (avval 2 kun edi); panel ko'pi bilan bir kunni so'raydi (oxirgi band). Birlashtirishdan oldin bo'sh joy tekshiriladi: tayyor videolardan keyin ham kamida 1 GiB qolmasa eski kesh o'chiriladi, baribir sig'masa video ochilmaydi (hub diski to'lib, baza to'xtab qolmasin). `GET /exam-recordings` javobida `exams`: har oyna, undagi kompyuterlar va birinchi/oxirgi lahzasi. Bir vaqtda yoqilgan kompyuterlar bitta imtihon hisoblanadi.
- **Panelda.** «Dars yozuvlari»: xona, dars, kompyuter, bitta video. «Imtihonlar»: yoqish/to'xtatish va o'sha yerda imtihon (uzog'i kunma-kun), kompyuter, bitta video. Butun kunni bitta videoga aralashtiradigan ko'rinish olib tashlandi.
- **Bo'linadigan holatlar o'zgarmadi:** ekran formati o'zgarsa yoki fayl buzilsa kompyuterda davomi `_2` faylida.
- **Imtihon bo'lagi ham 10 s** (avval 60 s). Tugamagan bo'lak faqat UI xotirasida turadi: kompyuter qayta yoqilsa yoki tok uzilsa, u yo'qoladi. 2026-12-25 dagi fizik sinovda imtihon yoqilgach laptop bir daqiqa ichida qayta yoqildi va undan oldingi qism hubga umuman kelmadi. Endi yo'qotish ko'pi bilan ~10 s (tayyor bo'lak spool'da, keyin yuklanadi). Narxi: imtihonda bo'laklar va yuklash so'rovlari 6 barobar ko'p, darsdagi bilan teng.
- **Uzoq imtihon har kuni alohida video** (egasi qarori, 2026-12-25: "Kunlik bo'l"). To'xtatilmagan imtihon yarim tunda (mahalliy vaqt) bo'linadi: kompyuterda `imtihonlar\<sana>\00-00-00_imtihon.mp4`, panelda har kun alohida qator. Sabab: o'lchangan oqim ~250 MB/soat, ya'ni 6 kun kuniga 8 soatdan ~12 GB, to'xtovsiz ~36 GB; bunday bitta fayl kompyuter diskini to'ldirardi (eng yangi video hajm uchun o'chirilmaydi) va hubda sekin ochilardi. Hub o'zgarmadi: panel har kunning oralig'ini so'raydi, kun chegarasi ko'rayotgan odamning mahalliy vaqtida. Yarim tundan o'tgan qisqa imtihon ham ikkiga bo'linadi. Kompyuter o'chiq turgan kun qatorda turadi, bosilsa "yozuv topilmadi" deydi. Hubdagi 7 kunlik muddat o'zgarmadi: undan eski kunlar o'chib boradi.

## Qo'shimcha: imtihon yozuvi hubsiz ham davom etadi

Sana: 2026-12-25 · Egasi qarori ("hub uzilsa ham agent video yozishda davom etsin, hub ulangach videoni hubga yuborsin") · Client 0.9.28 (.NET)

- **Nima o'zgardi.** Avval aloqa uzilsa imtihon yozuvi darhol yoki ko'pi bilan 20 s da to'xtardi: o'quvchi kabelni sug'ursa yozuv ham to'xtardi. Endi imtihon ijarasi "yoqiq" degan ma'noni bildiradi va uni agentning o'zi yangilab turadi (`Agent.HoldExamAsync`, muddat yarmida). Yuqoridagi "aloqa xatosi aniqlansa olish to'xtaydi" qoidasi endi faqat dars yozuviga tegishli: hub dars bo'lagini uzluksiz ruxsatsiz qabul qilmaydi. Dars va imtihon birga yoqiq bo'lsa uzilishda dars yopiladi va imtihon davom etadi.
- **Nima to'xtatadi.** Imtihon ijarasi yo'q muvaffaqiyatli heartbeat (admin o'chirdi), ketma-ket ikki `401` (qurilma ro'yxatdan chiqarilgan) yoki hub 7 kundan beri ko'rinmasligi. Oxirgisi olib ketilgan kompyuter cheksiz yozavermasligi uchun; hub 7 kundan eski bo'lakni odatda baribir olmaydi (`RECORDINGS_RETENTION_DAYS`).
- **Qayta yonish.** Holat `service` ning himoyalangan katalogidagi `exam-<qurilma id>.json` da: imtihon boshlangan payt, olish sozlamasi, hub va kompyuter soati farqi. Kompyuter hubsiz yonsa ham o'sha imtihon o'sha faylda davom etadi va bo'laklar hub vaqtida belgilanadi. Uzilish paytida kompyuter soati o'zgarsa farq faylda ham yangilanadi. O'chiq turganda o'zgargan bo'lsa farq xato bo'ladi: hub ulanguncha yozilgan bo'laklar rad etilishi va o'chishi mumkin.
- **Disk.** Yuborilmagan bo'laklar chegarasi 1 GiB (~4 soat) edi, eng eskisi o'chirilardi. Endi diskdagi joyga qarab 15 GiB gacha (~60 soat uzluksiz yozuv), 10 GiB bo'sh qoldiriladi; joy bo'lmasa ham 1 GiB. Yuborilmagan bo'lak yuborilgan arxivdan muhimroq: joy yetmasa soatlik tozalash arxivni qisqartiradi. Yuborilmagan bo'lak muddat bo'yicha o'chirilmaydi: ro'yxatdan chiqarilgan kompyuterda ham shu chegaragacha qolishi mumkin.
- **Oqibati.** Uzilish paytida o'chirilgan imtihonni kompyuter aloqa qaytgandagina biladi. O'chirilgandan keyin boshlangan bo'laklarni hub `403` bilan rad etadi va ular kompyuterdan ham o'chadi. Hub va shartnoma o'zgarmadi: u oyna ichida boshlangan bo'lakni keyin ham qabul qilardi.
- **Tekshirilgani:** `RecordingAgentChecks` (`ExamWithoutHub`, `ExamAfterRestart`). Windows'da kabel uzib sinalmagan (runbook 7.15). Eski Electron Companion'da bu yo'q.
