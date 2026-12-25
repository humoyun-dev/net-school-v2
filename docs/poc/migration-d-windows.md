# D bosqichi fizik runbook'i: yangi .NET mijozlari

Reja: [D bosqichi](../superpowers/plans/2026-12-21-d-bosqichi-dotnet-mijozlar.md), Task 20. Sessiyadagi o'rni: [E runbook, «S1»](migration-e-release.md#s1--qoshma-sessiya-tartibi), 2-qadam. Lokal natija: [D09](../superpowers/plans/2026-12-20-dotnet-go-migratsiya.md#d-yangi-mijozlar-birga-sinash-d09).

**Holat: hamma qator ochiq.** Hech biri haqiqiy uskunada bajarilmagan. Wine, portable va Mac'dagi e2e natijalari bu yerda natija emas va [capability matrix](capability-matrix.md)ga `passed` yozmaydi. Sinov vaqtini egasi aytadi.

## Kirish shartlari

- Windows x64 PC: Pro va Home; 13.5 uchun Education yoki Enterprise; 3010 va tok uzilishi uchun bir martalik toza VM yoki disk nusxasi olingan PC.
- Go helper va Electron Companion o'rnatilgan «eski» PC (o'tish sinovi), oldindan disk nusxasi bilan.
- Hub (maktab CA'si `hub-ca.pem` da), o'qituvchi PC, staging bazasi.
- Imzolangan N va N−1 (talaba va o'qituvchi). Paneldan o'rnatish `WinVerifyTrust` talab qiladi: E02 imzosi yoki shu PC ishonch omboridagi laboratoriya sertifikati.
- Ikkinchi monitor va proyektor, D: NTFS diski, rus tilidagi Windows, kamera (ekran kechikishi va xabar vaqti).
- **30 PC** deb belgilangan qatorlar S1 ning 1–3 PC'siga sig'maydi: ular 30 PC li sessiyada bajariladi.
- `ServiceCheck` va boshqa tekshiruv dasturlari sinov PC'siga win-x64 self-contained qilib yig'ib olinadi.

## Yozib borish

Har PC uchun [`templates/migration-protocol.md`](templates/migration-protocol.md) nusxasi `results/<sana>-d-<PC nomi>-manual.md` ga to'ldiriladi (reliz versiyalari, Windows nashri, qurilma ID si). «Natija» ustuniga `o'tdi`, `o'tmadi` yoki o'lchangan qiymat va bayonnoma fayli yoziladi. Bu qatorlar uchun alohida darvoza ID si yo'q. Jadvaldagi K va M raqamlari qator qaysi mezonga tegishliligini ko'rsatadi: mezonni faqat [`migration-criteria.md`](migration-criteria.md) dagi muhit va dalil yopadi (K01–K12, M13 — kampus), bu runbook hech birini yopmaydi.

Task 2 va Task 19 da fizik Windows qatori yo'q.

## Birinchi navbatda

Bulardan biri o'tmasa, unga bog'liq qolgan qatorlar bajarilmaydi.

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 18.1 | Go helper o'rnatilgan PC'da SYSTEM Go'ning xizmat DACL'i ostidagi `NetSchoolHelper` ni o'chirib qo'yadi (disable) va o'chiradi (delete) | Ikkalasi bajariladi. Bajarilmasa hech bir PC ko'chirilmaydi | — | ochiq |
| 15.1 | Brauzer siyosati kalitiga haqiqiy HKLM'da himoyalangan DACL qo'yiladi (`RegSetKeySecurity`) va qayta o'qib tekshiriladi | O'qilgan DACL mos; brauzer qoidalari `apply_failed` emas | — | ochiq |
| 16.1 | Xizmat MSI ustida `FileShare.Read` dastagini ushlab turganda `msiexec /i`, `/x` va `WinVerifyTrust` | O'rnatish va olib tashlash o'tadi; `unsigned` yoki `msi_N` xatosi yo'q | — | ochiq |
| 6.1 | Oddiy ish stolida talaba oynasi miniatura oladi (`OpenInputDesktop(DESKTOP_READOBJECTS)`) | Ish stoli nomi `Default`, panelda kadr chiqadi | — | ochiq |

## Profil, xizmat va quvur (Task 1, 3)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 1.1 | Xizmat maktab CA'si yozilgan `hub-ca.pem` bilan haqiqiy hubga ulanadi; keyin CA almashtiriladi | Ulanadi; CA almashgach holat `tls_error` | — | ochiq |
| 3.1 | SCM orqali start/stop; xizmatni boshqa hisob bilan ishga tushirish | SYSTEM ostida ishlaydi; boshqa hisobda kod 1 | — | ochiq |
| 3.2 | `sc.exe qc`, `sdshow`, `qfailure NetSchoolStudent` (MSI yozgan va xizmat o'zi qo'ygan) | DACL va recovery (1/1/5 s, 86400, non-crash) joyida; recovery bo'lmasa Event Log'da ogohlantirish | — | ochiq |
| 3.3 | Foydalanuvchi kirganda UI; UI ataylab osiltiriladi | UI kirgan sessiyaning `winsta0\default` ida `--pipe` bilan ochiladi; osilgan UI 15 s da qayta ochiladi | qayta ochilish vaqti, s | ochiq |
| 3.4 | Standart o'quvchi `taskkill /f /im NetSchool.Student.exe` | «Access denied» | — | ochiq |
| 3.5 | Administrator UI ni o'ldiradi | UI ≤ 3 s da qaytadi | qaytish vaqti ≤ 3 s | ochiq |
| 3.6 | Tez foydalanuvchi almashuvi | UI yangi sessiyaga o'tadi | — | ochiq |
| 3.7 | Xizmat to'xtatiladi va qulatiladi | UI va uning bola jarayonlari ham tugaydi (Job) | — | ochiq |
| 3.8 | Boshqa foydalanuvchi sessiya quvuriga ulanadi | Rad etiladi (DACL) | — | ochiq |
| 3.9 | NetSchool o'rnatilmagan toza PC (`NetSchoolHelper` xizmati, Electron Companion va NetSchool Student MSI yo'q, `%SystemRoot%\System32\AppLocker\MDM` bo'sh), jismoniy konsolda foydalanuvchi kirgan (RDP emas; Hyper-V «enhanced session» ham RDP sanaladi), `ServiceCheck` hamma o'qiy oladigan katalogda (masalan `C:\ns-check`). `ServiceCheck.exe --windows` ikki marta, ketma-ket: (a) ko'tarilgan administrator, shu sessiyada, boshqa ish qilinmay (skaner yangi jarayonlarni o'ldiradi); (b) SYSTEM: `psexec -s C:\ns-check\ServiceCheck.exe --windows` | Ikkalasi kod 0; har biri ikkinchisiga tegishli qismni sababi bilan `SKIP` deb yozadi. (a) yana ikki qator chiqaradi: «standart qoida bilan haqiqiy fayl» `SKIP` i (18.14 da sinaladi) va konsol tokeni haqidagi `--` qatori (bu o'qish ikkala yurishda ham sinalmaydi, 14.4 da). Wine'da `SKIP` bo'lgan DACL, `FILE_FLAG_FIRST_PIPE_INSTANCE` (xato 5), recovery va MeshWatch bandlari (a) da o'tadi; sessiyada ishga tushirish, muhit filtri va guard'ni konsol sessiyasiga ochish (b) da | — | ochiq |
| 3.10 | O'quvchi kirgan paytda xizmat qayta ishga tushadi, o'quvchi quvur nomini birinchi egallaydi (ADR 0014 qoldig'i) | UI ochilmaydi (ko'rinadigan nosozlik); soxta UI qabul qilinmaydi | — | ochiq |
| 3.11 | `%ProgramData%\NetSchool` haqiqiy NTFS ACL va junction bilan | Ishonchsiz yoki havola bo'lgan katalog ishonchli sanalmaydi | — | ochiq |
| 3.12 | Program Files'dagi Companion va Downloads'dagi nusxasi ishlab turgan holat | Program Files'dagisi .NET darvozasini yopadi, Downloads nusxasi yopmaydi | — | ochiq |
| 3.13 | SYSTEM xizmatida 15 daqiqalik bo'sh holat (B03 usuli) | CPU va RAM yozib olinadi | `B06.xizmat` | ochiq |

## Talaba oynasi (Task 4)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 4.1 | **30 PC**: o'qituvchi tugmani bosadi; hubdagi `succeeded` va kamerada matn | Hamma PC'da matn ko'rinadi va `succeeded` | p95 vaqt (K02 mashqi) | ochiq |
| 4.2 | Standart o'quvchi Ctrl+Alt+Y bosadi; tizim tili ru va uz | Holat oynasi ochiladi, matn tizim tilida to'g'ri | — | ochiq |
| 4.3 | O'quvchi yozayotganda va to'liq ekranli dastur ochiq paytda xabar keladi | Fokus olinmaydi; to'liq ekran ustida ko'rinish-ko'rinmasligi yoziladi (Companion fokus olardi) | — | ochiq |
| 4.4 | RDP sessiyasi va kompozitsiyasi o'chirilgan kompyuterda xabar | Chizilgani tasdiqlanadi (`DwmFlush`) va kvitansiya haqiqatga mos | — | ochiq |
| 4.5 | UI haqiqiy `NetSchoolStudent` quvuriga ulanadi; UI qayta ochiladi | Server PID SCM'dagi xizmatga mos (o'quvchi so'ray oladi); ≤ 15 s da qayta ulanadi | qayta ulanish ≤ 15 s | ochiq |
| 4.6 | O'quvchi jarayoni `Local\NetSchool.Student` mutexini oldindan egallaydi (mutex UI dan olib tashlangan) | UI baribir ochiladi va ulanadi | — | ochiq |
| 4.7 | Profil katalogi o'chiriladi, keyin buziladi | Ikkala holatda mos xato matni ko'rinadi | — | ochiq |

## Overlay (Task 5)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 5.1 | Overlay paytida ikkinchi monitor va proyektor ulanadi va uziladi | Har bir ekran qoplangan qoladi | — | ochiq |
| 5.2 | Overlay ostidagi dasturga yozish; haqiqiy Alt+F4 va Alt+Tab | Yozuv o'tmaydi; overlay yopilmaydi va Alt+Tab'da ko'rinmaydi | — | ochiq |
| 5.3 | Qattiq bloklash (Task 12) bilan birga Win+D va Win+Tab | Overlay ustda qoladi | — | ochiq |
| 5.4 | Task Manager'dan UI ga «End task» | UI qayta ochiladi va overlay qaytadi | — | ochiq |
| 5.5 | Overlay paytida xabar keladi va Ctrl+Alt+Y bosiladi (haqiqiy DWM) | Overlay qoplab turadi; holat oynasi uning ostida; xabar oynasining tartibi va fokus yoziladi | — | ochiq |
| 5.6 | 125 % va 150 % DPI, har monitorda har xil (DPI manifesti yo'q) | Overlay butun ekranni qoplaydi, matn o'qiladi | — | ochiq |
| 5.7 | Overlay paytida logoff va o'chirish | Overlay ularni to'smaydi | — | ochiq |
| 5.8 | Qulf paytida ochiq holat oynasi (har sekund qayta chiziladi) | Yordam tugmasi miltillamaydi va bosiladi | — | ochiq |
| 5.9 | Overlay paytida boshqa dasturning eng ustki (always-on-top) oynasi (Task 5 da kechiktirilgan band) | Overlay uni qoplaydimi, yoziladi; qoplamasa kamchilik | — | ochiq |

## Miniatura (Task 6)

6.1 «Birinchi navbatda» jadvalida.

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 6.2 | UAC secure desktop, Win+L, Ctrl+Alt+Del | Bo'sh yoki qora kadr yuborilmaydi | — | ochiq |
| 6.3 | 125 % va 150 % DPI | Kadr butun asosiy ekranni qoplaydi, tiniq | — | ochiq |
| 6.4 | Ikki monitor, layered oyna, DRM himoyali oyna | Faqat asosiy ekran; qolgani yoziladi | — | ochiq |
| 6.5 | 30 daqiqa, 1080p va 1440p, har 1 s; xizmat qayta ishga tushiriladi; **30 PC** dan hub yuki | Oqim tiklanadi; xotira o'sib bormaydi | olish vaqti, CPU, RAM, hub yuki | ochiq |

## Ekran yozuvi (Task 7)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 7.1 | Ruxsatli dars; 125/150 % DPI, ikki monitor, boshqa eng ustki oynalar | Video yoziladi va panelda ochiladi. O'quvchi ekranida, holat oynasida va xabarnomalarda yozuv haqida hech narsa ko'rinmaydi (egasi qarori 2026-12-23, [ADR 0030](../adr/0030-screen-recording.md)) | — | ochiq |
| 7.2 | Haqiqiy H.264 MFT (apparat va dasturiy), 10 s MP4; panelning «Dars yozuvlari» sahifasida ijro, surish va yuklab olish | Dars bitta video bo'lib ochiladi, istalgan joyiga suriladi, bo'laklar ulangan joyda to'xtamaydi va rasm buzilmaydi. Yuklab olingan nom ikkala hubda `.mp4` | bo'lak hajmi (maqsad ~600 kbit/s), kodlash kechikishi | ochiq |
| 7.3 | Yozuv paytida Win+L va UAC | Holat `degraded` (`capture_failed:desktop_secure`), 30 s da qayta tiklanadi | tiklanish ≤ 30 s | ochiq |
| 7.4 | Logoff va xizmat qayta ishga tushishi | Spool yo'qolmaydi, bo'laklar keyin yuklanadi | — | ochiq |
| 7.5 | Katta bo'lak (3–30 MB) sekin kompyuterda quvurdan o'tadi | 5 s chegarasida `pipe_closed` bo'lmaydi | o'tkazish vaqti, s | ochiq |
| 7.6 | Yozuv paytida hub aloqasi uziladi (20 s ruxsat) | Yozuv ruxsat tugashidan oldin to'xtaydi | to'xtash vaqti, s | ochiq |
| 7.7 | D: NTFS: `service\spool`, `archive`, `upload-tmp` | Faqat SYSTEM va Administrators; egalik va DACL haqiqiy | — | ochiq |
| 7.8 | D: yo'q, NTFS emas yoki ildizida o'quvchiga «Full control»; alohida: D: to'lgan | D: tanlanmaydi, `%ProgramData%` ga o'tiladi va sabab jurnalda; to'lgan D: dagi xatti-harakat yoziladi | — | ochiq |
| 7.9 | Eski Companion papkalari (profil va `D:\NetSchool\yozuvlar`), 7 kundan eski fayllar | SYSTEM xizmati ularga tegmaydi; profildagisini UI o'quvchi huquqi bilan tozalaydi (7 kun / 2 GiB, ADR 0030) | — | ochiq |
| 7.10 | O'qituvchi yozuvli darsni muddatidan oldin tugatadi | Hozirgi xatti-harakat: dars tugashidan keyin tugaydigan bo'lakni hub `403` bilan rad etadi va u PC'dan ham o'chadi (lab D09 da ko'rilgan). Yo'qolgan vaqt yoziladi | yo'qolgan yozuv, s (bo'lak 10 s, kutilgan ≤ ~10 s) | ochiq |
| 7.11 | Imtihon yozuvi yoqilgan, kamida 1 soat; o'rtasida 2 marta tok tugmasi bilan o'chirib yoqiladi. Keyin `archive\imtihonlar\<sana>\<soat>_imtihon.mp4` Windows'ning o'z pleyerida ochiladi (videoni boshqa papkaga nusxalab). To'xtatib qayta yoqiladi va yozuvli dars ham o'tkaziladi. Bir marta yozuv yarim tundan o'tkaziladi | Har imtihonga bitta video (yarim tundan keyingisi `<ertangi sana>\00-00-00_imtihon.mp4`), dars `darslar\<sana>\` da alohida, bo'lak fayllari yo'q; panelda ham shunday; ochiladi, oldinga/orqaga suriladi, uzilishdan oldingi qism joyida, sifat paneldagi bilan bir xil | hajmi, davomiyligi | ochiq |
| 7.12 | Yozuv D: da; `%ProgramData%\NetSchool\service\recordings\archive` da (hamma daraja faqat SYSTEM va Administrators'niki, merossiz) 8 kunlik va 1 kunlik `<sana>_imtihon.mp4` turibdi, hub ulangan; xizmat qayta ishga tushiriladi va 15 daqiqa kutiladi. Keyin shu `archive` ga meros yoqilib, 8 kunlik fayl qayta qo'yiladi, xizmat yana qayta ishga tushiriladi va yana 15 daqiqa kutiladi | Birinchisida 8 kunligi ~10 daqiqada o'chadi, 1 kunligi qoladi, jurnalda ogohlantirish yo'q. Ikkinchisida hech narsa o'chmaydi, jurnalda `recording: old disk prune failed` ikki marta (darhol va ~10 daqiqada) | — | ochiq |
| 7.13 | Imtihon yozuvi yoqilgan. PC soati 5 daqiqa oldinga suriladi, 2 daqiqadan keyin to'g'rilanadi. Keyin sana 30 kun oldinga qo'yilib xizmat qayta ishga tushiriladi va 15 daqiqa kutiladi, so'ng sana qaytariladi | Hubdagi video uzluksiz, `403` yo'q. Sana xato bo'lganda ham `archive` dagi oxirgi 7 kunlik videolar joyida | — | ochiq |
| 7.14 | Imtihon yozuvi yoqilgan; o'quvchi chiqib, qayta kiradi | Yozuv o'quvchi kirgach darhol davom etadi, keyingi heartbeat kutilmaydi | kirishdan birinchi bo'lakkacha, s | ochiq |
| 7.15 | Imtihon yozuvi yoqilgan. Tarmoq kabeli 5 daqiqaga uziladi; uzilganda Win+L bosib qaytiladi va kompyuter qayta yoqiladi. Kabel ulanadi. Keyin kabel yana uzilib, imtihon paneldan o'chiriladi va 2 daqiqadan keyin ulanadi | Uzilgan vaqt ham o'sha imtihonning bitta videosida (PC'da va hubda), faqat qulf va qayta yonish payti yo'q; o'chirilgandan keyingi qism hech qayerda qolmaydi | uzilish, videodagi teshik va yuborib bo'lish vaqti, s | ochiq |

## O'qituvchi WPF oynasi (Task 8)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 8.1 | O'qituvchi hisobi bilan lock va unlock | Talaba PC'lari bloklanadi va ochiladi; natija va «Qulf» ustuni to'g'ri | — | ochiq |
| 8.2 | Ro'yxatda bir nechta qator tanlanadi; ro'yxat yangilanadi | Tanlov va aylantirish joyi saqlanadi | — | ochiq |
| 8.3 | «Panelni brauzerda ochish» | Standart brauzer panelni ochadi | — | ochiq |
| 8.4 | Ilova ikkinchi marta ishga tushiriladi | Birinchi oyna oldinga chiqadi; ikkinchi jarayon ≤ 3 s da tugaydi | ≤ 3 s | ochiq |
| 8.5 | Ekran ulashish yoqiladi; keyin kuzatuv to'xtaydi | Sarlavha va vazifalar panelida belgi; to'xtaganda xabar | — | ochiq |

## Ekran namoyishi (Task 9)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 9.1 | Haqiqiy WGC, Media Foundation, `NetSchool.Media.exe` va hub; kamera bilan ([tartib](migration-display-latency.md)) | Ekrandan ekrangacha p95 ≤ 150 ms | p95 ms; `B06.video` (K04 mashqi) | ochiq |
| 9.2 | Ko'p monitor; eng sust PC; 1 → 30 (**30 PC**) | Namoyish hamma PC'da ochiladi; ko'rsatuv oynasi asosiy ekranda | birinchi kadr va kechikish | ochiq |
| 9.3 | O'quvchi taqdimoti ikki monitorli PC'da | Haqiqiy asosiy ekran olinadi (`MonitorFromPoint`, x64) | — | ochiq |
| 9.4 | Focus Assist yoqilgan va 125/150 % DPI; yozuv bilan birga | Belgilar ko'rinadi, ustma-ust emas, bosishni o'tkazadi | — | ochiq |
| 9.5 | Namoyish paytida Win+L, RDP, foydalanuvchi almashishi, UAC | Qulfda yopiladi va ochilgach qaytadi (`WTSSessionInfoEx` haqiqiy javobi) | — | ochiq |
| 9.6 | Talaba va o'qituvchi PC soati 5 s va 5 daqiqa orqada | Namoyish ochiladi | — | ochiq |
| 9.7 | Xususiy CA li hub: Setup CA ni tizim omboriga qo'shgandan keyin namoyish | Ochiladi (`Media.exe` tizim omborini ishlatadi) | — | ochiq |
| 9.8 | Belgilar ochiq paytda ko'rsatuv oynasi va overlay ochiladi, bosiladi (haqiqiy DWM) | Belgilar ustda qoladi; qayta ustga qo'yish (`SWP_NOOWNERZORDER` yo'q) yashirin ega va boshqa oynalarini siljitmaydi | — | ochiq |
| 9.9 | `WatchPipeCheck` ning Windows qismi (Wine'da H.264 dekoderi yo'q) | Kod 0 | — | ochiq |

## Qayta ulanish (Task 10)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 10.1 | Darsda 60 s tarmoq kabeli uziladi | Overlay faqat ijara davomida turadi; ulanish qaytgach holat ≤ 2 s da tiklanadi | tiklanish ≤ 2 s (K05 mashqi) | ochiq |
| 10.2 | Haqiqiy tarmoq hodisalari: NIC, Wi-Fi, VPN yoki Hyper-V adapterining uzilib-ulanishi | Har safar holat tiklanadi; so'rovlar bo'roni yo'q | tiklanish, s | ochiq |
| 10.3 | **30 PC** li xonada kommutator o'chirib yoqiladi | Hamma PC qaytadi | p95 (K05 mashqi) | ochiq |
| 10.4 | Hub boshqa IP'ga ko'chiriladi (`init.sh --move`), PC yoqiq qoladi; so'ng eski IP qaytariladi | PC hubni o'zi topadi, ro'yxatdan qayta o'tilmaydi; ekran namoyishi va miniatura ishlaydi; MeshAgent haqida alohida yoziladi | topilguncha, daqiqa | ochiq |

## Dars fayllari va topshiriqlar (Task 11)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 11.1 | Haqiqiy tugma va `OpenFileDialog` bilan topshiriq; `service\files`, `service\submissions` ACL'i | Fayl hubga yetadi; kataloglar faqat SYSTEM va Administrators uchun | — | ochiq |
| 11.2 | `Documents` OneDrive yoki Folder Redirection'da; material yuboriladi | Bitta nusxa saqlanadi va ochiladi | — | ochiq |
| 11.3 | Antivirus faylni ushlab turgan holat | Qayta uriniladi, fayl yo'qolmaydi | — | ochiq |
| 11.4 | A o'quvchi topshiriq yuboradi, darhol B kiradi (tez foydalanuvchi almashuvi), keyin A qaytadi | Fayl A darsiga yetadi; natija faqat A ga ko'rsatiladi, B ko'rmaydi va o'chirmaydi | — | ochiq |
| 11.5 | Hali nusxalanayotgan yoki yozilayotgan faylni topshirish | Yuborish paytida o'zgargan fayl topshirilmaydi; NTFS yozilgan vaqtni kechiktirsa bir xil hajmli o'zgarish sezilmasligi mumkin, yoziladi | — | ochiq |

## Kuchli bloklash (Task 12)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 12.1 | Standart o'quvchida Win, Alt+Tab, Ctrl+Shift+Esc | To'siladi; panelda daraja `hard` | — | ochiq |
| 12.2 | Bloklash paytida MeshAgent masofaviy kiritishi va Medium IL dagi `SendInput(Win)` | MeshAgent o'tadi; `SendInput` to'siladi | — | ochiq |
| 12.3 | Reyestr siyosati qo'yiladi va qaytariladi: boshqa foydalanuvchi va reboot bilan | Qiymatlar asl holiga qaytadi | — | ochiq |
| 12.4 | Guard sessiyada ochiladi; o'quvchi uni yopadi; administrator guard quvuriga (`D:P(A;;GA;;;SY)`) ulanadi; nom oldindan egallanadi | Guard SYSTEM ostida, yopilmaydi; SID tekshiruvi ikki tomonda; begona ulanish rad | — | ochiq |
| 12.5 | `helper` katalogining DACL'i va `BootId` hisoblagichi | DACL haqiqiy; har bootda hisoblagich o'zgaradi | — | ochiq |

## Process guard va Ctrl+Alt+Del (Task 13)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 13.1 | Talaba MSI si bilan o'rnatilgan PC'da SYSTEM xizmati bloklaydi; bloklash davomida yangi begona exe va `taskmgr` ochiladi, UI qulab qayta ochiladi | Baseline dasturlar yashaydi, begonalari o'ladi; UI, Media va guard omon | — | ochiq |
| 13.2 | Bloklash paytida Mesh Agent masofaviy ish stoli | Ishlaydi | — | ochiq |
| 13.3 | Bloklash paytida va ochilgandan keyin ish stoli (`dllhost`, `RuntimeBroker`, `LockApp` ham to'xtatiladi) | Explorer qaytadi, ko'k ekran yo'q, ish stoli sog' | — | ochiq |
| 13.4 | Bloklangan PC'ga kirish (logon grace) | Ish stoli normal ochiladi | — | ochiq |
| 13.5 | Education/Enterprise: Ctrl+Alt+Del va Win+L; bloklash paytida xizmat o'ldiriladi va qayta ishga tushadi | To'siladi, ochilgach qaytadi; qoldiq qaytariladi; `Get-WindowsOptionalFeature` 30 s ga sig'adi | ≤ 30 s | ochiq |
| 13.6 | Pro va Home | `sas_block` = `unsupported/edition` | — | ochiq |
| 13.7 | Kritik jarayon himoyasi (`ProcessBreakOnTermination` so'rovi) | Bu runbook uni qo'zg'ata olmaydi: bloklashdan oldingi jarayonlar (baseline) va ruxsat ro'yxati baribir o'ldirilmaydi, bloklashdan keyin kritik jarayon ochadigan yordamchi dastur esa yo'q (yozilmagan). Himoya Wine'da ham sinalmagan (so'rov qo'llanmaydi) | — | ochiq |
| 13.8 | `StartShell` | Explorer o'quvchi huquqi bilan ochiladi, xizmat huquqi bilan emas | — | ochiq |
| 13.9 | Bloklash paytida xizmat to'xtaydi va kompyuter o'chiriladi | Ctrl+Alt+Del qaytadi (yoki keyingi bootda jurnaldan) | — | ochiq |

## OS cheklovlari va oboi (Task 14)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 14.1 | Pro va Home: `Downloads` dagi installer; ruxsat berilgan imzoli dastur | Installer admin uchun ham bloklanadi; ruxsatlisi ochiladi | — | ochiq |
| 14.2 | SYSTEM sifatida MDM bridge (yozish, qayta o'qish, olib tashlash), `AppIDSvc` start turi, `Get-AppxPackage -AllUsers` | Hammasi ishlaydi | — | ochiq |
| 14.3 | Oboi o'ng tugma bilan o'zgartiriladi: standart va admin foydalanuvchi | ≤ 2 s da qaytadi; qulf ikkala hive'da; Sozlamalardagi fon sahifasi yopiq | qaytish ≤ 2 s | ochiq |
| 14.4 | Standart foydalanuvchi, UAC filtrlangan admin, domen hisobi (`standardUser` tekshiruvi) | Har biri to'g'ri baholanadi | — | ochiq |
| 14.5 | O'quvchi `%ProgramData%\NetSchool\wallpaper` ga yozadi | O'qiydi, yozolmaydi | — | ochiq |
| 14.6 | `applocker-restore` SYSTEM vazifasida; Go helper qoldirgan jurnallar bor PC | Siyosat qaytariladi; .NET Go jurnallarini o'qiydi | — | ochiq |

## Veb siyosati (Task 15)

15.1 «Birinchi navbatda» jadvalida.

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 15.2 | Chrome va Edge: baza taqiqi, dars allowlist'i, dars tugashi | Kengaytma majburan o'rnatiladi; taqiqlangan URL ochilmaydi; allowlist dars bilan olinadi | — | ochiq |
| 15.3 | Panelda qurilma imkoniyati | `web.filter: available` | — | ochiq |
| 15.4 | Native host: to'g'ridan-to'g'ri va `cmd.exe` orqali, 64 va 32-bit brauzer | Ulanadi; qaysi `cmd.exe` yo'li ishlatilgani yoziladi (`COMSPEC`, `SysWOW64` tarmog'i isbotlanmagan) | — | ochiq |
| 15.5 | Veb quvuri DACL'i haqiqiy Chrome bilan; quvur nomini egallash urinishi | Brauzer ulanadi; begona egallay olmaydi | — | ochiq |
| 15.6 | Interaktiv foydalanuvchi xizmat PID'ini so'raydi | Oladi (`ServiceSddl` dagi `IU`) | — | ochiq |

## Dasturlar, hisoblar, uyqu va MeshAgent (Task 16)

16.1 «Birinchi navbatda» jadvalida.

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 16.2 | Paneldan haqiqiy imzolangan MSI o'rnatiladi va olib tashlanadi | O'tadi; sertifikat barmoq izi hubning `publishers` qiymatiga mos | — | ochiq |
| 16.3 | Rus tilidagi Windows: hisob standartga o'tkaziladi va qaytariladi; ichki Administrator, oxirgi admin, domen a'zosi bor guruh | O'tkaziladi va qaytadi; ichki Administrator va oxirgi admin rad etiladi | — | ochiq |
| 16.4 | Bo'sh PC; `powercfg /requests` | So'rov ko'rinadi, PC uxlamaydi | — | ochiq |
| 16.5 | MeshAgent ataylab qotiriladi | Qayta ishga tushiriladi | tiklanish vaqti | ochiq |
| 16.6 | Go helper'dan o'tgan PC'da dastur va hisob amali | Go jurnallari o'qiladi, `packages` katalogi almashtiriladi | — | ochiq |
| 16.7 | Saqlanmagan hujjat ochiq (o'chirishni to'sadi); paneldan «O'chirish», keyin alohida «Qayta yuklash» | 60 s dan keyin bir marta majburan bajariladi, panelda «majburiy buyruq yuborildi» izohi; shu 60 s ichida MeshAgent qayta ulanmaydi (ulansa ADR 0010 qoidasi majburlashni o'tkazib yuboradi, natija «noma'lum») | — | ochiq |

## Ro'yxatdan o'tish va o'rnatish (Task 17)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 17.1 | Imzolangan `Setup.exe --token nsk_…`: GPO (SYSTEM) va masofaviy PowerShell; ikkinchi yurish; uzilgandan keyin qayta | Chiqish kodlari hujjatdagidek; qayta yurish xavfsiz | — | ochiq |
| 17.2 | Setup'dan keyin CA (`certutil -addstore -f Root`) va xizmat sozlamalari; o'quvchi xizmatni to'xtatadi | CA omborda; SYSTEM, avtomatik start, DACL, recovery joyida; o'quvchi to'xtata olmaydi | — | ochiq |
| 17.3 | MeshAgent `-fullinstall` | `Mesh Agent` xizmati ishlaydi va qurilmaga avtomatik bog'lanadi | — | ochiq |
| 17.4 | Olib tashlash (SYSTEM); boshqa foydalanuvchi chiqib ketgan holat | Bloklash siyosati, chiqqan foydalanuvchining oboi qulfi (`RegLoadKey`), Ctrl+Alt+Del, brauzer siyosati va AppLocker tozalanadi | — | ochiq |
| 17.5 | Olib tashlashda tiklash majburan yiqitiladi | 1603; mahsulot to'liq qaytadi, xizmat ishlaydi, natija fayli va hodisa yoziladi | — | ochiq |
| 17.6 | Major upgrade | Tiklash amali ishlamaydi | — | ochiq |
| 17.7 | Administrator `browser-restore` | Ishlaydi (`Access denied` yo'q) | — | ochiq |
| 17.8 | NetSchool o'rnatilmagan PC (`%SystemRoot%\System32\AppLocker\MDM` bo'sh), ko'tarilgan administrator: to'g'ri himoyalangan ildiz, deny-DACL li papka, standart foydalanuvchi oldindan yaratgan papka. Havola sinovi (`cmd`): `mkdir C:\ns-j\target\helper`, `echo x > C:\ns-j\target\helper\keep`, `mklink /J C:\ns-j\link C:\ns-j\target`, so'ng `ServiceCheck.exe --junction C:\ns-j` | To'g'ri ildiz saqlanadi, ishonchsizi chetga olinadi. `--junction` kod 0: havola ishonchsiz sanaladi, o'chirish qadamlari havola orqali `target\helper\keep` ga tegmaydi | — | ochiq |
| 17.9 | [Tiklash yo'riqnomasi](../handover/tiklash.md)dagi qayta ro'yxatdan o'tkazish (`Setup --force`, token muhit o'zgaruvchisida) | Qurilma qayta ulanadi; token buyruq qatorida va jurnalda yo'q | — | ochiq |
| 17.10 | `Setup.exe` administrator `cmd` da (`start /wait`), so'ng natijasi faylga yo'naltirilgan holda (`> log.txt 2>&1`); xato token bilan ham | Xabarlar shu oynada va faylda o'qiladi, chiqish kodi hujjatdagidek | — | ochiq |
| 17.11 | Toza PC: sozlama fayli va `hub-ca.pem` yonida Setup ikki marta bosib ochiladi (125% va 150% masshtabda ham) | Administrator so'rovi chiqadi, maydonlar to'ldirilgan, oxirida "Tayyor. Kompyuter hubga ulandi" | — | ochiq |
| 17.12 | O'rnatilgan PC'da Setup qayta ochiladi: yangi versiya, keyin D: dan C: ga va qaytib | Ulanish va videolar qoladi; yangi yozuv tanlangan diskka tushadi; papka Explorer'da ko'rinmaydi | — | ochiq |
| 17.13 | Go helper'li PC va faqat Electron turgan PC: avval eskirgan kod bilan, so'ng to'g'ri kod yoki saqlangan profil bilan | Eskirgan kodda hech narsa o'chmaydi (saqlangan ulanishi yaroqli Go helper'dan yangi xizmat keyin o'zi o'tishi mumkin); to'g'risida eskisi o'chadi, videolar qoladi | — | ochiq |
| 17.14 | `D:\NetSchool` ni eski Companion yaratgan (egasi o'quvchi), oynada D: tanlanadi | Papka qayta egallanadi yoki oynada aniq sabab chiqadi va yozuv C: da davom etadi | — | ochiq |
| 17.15 | Imtihon yozuvi yoqilganda Setup'da videolar diski almashtiriladi | Disk almashmaydi yoki imtihon baribir bitta yaxlit video bo'ladi (PC'da ham, hubda ham) | — | ochiq |
| 17.16 | Eski NetSchool'ni almashtirish kod ishlatilgach uziladi, so'ng boshqa xona kodi bilan qaytariladi | Qaysi xonaga ulangani yoziladi (hozir birinchi kodning xonasi qoladi) | — | ochiq |
| 17.17 | Hub qayta qurilgan, kompyuterda oldingi hubning kaliti va Mesh Agent'i qolgan; Setup oddiy ochiladi | Oyna hub tanimasligini aytadi va qayta ulashni o'zi belgilaydi; yangi koddan keyin Mesh Agent o'zi almashadi va bog'lanadi | — | ochiq |

## Yangilash va Go helper'dan o'tish (Task 18)

18.1 «Birinchi navbatda» jadvalida.

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 18.2 | Go + Electron PC'ga paneldan .NET o'rnatiladi; `Global\_MSIExecute` SYSTEM da ochiladi; `scripts/migration/legacy-scan.ps1` | Qurilma ID si saqlanadi; lock darhol ishlaydi; Electron va Go helper jarayoni ham, fayli ham yo'q | M13: `legacy-report.sql` da shu PC `legacy_none` | ochiq |
| 18.3 | Tarqatiladigan MSI: `sc.exe qc`, `qfailure`, `sdshow`; o'rnatish paytida start (Wine xizmatni hech ishga tushirmagan) | Jadval sozlamalari qo'llangan; xizmat ishga tushadi | — | ochiq |
| 18.4 | O'z-o'zini yangilash: PowerShell 5.1, Task Scheduler, ~9 KB `-EncodedCommand`; ataylab buzilgan reliz | Sog' reliz o'rnatiladi; buzilgani 3 daqiqada `rolled_back`, hamma fayl joyida | ≤ 3 daqiqa | ochiq |
| 18.5 | O'rnatish va tasdiqlash paytida tok uziladi; xizmat kaliti yetim qolgan holat | N−1 o'rnatiladi va fayllar to'liq; Installer nima talab qilgani yoziladi | — | ochiq |
| 18.6 | Brauzer ochiq holda yangilash 3010 beradi | Qayta yuklashdan keyin startup vazifasi fayl almashtirishlardan keyin davom etadi | — | ochiq |
| 18.7 | 3010 dan keyin tez ishga tushirish (fast startup) bilan o'chirib-yoqish, so'ng restart | O'chirib-yoqish qayta yuklash hisoblanmaydi; restart hisoblanadi. Faqat shunday o'chiriladigan PC cheksiz kutishi mumkin; 3010 paytida boot vaqti o'qilmasa ikki restart kerak bo'ladi (kuzatilsa yoziladi) | — | ochiq |
| 18.8 | Qaytarish (rollback) paytida 3010 | Restartgacha `rollback`, keyin `rolled_back` | — | ochiq |
| 18.9 | Soat oldinga va orqaga tuzatiladi; CMOS batareyasi o'lik PC; PowerShell 5.1 `"boot": null` rejani o'qiydi va yozadi | `LastBootUpTime` ga ta'siri yoziladi; yangilash va u bilan dastur amallari qulflanib qolsa, kamchilik | — | ochiq |
| 18.10 | Yangilash o'rtasida olib tashlash | Vazifa o'chadi, hech narsa qayta paydo bo'lmaydi | — | ochiq |
| 18.11 | Upgrade va rollback cheklovlar yoqilgan PC'da | Cheklovlar saqlanadi; tiklash amali ishlamaydi | — | ochiq |
| 18.12 | Takeover ACL'i (`TightenInPlace`) va D: qayta egalik. Ko'tarilgan administrator (`cmd`): `mkdir <k>\real <k>\outer`, `echo x > <k>\real\device.key`, `mklink /J <k>\link <k>\real`, `mklink /J <k>\outer\inner <k>\real`, `ServiceCheck.exe --tighten-link <k>`; `<k>` bir marta tizim diskida, bir marta D: yoki NTFS fleshkada. `ServiceCheck.exe --probe-msi <msi> <n>`: talaba MSI si, `<n>` — shu relizning `prepare.json` dagi `sequence` (reliz `--update-pubkey` bilan tayyorlangan) | DACL kutilgandek. `--tighten-link` kod 0: havola va ichida havola bor katalogga tegilmaydi, havola orqali manba olinmaydi; «boshqa hajm» bandi tizim diskida `SKIP`, D: da o'tadi. `--probe-msi` kod 0: MSI oilasi, mashina doirasi va tartib raqami mos | — | ochiq |
| 18.13 | Go PC'da interaktiv `Setup.exe` | Profil tekshiruvi takeover o'zgartirishidan oldin tugaydi (30 s) | ≤ 30 s | ochiq |
| 18.14 | N−1 manbasi: SYSTEM tayyorlagan Setup, panel va Go o'rnatgan manba; Installer paketni ushlab turgan holat; tayyorlangan USB NTFS fleshka | C: dagi manbalar qabul qilinadi (aks holda PC jimgina qaytish nuqtasisiz qoladi); fleshka rad etiladi | — | ochiq |
| 18.15 | `packaging/windows/student/check-windows.ps1` (hozir faqat parse qilingan). Talablar: bir martalik, domenga ulanmagan x64 virtual mashina (`Win32_ComputerSystem.Model`: `Virtual Machine`, `VMware Virtual Platform`, `VirtualBox`, `KVM`, `QEMU`, `Standard PC (…)` yoki `Parallels Virtual Platform`), PowerShell 7.2+ x64, administrator; NetSchool MSI qaydi, papkalari, yorliqlari va `NetSchoolStudent`, `NetSchoolHelper`, `Mesh Agent` xizmatlari yo'q; `<katalog>\previous` va `<katalog>\current` da `NetSchool-Student.msi` va `manifest.json` (relizlarning `staged\` katalogi, `current` versiyasi kattaroq). Repo ildizidan: `pwsh packaging\windows\student\check-windows.ps1 -Packages <katalog> -DisposableVM` | Kod 0 | — | ochiq |

## Birga sinov (Task 20, D09)

| № | Sinov sharti | Kutilgan natija | O'lchov (mezon) | Natija |
| --- | --- | --- | --- | --- |
| 20.1 | A xonasida 2 PC, B xonasida 1 PC: darsga kirish va chiqish, yordam, xabar, fayl, namoyish | Har biri o'z xonasida; dars tugagach overlay, miniatura, yozuv va namoyish to'xtaydi; qayta yetkazilgan buyruq takrorlanmaydi | boshqa xonaga buyruq 0, takror 0 (K11, K12 mashqi) | ochiq |
