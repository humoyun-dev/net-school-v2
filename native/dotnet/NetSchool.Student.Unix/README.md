# B05 · Unix talaba oynasi

.NET 10 va Avalonia oynasi o‘quvchi sessiyasida mahalliy Go helper bajariladigan faylining versiyasini ko‘rsatadi. Oyna ochilganda quyidagi qat’iy yo‘llardan platformaga tegishlisiga faqat `version` argumentini beradi. Yo‘llar [ADR 0027](../../../docs/adr/0027-unix-helper.md) bilan belgilangan.

| Platforma | Bajariladigan fayl |
| --- | --- |
| Linux | `/opt/netschool/helper/netschool-helper` |
| macOS | `/Library/NetSchool/helper/netschool-helper` |

Muvaffaqiyatli javob o‘sha fayl ishlaganini va o‘zi bildirgan versiyani tasdiqlaydi. Xizmat ishlashi, hub sozlamasi va tarmoq aloqasi oynada «noma’lum» qoladi. [Helper CLI](../../helper/cmd/netschool-helper/main.go) versiyani build vaqtida yozilgan qiymatdan oladi. So‘rov o‘quvchi huquqida, qobiqsiz, bo‘sh muhit bilan bajariladi. Qurilma profili, kalitlar va hubga murojaat qilinmaydi. Javob muddati uch soniya. Kutilmagan chiqish va diagnostika matni o‘rniga oyna qisqa xato holatini ko‘rsatadi.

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
  xvfb-run -a dotnet run --project "$tekshiruv" -c Release --no-build -- "$sinov_dir/netschool-helper" dev
)
```

## Mac ARM64’da oynasiz tekshiruv

`StudentUnixCheck --helper-io` Avalonia ishga tushishidan oldin oynada ishlatiladigan `HelperVersion.ReadAsync` orqali versiyani so‘raydi. Javob kutilgan versiyaga teng bo‘lsa, tekshiruv 0 kodi bilan tugaydi. Repo ildizidan Docker bilan takrorlash mumkin. Faqat oxirgi buyruq tekshiruv dasturi va helper’ni Mac hostida ishga tushiradi.

```sh
(
  set -eu
  sinov_dir=$(mktemp -d /tmp/netschool-b05.XXXXXXXX)
  trap 'rm -rf "$sinov_dir"' EXIT
  cp -R native/dotnet/NetSchool.Student.Unix "$sinov_dir/student"
  docker run --rm -v "$PWD/native/helper:/src:ro" -v "$sinov_dir:/out" -w /src \
    -e GOOS=darwin -e GOARCH=arm64 -e CGO_ENABLED=0 golang:1.26 \
    go build -mod=readonly -trimpath -o /out/netschool-helper ./cmd/netschool-helper
  docker run --rm -v "$sinov_dir:/work" -w /work/student mcr.microsoft.com/dotnet/sdk:10.0 \
    dotnet publish checks/StudentUnixCheck.csproj -c Release -r osx-arm64 --self-contained true -o /work/check
  "$sinov_dir/check/StudentUnixCheck" --helper-io "$sinov_dir/netschool-helper" dev
)
```

## Tekshiruv chegarasi

Linux ARM64, Ubuntu 24.04 konteynerida Release yig‘ildi. Tarmoqdan uzilgan konteynerda X11/Xvfb oynasi yangi yig‘ilgan Go helper versiyasini (`b05-linux.2`) ko‘rsatdi. Fayl yo‘qligi, bajarish huquqi yo‘qligi, noto‘g‘ri javob va javob muddati tugashi ham oynada tekshirildi. Har safar xizmat, sozlama va ulanish holatlari noma’lum qoldi.

macOS 15.8.3 ARM64 hostida Docker’da yig‘ilgan mustaqil .NET 10 tekshiruv dasturi vaqtinchalik yo‘ldagi yangi Darwin ARM64 helper’dan `Versiya b05-darwin.2` javobini oldi va 0 kodi bilan tugadi. Bu dalil jarayonni ishga tushirish va uning javobini o‘qishni qamraydi.

Fizik Linux X11 va Wayland/XWayland sessiyalari, Linux x64 hamda macOS Intel va Apple Silicon’da Aqua oynasi hali qabul sinovidan o‘tmagan. systemd/launchd xizmati, displey ruxsatlari va dars funksiyalari uchun alohida platforma dalili kerak. DEB, RPM va PKG keyingi bosqichga tegishli.
