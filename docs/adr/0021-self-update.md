# ADR 0021: NetSchool'ni markazdan yangilash

Sana: 2026-12-08 · Holat: qabul qilingan (egasi 2026-12-08'da "o'z imzo kaliti" yo'lini tanladi) · Kontekst: spec §13 ("signed update va rollback"), P2e, ADR 0014, ADR 0018

## Muammo

Har yangi versiya har kompyuterga qo'lda o'rnatilardi. Yangilanish SYSTEM huquqida ishlaydi, shuning uchun uni kim bera olishi muhim.

## Qaror

- **Reliz kaliti (Ed25519)** faqat reliz yig'iladigan kompyuterda (`~/.netschool/update-signing.key`). Ochiq kalit Helper ichiga yig'iladi va hub sozlamasida (`UPDATE_PUBLIC_KEY`). Hub yoki admin paroli egallansa ham begona kod o'rnatilmaydi.
- **Paket (`.nsu`):** imzolangan manifest (maqsad, versiya, tartib raqami, arxitektura, zip o'lchami va SHA-256) va zip. Tartib raqami kompyuterdagidan katta bo'lmasa rad: eski imzoli versiyani qayta tarqatib bo'lmaydi (qaytarish kerak bo'lsa eski kod yangi raqam bilan qayta imzolanadi).
- **Tarqatish** P2g mexanizmi bilan (partiyalar, natija, pauza); `update` amali faqat bosh administratorga. Darsdagi va *(2026-12-24)* imtihon yozuvi yoqiq kompyuterga berilmaydi: o'chirilguncha kutadi, tarqatishni to'xtatmaydi. Dars o'zi tugaydi, shuning uchun keyingi partiya uni kutadi. Imtihon qo'lda o'chiriladi: undagi kompyuterlar keyingi partiyani to'smaydi, faqat birinchi partiyada kamida bitta kompyuter natija berguncha kutiladi. Paketni olib bo'lgach darsga yoki imtihonga tushgan kompyuter ham o'rnatmaydi, uning kutish vaqti ham bo'shagach boshidan sanaladi. Faqat olganiga 15 daqiqa bo'lmagani allaqachon o'rnatayotgan bo'lishi mumkin: partiya uning natijasini kutadi.
- **Orqaga qaytarish:** o'rnatuvchi yangi Helper hub'dan javob olguncha eski nusxani saqlaydi; 3 daqiqada bo'lmasa qaytaradi. Natijani tirik qolgan Helper aytadi (`done` yoki `rolled_back`).

## Cheklovlar

- Faqat Windows x64. MeshAgent yangilanmaydi (spec: mustaqil ko'r-ko'rona auto-update yo'q).
- Birinchi marta qo'lda o'rnatiladi. Kalit yo'qolsa yoki almashtirilsa (eski kalit bilan o'tish relizi bo'lmasa) yana qo'lda.
- Dars boshlanishi bilan o'rnatish boshlanishi orasida kichik oyna qoladi.

## Sinov

2026-12-08, bitta noutbuk (Windows 11 Home, x64), hub'dan yuborilgan relizlar:

- **Yangilanish:** `296e52a-dirty` → `4a4a8e3.1796720987`, taxminan 30 soniyada `done`; Companion va MeshAgent ishlashda davom etdi.
- **Orqaga qaytarish:** ataylab buzilgan reliz (Helper dars holatini ololmaydi) o'rnatildi, 3 daqiqadan keyin eskisi o'zi qaytdi, natija `rolled_back`, Companion ishladi.

Sinalmagan: bir nechta kompyuterga partiyalab tarqatish, o'rnatish o'rtasida o'chib qolish, Pro/Education va ARM64.

## Qo'shimcha (2026-12-13): macOS va Linux

Dizayn: [unix-self-update-design](../superpowers/specs/2026-12-13-unix-self-update-design.md) · Reja: [unix-self-update](../superpowers/plans/2026-12-13-unix-self-update.md). Egasi Windows'dagi yo'lni (fayl almashtirish) tanladi; paket menejeri (`apt`/`dnf`/`installer`) orqali yangilash rad etildi: har relizda distributiv bo'yicha alohida paket, birinchi yangilashda qaytarish uchun eski paket yo'q, `postinst` helper'ni qayta ishga tushirganda paket menejeri yarim yo'lda o'ldirilishi mumkin.

- **Paket.** `node scripts/release.mjs build --os linux|darwin --arch x64|arm64`: shu relizdan qo'lda o'rnatiladigan `.deb`/`.rpm` yoki `.pkg` (versiya `0.0.<tartib raqami>`, helper kalit va tartib raqami bilan) va `netschool-<versiya>-<os>-<arch>.nsu`. Zip ichida Companion daraxti (Companion katalogiga nisbatan, Unix rejimlari bilan; macOS'da ad-hoc imzodan keyingi `.app`, havolalar havola yozuvi) va ildizda `netschool-helper`; `enroll` kirmaydi. Bitta Linux `.nsu` barcha distributivlarga mos. `pack-mac` havola maqsadini helper qoidasi bilan yig'ishda tekshiradi (Electron 45.2.1 darwin zip'i: 274 yozuv, 14 havola, hammasi qoidaga mos).
- **Ochish.** `update.Extract`: Unix rejimli yozuvda ijro biti bo'lsa `0755`, aks holda `0644` (setuid/setgid/sticky tashlanadi); havola maqsadi bo'sh, mutlaq, `\`, NUL yoki `..` elementli bo'lsa paket rad etiladi (`bad_package`); hech narsa havola orqali yozilmaydi. Rejimsiz (Windows) yozuvlar o'zgarmagan.
- **Mustaqil o'rnatuvchi.** Helper yangi helper'ning `install --companion-dir <dir> --confirm`ini Linux'da `systemd-run --unit netschool-update --collect --wait` (helper cgroup'idan tashqarida; unit'da `KillMode=mixed`: SIGTERM faqat helper'ga boradi, `--wait` mijozi unga qadar tirik turadi; `systemd-run` topilmasa amal `install_failed`), systemd'siz va macOS'da `Setsid` bilan ishga tushiradi va kutadi; xizmat qayta ishga tushganda helper o'ladi, o'rnatuvchi davom etadi.
- **`install --confirm` (Unix).** `*.new`ga nusxa, `rename` bilan almashtirish, eskilari `*.old`; Linux'da `chrome-sandbox` `4755`; xizmat qayta ishga tushadi (Linux `daemon-reload` + `restart`, macOS `bootout` + `bootstrap`), 3 daqiqa `update-alive` kutiladi; muvaffaqiyatda `CompanionDir.old` saqlanadi (eski Companion/Electron relauncher shu papkadan ishlayotgan bo'lishi mumkin; keyingi yangilash va `uninstall` tozalaydi); xatoda `*.old` qaytadi (yangi Companion daraxti `.new`ga chetga olinadi) va eski xizmat ishga tushadi (macOS: yangi `bootout` → `*.old` → eski `bootstrap`). Unit/plist fayllari qaytarilmaydi (yo'llari o'zgarmas).
- **Companion.** Unix'da uni sessiya ishga tushiradi, shuning uchun Companion har 60 s ilova papkasining inode'ini tekshiradi; papka almashgan bo'lsa Linux'da `app.relaunch()` + `exit`, macOS'da `exit` (LaunchAgent `KeepAlive` qayta ochadi).
- **Hub.** `features`da `update` endi har OS'da (`update.Own()` bo'lsa). `.nsu` arxitekturasi (`software_packages.arch`) saqlanadi; qurilma `architecture`i (`x64`→`amd64`, `arm64`) mos kelmasa rollout'ga kirmaydi (`arch_mismatch`): aralash Intel/Apple Silicon xonasida birinchi partiya xatosi pauza qilmasin.

Qoldiq risklar:

- Haqiqiy Mac/Linux kompyuterda sinalmagan (Go testlari soxta `systemctl`/`launchctl` bilan; runbook qatorlari `pending`). Ayniqsa: macOS'da `Setsid` bilan ishga tushgan o'rnatuvchi helper job'i `bootout` qilinganda omon qolishi (launchd job process group'ini o'ldiradi deb hisoblangan) va `systemd-run` `StandardOutput=append:` logi.
- Paket menejeri bazasi (`dpkg -l`, `rpm -q`, `pkgutil`) dastlab o'rnatilgan versiyani ko'rsatadi; paketni olib tashlash ishlaydi, lekin faqat yangilash qo'shgan fayllar `/opt/netschool/companion`da qolishi mumkin.
- Ad-hoc imzo har relizda o'zgaradi: macOS yangilashdan keyin Screen Recording ruxsatini qayta so'rashi mumkin ([ADR 0029](0029-unix-packages.md)).
- Migratsiya: `0040_fancy_marrow` (`software_packages.arch`; merge paytida boshqa PR'lar bilan to'qnashmasligi uchun qayta yaratilgan).
