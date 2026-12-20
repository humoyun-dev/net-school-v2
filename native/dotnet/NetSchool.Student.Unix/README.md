# B05 · Unix talaba oynasi

.NET 10 va Avalonia oynasi o‘quvchi sessiyasida mahalliy Go helper bajariladigan faylining versiyasini ko‘rsatadi. Oyna ochilganda quyidagi qat’iy yo‘llardan platformaga tegishlisiga faqat `version` argumentini beradi. Yo‘llar [ADR 0027](../../../docs/adr/0027-unix-helper.md) bilan belgilangan.

| Platforma | Bajariladigan fayl |
| --- | --- |
| Linux | `/opt/netschool/helper/netschool-helper` |
| macOS | `/Library/NetSchool/helper/netschool-helper` |

Oyna ochilganda ikkita mustaqil so‘rov bajariladi.

- O‘rnatilgan helper’ga `version` argumenti beriladi. Javobdagi versiya bajarilgan fayldan keladi. [Helper CLI](../../helper/cmd/netschool-helper/main.go)
- Linux’da `systemctl show` aynan `netschool-helper.service` holatini, macOS’da `launchctl print` aynan `system/uz.netschool.helper` holatini o‘qiydi. Oyna faol, faol emas, topilmadi, ruxsat berilmadi yoki xizmat boshqaruvchisi mavjud emas degan natijani ko‘rsatadi. Javob muddatidan oshsa yoki shakli tanilmasa, holat «noma’lum» qoladi.

Ikkala so‘rov o‘quvchi huquqida ishlaydi, chiqish hajmi cheklangan va har birining muddati uch soniya. Hub sozlamasi va ulanishi alohida tekshiruvni talab qiladi. Talaba oynasi qurilma kaliti yoki enrollment fayllarini ochmaydi.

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

Linux ARM64’da X11/Xvfb oynasi Go helper versiyasini va to‘rtta xato holatini ko‘rsatdi. Ubuntu 24.04.5 ARM64’da Weston va XWayland birga ishlaganda beshta oyna sinovi o‘tdi. Alohida Weston sessiyasida XWayland va `DISPLAY` bo‘lmaganda `XOpenDisplay failed` chiqdi. Grafik sessiyada X11 yoki XWayland kerak. [Wayland sinovi](../../../scripts/migration/test-student-wayland.sh)

macOS 15.8.3 ARM64’da WindowServer ekrandagi 420 × 217 oynani qayd etdi. Beshta holatda ham Avalonia `NSWindow` ochdi. Vaqtinchalik helper fayli `b05-aqua.1` versiyasini berdi. Tizimda xizmat ro‘yxatdan o‘tmagani uchun `launchctl` javobidan «topilmadi» ko‘rindi. Kutilgan xizmat holatini tekshirish uchun versiyadan so‘ng uchinchi argument sifatida masalan `topilmadi` bering.

Apple Silicon’da Intel dasturini Rosetta 2 bilan sinash uchun yuqoridagi Go buyrug‘ida `GOARCH=amd64`, .NET buyrug‘ida `-r osx-x64` ni ishlating. X64 helper bilan besh NSWindow holati va xizmat holatiga oid 48 ta tekshiruv o‘tdi.

Linux DEB/RPM va macOS PKG laboratoriya paketlari alohida talaba oynasini o‘rnatadi. Joriy helper avvalgi yo‘lida ishlaydi. Platforma yo‘riqnomalarida Linux paketlarini o‘rnatish, yangilash va olib tashlash natijalari hamda Mac’da PKG ichidagi ilovani ochish sinovi bor. [Linux paketlari](../../../packaging/linux/student/README.md) · [macOS paketi](../../../packaging/macos/student/README.md)

Haqiqiy Linux ish stoli, Intel Mac, enrollment bilan ishlayotgan helper va dars amallari uchun platforma qabuli ochiq.
