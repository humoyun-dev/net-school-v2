#!/bin/bash
# Linux builder ichida yangi publish katalogidan ikkala formatni yig‘adi.
set -euo pipefail
if [[ $# != 4 ]]; then
  echo "Foydalanish: build.sh UI_MANBA linux-arm64|linux-x64 X.Y.Z NATIJA" >&2
  exit 2
fi
src=$(realpath "$1")
rid=$2
version=$3
case $rid in
  linux-arm64) deb_arch=arm64; rpm_arch=aarch64 ;;
  linux-x64) deb_arch=amd64; rpm_arch=x86_64 ;;
  *) exit 2 ;;
esac
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
mkdir -p "$4"
out=$(realpath "$4")
recipe=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p src root/opt root/usr/bin root/usr/share/applications packages
tar -C "$src" --exclude=bin --exclude=obj -cf - . | tar -C src -xf -
app=root/opt/netschool-student
dotnet publish src/NetSchool.Student.Unix.csproj -c Release -r "$rid" --self-contained true \
  -p:Version="$version" -p:DebugType=None -p:DebugSymbols=false \
  -p:CustomAfterMicrosoftCommonTargets="$recipe/StudentLinux.targets" -o "$app" --nologo
chmod -R a=rX,u+w "$app"
install -m 644 "$recipe/netschool-student.desktop" root/usr/share/applications/
ln -s /opt/netschool-student/NetSchool.Student.Unix root/usr/bin/netschool-student
manifest="netschool-student_${version}_${deb_arch}.json"
python3 "$recipe/payload.py" root "$rid" > "packages/$manifest"

mkdir -p root/DEBIAN
cat > root/DEBIAN/control <<EOF
Package: netschool-student
Version: $version
Architecture: $deb_arch
Maintainer: NetSchool <netschool@localhost>
Section: education
Priority: optional
Depends: libc6 (>= 2.34), libgcc-s1, libstdc++6, zlib1g, libicu74 | libicu72 | libicu76, libssl3t64 | libssl3, libgssapi-krb5-2, libfontconfig1, libx11-6, libice6, libsm6, libxext6, libxrender1, libxi6, libxfixes3, libxrandr2, libxcursor1, libgl1, libgtk-3-0t64 | libgtk-3-0, libvulkan1, fonts-dejavu-core | fonts-liberation
Description: NetSchool talaba oynasi
 Mavjud mahalliy yordamchi holatini foydalanuvchi sessiyasida ko‘rsatadi.
EOF
dpkg-deb --build --root-owner-group -Zgzip -z5 root "packages/netschool-student_${version}_${deb_arch}.deb"
# RPM tayyor .NET fayllarini strip qilmasligi va qo‘shimcha build-id yo‘llarini yaratmasligi kerak.
cat > student.spec <<EOF
Name: netschool-student
Version: $version
Release: 1
Summary: NetSchool talaba oynasi
License: Proprietary
AutoReqProv: no
Requires: glibc >= 2.34, libgcc, libstdc++, libicu, openssl-libs, krb5-libs, libz.so.1()(64bit), fontconfig, libX11, libICE, libSM, libXext, libXrender, libXi, libXfixes, libXrandr, libXcursor, libGL.so.1()(64bit), gtk3, vulkan-loader, dejavu-sans-fonts
%global debug_package %{nil}
%global _build_id_links none
%global __os_install_post %{nil}
%description
Mavjud mahalliy yordamchi holatini foydalanuvchi sessiyasida ko‘rsatadi.
%install
mkdir -p %{buildroot}
cp -a "$work/root/opt" "$work/root/usr" %{buildroot}/
%files
%defattr(-,root,root,-)
/opt/netschool-student
/usr/bin/netschool-student
/usr/share/applications/netschool-student.desktop
EOF
rpmbuild -bb --target "$rpm_arch" --define "_topdir $work/rpm" --define "_rpmdir $work/packages" \
  --define '_rpmfilename %{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}.rpm' --define '_binary_payload w5.gzdio' student.spec
mv packages/* "$out/"
