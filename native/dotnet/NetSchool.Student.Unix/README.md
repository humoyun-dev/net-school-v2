# B05 · Unix talaba oynasi

.NET 10 va Avalonia oynasi o‘quvchi sessiyasida mahalliy Go helper versiyasini, platforma xizmati holatini va helper’ning hubga yuborgan so‘nggi hisoboti natijasini ko‘rsatadi. Ilova helper’ni platformaga mos qat’iy yo‘ldan o‘quvchi huquqida ishga tushiradi. Yo‘llar [ADR 0027](../../../docs/adr/0027-unix-helper.md) bilan belgilangan.

| Platforma | Bajariladigan fayl |
| --- | --- |
| Linux | `/opt/netschool/helper/netschool-helper` |
| macOS | `/Library/NetSchool/helper/netschool-helper` |

Versiya va platforma xizmati oyna ochilganda bir marta tekshiriladi.

- O‘rnatilgan helper’ga `version` argumenti beriladi. Javobdagi versiya bajarilgan fayldan keladi. [Helper CLI](../../helper/cmd/netschool-helper/main.go)
- Linux’da `systemctl show` aynan `netschool-helper.service` holatini, macOS’da `launchctl print` aynan `system/uz.netschool.helper` holatini o‘qiydi. Oyna faol, faol emas, topilmadi, ruxsat berilmadi yoki xizmat boshqaruvchisi mavjud emas degan natijani ko‘rsatadi. Javob muddatidan oshsa yoki shakli tanilmasa, holat «noma’lum» qoladi.

Oyna ochilganda helper’ning `hub-status` buyrug‘i ham bajariladi. Har so‘rov tugaganidan 30 soniya o‘tib holat yana o‘qiladi. So‘rov muddati uch soniya. Oyna yopilganda kutish va davom etayotgan so‘rovlar bekor qilinadi.

Helper o‘qish paytida holat yozuvining yoshini tekshiradi. 75 soniyadan eski yozuv uchun `unknown` qaytaradi. Oynaga yozuv vaqti berilmaydi. Oyna ishlayotganida avvalgi so‘rov tugashidan keyingi natijagacha odatda ko‘pi bilan 33 soniya o‘tadi (30 soniya kutish va 3 soniya so‘rov muddati). Masalan, `online` aynan yozuvning 75-soniyasida qaytsa va yangi hisobot kelmasa, ko‘rsatkich taxminan 108-soniyagacha turishi mumkin. Bu hisob tizim uyquda yoki UI oqimi band bo‘lgan vaqtni qamramaydi. [Helper holatining amal qilish muddati](../../helper/internal/hubstatus/state.go)

| Helper javobi | Hub sozlamasi | Hubga ulanish |
| --- | --- | --- |
| `online` | yuklangan | so‘nggi hisobot qabul qilindi |
| `report_failed` | yuklangan | so‘nggi hisobot muvaffaqiyatsiz |
| `config_unavailable` | topilmadi yoki o‘qib bo‘lmadi | noma’lum |
| `unknown`, eski helper yoki o‘qish xatosi | noma’lum | noma’lum |

Har tanilgan javob aynan bitta LF bilan tugaydi. Nol bo‘lmagan chiqish kodi, stderr, ortiqcha bayt yoki muddatdan oshish ikkala holatni ham «noma’lum»ga qaytaradi. Natija oxirgi hisobotga tegishli. Muvaffaqiyatsizlik sababini, jumladan tarmoq uzilganini, undan aniqlab bo‘lmaydi. Ilova hubga o‘zi so‘rov yubormaydi va qurilma kaliti yoki enrollment fayllarini ochmaydi.

## Linux’da takrorlash

Repo ildizida .NET 10 SDK, Go 1.26, Xvfb, xauth, X11 kutubxonalari va tizim shrifti bilan oddiy foydalanuvchi sifatida bajaring. Quyidagi tekshiruv alohida virtual displey ochadi. Vaqtinchalik helper yo‘lini faqat sinov dasturi qabul qiladi.

```sh
(
  set -eu
  sinov_dir=$(mktemp -d)
  trap 'rm -rf "$sinov_dir"' EXIT
  (cd native/helper && go build -trimpath -o "$sinov_dir/netschool-helper" ./cmd/netschool-helper)
  tekshiruv=native/dotnet/NetSchool.Student.Unix/checks/StudentUnixCheck.csproj
  dotnet build "$tekshiruv" -c Release
  dotnet run --project "$tekshiruv" -c Release --no-build -- --portable
  xvfb-run -a dotnet run --project "$tekshiruv" -c Release --no-build -- --hub-window
  xvfb-run -a dotnet run --project "$tekshiruv" -c Release --no-build -- "$sinov_dir/netschool-helper" dev
)
```

`--portable` jarayon chegaralari, eski helper, noto‘g‘ri javob va bekor qilishni grafik sessiyasiz tekshiradi. `--hub-window` bitta Avalonia oynasida to‘rt holatni, so‘rov javobsiz qolganda eskirgan holat almashishini hamda oyna yopilganda jarayon tugashini tekshiradi. Ajratilgan paket laboratoriyasida `--installed-hub-window online` haqiqiy o‘rnatilgan helper’ning natijasini ayni oyna matni va platforma identifikatori bilan solishtiradi. `online` o‘rnida jadvaldagi to‘rt javobdan birini bering. Bu parametrlar faqat `StudentUnixCheck` dasturiga tegishli.

## Mac ARM64’da Aqua tekshiruvi

Mac’da grafik sessiyaga kirgan oddiy foydalanuvchi sifatida repo ildizidan bajaring. Docker Darwin ARM64 dasturlarini yig‘adi. Oxirgi buyruq Mac hostida haqiqiy Avalonia oynalarini ochadi. Har bir oyna kutilgan matn va mahalliy oyna identifikatorini olgach yopiladi. `--helper-io` parametri grafik sessiyasiz faqat versiyani tekshirish uchun ham mavjud.

```sh
(
  set -eu
  sinov_dir=$(mktemp -d /tmp/netschool-b05.XXXXXXXX)
  trap 'rm -rf "$sinov_dir"' EXIT
  mkdir -p "$sinov_dir/student"
  tar -C native/dotnet/NetSchool.Student.Unix --exclude=bin --exclude=obj -cf - . | tar -C "$sinov_dir/student" -xf -
  docker run --rm -v "$PWD/native/helper:/src:ro" -v "$sinov_dir:/out" -w /src \
    -e GOOS=darwin -e GOARCH=arm64 -e CGO_ENABLED=0 golang:1.26.12 \
    go build -mod=readonly -trimpath -o /out/netschool-helper ./cmd/netschool-helper
  docker run --rm -v "$sinov_dir:/work" -w /work/student mcr.microsoft.com/dotnet/sdk:10.0 \
    dotnet publish checks/StudentUnixCheck.csproj -c Release -r osx-arm64 --self-contained true -o /work/check
  "$sinov_dir/check/StudentUnixCheck" "$sinov_dir/netschool-helper" dev
)
```

## Sinov natijalari va paketlar

Linux ARM64’da oddiy foydalanuvchi ostidagi ajratilgan Xvfb sinovida bitta oyna to‘rtta hub holatini ko‘rsatdi. Javobsiz helper uch soniyada eski muvaffaqiyatni «noma’lum»ga almashtirdi. Navbatdagi so‘rov paytida oynani yopish bola jarayonni tugatdi va matn boshqa yangilanmadi. Qat’iy Linux yo‘liga faqat konteynerda ulangan haqiqiy Go helper yangi holat yozuvi bo‘lmaganda «noma’lum»ni qaytardi.

Linux ARM64’da X11/Xvfb oynasi Go helper versiyasini va to‘rtta xato holatini ko‘rsatdi. Ubuntu 24.04.5 ARM64’da Weston va XWayland birga ishlaganda beshta oyna sinovi o‘tdi. Alohida Weston sessiyasida XWayland va `DISPLAY` bo‘lmaganda `XOpenDisplay failed` chiqdi. Grafik sessiyada X11 yoki XWayland kerak. [Wayland sinovi](../../../scripts/migration/test-student-wayland.sh)

macOS 15.8.3 ARM64’da WindowServer ekrandagi 420 × 217 oynani qayd etdi. Beshta holatda ham Avalonia `NSWindow` ochdi. Vaqtinchalik helper fayli `b05-aqua.1` versiyasini berdi. Tizimda xizmat ro‘yxatdan o‘tmagani uchun `launchctl` javobidan «topilmadi» ko‘rindi. Kutilgan xizmat holatini tekshirish uchun versiyadan so‘ng uchinchi argument sifatida masalan `topilmadi` bering.

Apple Silicon’da Intel dasturini Rosetta 2 bilan sinash uchun yuqoridagi Go buyrug‘ida `GOARCH=amd64`, .NET buyrug‘ida `-r osx-x64` ni ishlating. X64 helper bilan besh NSWindow holati va xizmat holatiga oid 48 ta tekshiruv o‘tdi.

Linux DEB/RPM va macOS PKG laboratoriya paketlari alohida talaba oynasini o‘rnatadi. Joriy helper avvalgi yo‘lida ishlaydi. Platforma yo‘riqnomalarida Linux paketlarini o‘rnatish, yangilash va olib tashlash natijalari hamda Mac’da PKG ichidagi ilovani ochish sinovi bor. [Linux paketlari](../../../packaging/linux/student/README.md) · [macOS paketi](../../../packaging/macos/student/README.md)

Haqiqiy Linux ish stoli, Intel Mac, enrollment bilan ishlayotgan helper va dars amallari uchun platforma qabuli ochiq.

## Migratsiyadan keyingi vazifalar

D07 faqat shu B05 oynasini saqlaydi va Unix uchun yangi funksiya qo‘shmaydi. Ro‘yxat 2026-12-22 dagi koddan olingan: [Go helper](../../helper/), shu loyiha, [Companion](../../../apps/companion/) va hub. Haqiqiy Linux yoki macOS maktab kompyuterida bu vazifalarning hech biri qabul qilinmagan, shuning uchun capability matrix o‘zgarmaydi.

**Egasining qarori (2026-12-22): Electron Linux/macOS o‘quvchi kompyuterlaridan ham olib tashlanadi.** Electron olib tashlansa, Unix kompyuterga helper’ni o‘rnatish, uni ro‘yxatdan o‘tkazish va yangilash yo‘li qolmaydi (3-guruhning birinchi jadvali). Rejada Unix helper o‘zgarmaydi, Unix paketlari esa Electron bilan olib tashlanadi deyilgan. Hozirgi kodda ikkalasi birga ishlamaydi. Egasiga qo‘yilgan variantlar:

1. Unix qo‘llab-quvvatlanishi to‘xtatiladi.
2. Ro‘yxatdan o‘tkazish, paket va yangilash Electron’siz qayta qilinadi. Bu o‘zi heartbeat va capability hisobotini qaytarmaydi: kompyuter oflayn qoladi, dars buyruqlarini olmaydi va 3-guruhdagi dars vazifalarining hammasi baribir yo‘q.
3. Electron Companion faqat Unix uchun saqlanadi. [D rejasi](../../../docs/superpowers/plans/2026-12-21-d-bosqichi-dotnet-mijozlar.md)ning maqsadi Windows talaba kompyuterida Electron qoldirmaslik. Egasiga qo‘yilayotgan ziddiyat inventardagi qatorda: unga ko‘ra Unix paketlari ham Electron bilan olib tashlanadi. Bu variantda `apps/companion` va uning Unix paketlovchilarini saqlab, yuritish kerak.

Egasi 3-variantni (Electron’ni Unix’da saqlash) tanlamadi va yo‘qotishlarni qabul qildi: Unix’da yangi o‘rnatish va yangilash yo‘li qolmaydi, kompyuter panelda «o‘chiq» ko‘rinadi va dars buyruqlarini olmaydi. Electron’siz yangi yo‘l (2-variant) so‘ralmagan va rejada yo‘q. Laboratoriyalarda faqat Windows kompyuterlari bor (egasi, 2026-12-14). Olib tashlash H bosqichida, G natijalaridan keyin bajariladi.

### 1. Go helper orqali qoladi

Quyidagilar Companion’siz ishlaydi, agar kompyuter allaqachon ro‘yxatdan o‘tgan va helper o‘rnatilgan bo‘lsa. Asos: [ADR 0027](../../../docs/adr/0027-unix-helper.md), [0028](../../../docs/adr/0028-unix-software-restrictions.md), [0015](../../../docs/adr/0015-policy.md), [0021](../../../docs/adr/0021-self-update.md).

**Mavjud kompyuterni «faqat helper» holatiga o‘tkazishning tayyor yo‘li yo‘q.** Linux’da `netschool` paketini olib tashlash `helper uninstall`ni chaqiradi ([pack-linux.mjs](../../../apps/companion/scripts/pack-linux.mjs)), u esa `helper.key` va `device.json`ni o‘chiradi ([unix.go](../../helper/internal/install/unix.go)). Companion’siz `.nsu` rad etiladi. Demak, Companion fayllarini qo‘lda o‘chirmasdan o‘tib bo‘lmaydi; bu yo‘l sinalmagan. Linux’da qo‘lda o‘chirilgandan keyin ham paket o‘rnatilgan hisoblanadi va uni keyin olib tashlash `helper uninstall`ni baribir chaqiradi.

| Vazifa | Linux | macOS |
| --- | --- | --- |
| `lock-state` so‘rovi (har 5 s) | Siyosat versiyasi, dars web qoidasi, dastur amali, taqiqni vaqtincha olib turish va MeshAgent ishoralari. **Ekran bloklanmaydi**: klaviatura guard’i, bloklash siyosati, process guard va Ctrl+Alt+Del portlari bo‘sh | Linux bilan bir xil |
| Hubga helper holati | Versiya, xususiyatlar, MeshAgent, mahalliy hisoblar ro‘yxati, majburlash komponentlari `off`. Hisobni o‘zgartirish amallari yo‘q | Linux bilan bir xil |
| Brauzer siyosati va web bloklash (`browser.*`, `web.blocked`, `web.lesson`) | Chrome va Edge’ning boshqariladigan JSON fayllari. `browser.onlyManaged` `unsupported` | Managed Preferences plist. Begona (MDM) plist ustiga yozilmaydi. `browser.onlyManaged` `unsupported` |
| OS qoidalari | `os.standardUser` (faqat tekshiradi), `os.blockAppInstall` (polkit 0.106+), `os.lockWallpaper` (faqat GNOME) | `unsupported/mdm_required` |
| Dasturlar (P2g) | `.deb`/`.rpm` o‘rnatish va olib tashlash | `.pkg` o‘rnatish (Developer ID Installer imzosi bilan). Olib tashlash yo‘q |
| Yangilanish (`update`) | Kod bor va faqat yangilash kaliti bilan yig‘ilgan relizda e’lon qilinadi. **Lekin paketi Companion daraxtidan yig‘iladi** (3-guruh) | Linux bilan bir xil |
| MeshAgent kuzatuvi va qayta ishga tushirish | `meshagent.service` | `system/meshagent` |
| B05 oynasi uchun holat (`hub-status`) | Bor | Bor |

Masofaviy ekran va quvvat amallari MeshCentral hamda MeshAgent orqali yuradi. Ular ro‘yxatdan o‘tgan va bog‘langan qurilmada Companion’ga bog‘liq emas.

### 2. B05 .NET oynasi

Faqat ko‘rsatadi: helper versiyasi, `systemctl` yoki `launchctl` bergan xizmat holati, hub sozlamasi va helper’ning so‘nggi hisoboti. Hubga o‘zi ulanmaydi, tugmasi va avtostarti yo‘q, matni faqat o‘zbekcha. Linux’da X11 yoki XWayland kerak.

### 3. Electron Companion bilan birga yo‘qoladi (egasi qabul qilgan, 2026-12-22)

O‘rnatish va xizmat ko‘rsatish:

| Imkoniyat | Companion’siz nima bo‘ladi |
| --- | --- |
| Ro‘yxatdan o‘tkazish (`sudo /opt/netschool/enroll`, macOS’da `sudo /Library/NetSchool/enroll`) | Electron Node sifatida `enroll.mjs`ni ishga tushiradi. `/enrollments/claim` so‘rovini faqat u yuboradi, helper’da faqat `helper-key` va `set-hub` bor. Yangi Unix kompyuterni ro‘yxatdan o‘tkazib ham, qayta ro‘yxatdan o‘tkazib ham bo‘lmaydi |
| `netschool` `.deb`/`.rpm`/`.pkg` | Helper’ni yetkazadigan yagona paket Companion paketlovchilari (`pack-linux`, `pack-mac`) bilan yig‘iladi. B05 paketlarida helper yo‘q. Linux’da paket olib tashlanganda `helper uninstall`ni ham shu paket chaqiradi |
| `netschool-helper install --companion-dir` | Katalogda Companion bajariladigan fayli bo‘lmasa, o‘rnatish rad etiladi |
| Helper’ni paneldan yangilash (`.nsu`) | To‘plam Companion daraxti va helper’dan yig‘iladi, o‘rnatuvchi ikkalasini almashtiradi. Companion’siz to‘plam yig‘ilmaydi va o‘rnatilmaydi |
| Yangilanishdan keyin qayta ishga tushish (`relaunch-watch`) va sessiyada avtostart | Kirishda o‘zi ochiladigan o‘quvchi dasturi qolmaydi |

Dars vazifalari:

- O‘qituvchi xabari (`message.show`) oynasi va uning tasdig‘i.
- Ekranni bloklash. Unix’da bloklashning yagona ta’siri Companion’ning barcha displeyni qoplaydigan yumshoq overlay’i.
- Yordam so‘rash va so‘rovni bekor qilish.
- Dars fayllari: o‘qituvchi materialini `Documents/NetSchool`ga qabul qilish va ishni topshirish.
- Ekran miniaturalari, darsda va darssiz admin kuzatuvida. Linux’da X11 (Wayland’da hozir ham `unsupported`), macOS’da Screen Recording ruxsati bilan.
- O‘qituvchi ekranini ko‘rish. Kodda OS cheklovi yo‘q, Linux va macOS’da ishlashi tekshirilmagan.
- O‘quvchi ekranini sinfga ko‘rsatish va uning belgisi. Kodda OS cheklovi yo‘q, ishlashi tekshirilmagan.
- Holat oynasi va tray belgisi: hubga ulanish holati, oxirgi aloqa, dars bor-yo‘qligi, «ekraningiz miniaturasi ko‘rilmoqda» ogohlantirishi (u faqat miniatura uchun). B05 oynasi bulardan faqat helper hisobotini ko‘rsatadi.
- O‘quvchi interfeysining ruscha va inglizcha tili.

Panel va hub tomonidagi oqibatlar:

- **Heartbeat.** Uni faqat Companion yuboradi, `lock-state` qurilmani onlayn qilmaydi. Panel va kampus hisoboti qurilmani oflayn ko‘rsatadi, dars buyruqlari unga yetmaydi (hamma nishon oflayn bo‘lsa, `device_offline`), ekranini sinfga ko‘rsatish ham `device_offline` qaytaradi.
- **Capability hisoboti.** Uni faqat Companion yuboradi (birinchisi ro‘yxatdan o‘tishda). Hubda so‘nggi hisobot eskirgan holda qoladi.
- **Extension uchun web qoidalari.** Companion ularni `web.sock` orqali brauzer extension’iga uzatadi. `web.sock` bo‘lmasa, native host `unavailable` yuboradi, extension uni e’tiborsiz qoldiradi ([background.ts](../../../extensions/browser/src/background.ts)) va saqlangan bazaviy ro‘yxatni qo‘llashda davom etadi ([state.ts](../../../extensions/browser/src/state.ts)). Shuning uchun avval Companion ishlagan, helper qoldirilgan va extension o‘rnatilgan kompyuterda panelda keyin blokdan chiqarilgan sayt bloklanganicha qoladi. Dars qoidasi muddati tugagach o‘chadi. Yangi bloklar helper’ning brauzer siyosati orqali qo‘llanishda davom etadi.
- **Qoldiqlar.** Konsolda foydalanuvchi bor paytda helper hisobotida `companion: restarting` qoladi. Helper `install`i yozgan LaunchAgent va XDG avtostart yozuvlari mavjud bo‘lmagan faylga ishora qiladi. Buning tizimdagi oqibati (masalan, `launchd` qayta urinishlari) tekshirilmagan.

### Yo‘qotish hisoblanmaydi

Companion bularni Unix’da hozir ham bermaydi: qattiq bloklash (klaviatura hook’i, process guard, Ctrl+Alt+Del), ekran yozuvi, oboi qo‘riqchisi va maktab oboi rasmi, `web.filter` capability’si, Ctrl+Alt+Y, xona tokeni (`nsk_`) bilan ro‘yxatdan o‘tish va bir qadamli `setup`.
