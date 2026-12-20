#!/bin/bash
# Faqat tashlab yuboriladigan test konteyneri. Ikkala versiya ham nativ UI paketi.
set -euo pipefail
[[ -f /.dockerenv && $(id -u) == 0 && ( $# == 4 || $# == 5 ) ]] || exit 2
format=$1
rid=$2
old=$3
new=$4
hub_check=${5:-}
[[ -z $hub_check || $hub_check == --hub-status ]]
case $rid in
  linux-arm64) deb_arch=arm64; rpm_arch=aarch64 ;;
  linux-x64) deb_arch=amd64; rpm_arch=x86_64 ;;
  *) exit 2 ;;
esac
[[ $old != "$new" && ! -e /opt/netschool && ! -e /opt/netschool-student && ! -e /var/lib/netschool ]]
name=netschool-student
helper=/opt/netschool/helper/netschool-helper
install -D -m 755 /fixture/netschool-helper "$helper"
mkdir -p /opt/netschool/companion
echo 'B05 Companion sinov belgisi' >/opt/netschool/companion/fixture
sentinel=/var/lib/netschool/companion/device.json
install -d -m 755 "${sentinel%/*}"
echo '{"fixture":"B05 enrollment"}' >"$sentinel"
chmod 600 "$sentinel"
sha256sum "$helper" /opt/netschool/companion/fixture "$sentinel" >/tmp/before
check_neighbors() {
  sha256sum --check --quiet /tmp/before
  [[ $(cat "$sentinel") == '{"fixture":"B05 enrollment"}' && $(stat -c '%u:%g:%a' "$sentinel") == 0:0:600 ]]
  [[ ! -e /etc/systemd/system/netschool-helper.service ]]
  if [[ -f /tmp/b05-helper-before ]]; then sha256sum --check --quiet /tmp/b05-helper-before; fi
}
helper_version=$(runuser -u student -- "$helper" version)
[[ -n $helper_version ]]
for phase in previous current rollback; do
  if [[ $phase == current ]]; then version=$new; source=/current; else version=$old; source=/previous; fi
  manifest="$source/${name}_${version}_${deb_arch}.json"
  case $format in
    deb)
      package="$source/${name}_${version}_${deb_arch}.deb"
      [[ $(dpkg-deb --ctrl-tarfile "$package" | tar -tf -) == $'./\n./control' ]]
      if [[ $phase == previous ]]; then bash /recipe/offline.sh install "$package"; else dpkg -i "$package"; fi
      [[ $(dpkg-query -W -f='${Version} ${Architecture} ${db:Status-Status}' "$name") == "$version $deb_arch installed" ]]
      dpkg-query -L "$name" >/tmp/owned
      ;;
    rpm)
      package="$source/$name-$version-1.$rpm_arch.rpm"
      [[ -z $(rpm -qp --scripts --triggers "$package") ]]
      case $phase in
        previous) bash /recipe/offline.sh install "$package" ;;
        current) rpm -U "$package" ;;
        rollback) rpm -U --oldpackage "$package" ;;
      esac
      [[ $(rpm -q --qf '%{VERSION}-%{RELEASE} %{ARCH}\n' "$name") == "$version-1 $rpm_arch" ]]
      rpm -ql "$name" >/tmp/owned
      rpm -V "$name"
      ;;
    *) exit 2 ;;
  esac
  python3 /recipe/payload.py / "$rid" "$manifest" /tmp/owned
  runuser -u student -- bash /recipe/check-window.sh "$phase" "$helper_version"
  if [[ $phase == current && -n $hub_check ]]; then
    bash /recipe/check-hub-status.sh "$helper_version"
  fi
  check_neighbors
done
if [[ $format == deb ]]; then
  dpkg --purge "$name"
  if dpkg-query -W "$name" 2>/dev/null; then exit 1; fi
else
  rpm -e "$name"
  if rpm -q "$name"; then exit 1; fi
fi
[[ ! -e /opt/netschool-student && ! -L /usr/bin/netschool-student && ! -e /usr/bin/netschool-student ]]
[[ ! -e /usr/share/applications/netschool-student.desktop ]]
check_neighbors
echo "$format $rid: $old → $new → $old → o‘chirildi, helper va Companion belgisi saqlandi."
