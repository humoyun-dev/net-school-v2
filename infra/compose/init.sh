#!/bin/sh
# Yangi hub'ni bir marta sozlaydi: sirlar, lokal CA bilan imzolangan TLS sertifikati va .env.
#   ./init.sh <hub'ning LAN IP'si yoki DNS nomi>
#   ./init.sh --renew-cert   # ishlab turgan hub: faqat TLS sertifikati, shu CA, shu kalit va shu manzil bilan
#   ./init.sh --move <yangi IP>   # hub IP'si almashdi: sertifikatga yangi IP qo'shiladi (eskilari qoladi), .env yangilanadi
# CA maxfiy kaliti hub sirlaridan tashqarida turadi: ${NETSCHOOL_CA_DIR:-~/.netschool}/hub-ca.key. Uni oflayn
# zaxiralang: sertifikat muddati tugaganda yangisi shu kalit bilan chiqariladi, aks holda har kompyuterga yangi CA kerak.
set -eu
host=${1:?usage: ./init.sh <hub IP or DNS name> | --renew-cert | --move <new IP>}
cd "$(dirname "$0")"
ca=${NETSCHOOL_CA_DIR:-$HOME/.netschool}
umask 077

# secrets/api_tls_key uchun sertifikat; $1 — SAN. Kompyuterlar ishonadigan CA (secrets/hub-ca.pem) bilan tekshirilmaguncha eskisi joyida
# qoladi. 825 kun — Apple qabul qiladigan eng uzun muddat.
leaf() {
  cn=${1%%,*}
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n' "$1" > secrets/leaf.ext
  openssl req -new -key secrets/api_tls_key -subj "/CN=${cn#*:}" -out secrets/api_tls.csr 2>/dev/null &&
    openssl x509 -req -in secrets/api_tls.csr -CA secrets/hub-ca.pem -CAkey "$ca/hub-ca.key" \
      -set_serial "0x$(openssl rand -hex 16)" -days 825 -extfile secrets/leaf.ext -out secrets/api_tls_cert.new 2>/dev/null &&
    openssl verify -CAfile secrets/hub-ca.pem secrets/api_tls_cert.new > /dev/null 2>&1 &&
    chmod 644 secrets/api_tls_cert.new && mv secrets/api_tls_cert.new secrets/api_tls_cert && done=1 || done=
  rm -f secrets/api_tls.csr secrets/leaf.ext secrets/api_tls_cert.new
  [ -n "$done" ]
}

if [ "$host" = --renew-cert ] || [ "$host" = --move ]; then
  new=
  if [ "$host" = --move ]; then
    new=${2:-}
    printf '%s' "$new" | grep -Eqx '((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])' ||
      { echo "usage: ./init.sh --move <new IPv4>" >&2; exit 1; }
    # DNS nomli hubda manzilni DNS beradi: nom, sertifikat va kompyuterlar o'zgarmaydi.
    grep -Eq '^PUBLIC_ORIGIN=https://[0-9.]+(:[0-9]+)?$' .env ||
      { echo "init.sh: .env dagi PUBLIC_ORIGIN IP manzil emas, hech narsa o'zgartirilmadi" >&2; exit 1; }
  fi
  for f in secrets/api_tls_cert secrets/api_tls_key secrets/hub-ca.pem "$ca/hub-ca.key"; do
    [ -e "$f" ] || { echo "init.sh: $f topilmadi, hech narsa o'zgartirilmadi" >&2; exit 1; }
  done
  # Maktab o'z CA'sidan bergan sertifikat almashtirilmaydi: kompyuterlar faqat o'sha CA'ga ishonadi.
  if [ "$(openssl x509 -in secrets/api_tls_cert -noout -issuer_hash)" != "$(openssl x509 -in secrets/hub-ca.pem -noout -subject_hash)" ]; then
    echo "init.sh: joriy sertifikatni secrets/hub-ca.pem chiqarmagan (maktab CA'simi?), hech narsa o'zgartirilmadi" >&2
    exit 1
  fi
  san=$(openssl x509 -in secrets/api_tls_cert -noout -text | sed -n '/Subject Alternative Name/{n;s/^ *//;s/IP Address:/IP:/g;s/, /,/g;p;}')
  # Eski manzillar qoladi: kompyuterlar hubni o'zlari biladigan nom bilan tekshiradi (ADR 0033).
  case ",$san," in *",IP:$new,"*) ;; *) [ -z "$new" ] || san="$san,IP:$new" ;; esac
  if [ -z "$san" ] || ! leaf "$san"; then
    echo "init.sh: sertifikat chiqmadi ($ca/hub-ca.key shu hubning CA kalitimi?), eskisi joyida" >&2
    exit 1
  fi
  echo "Yangilandi ($san): $(openssl x509 -in secrets/api_tls_cert -noout -enddate)"
  # CA eskirgach kompyuterlar yangi sertifikatni ham rad etadi.
  openssl x509 -in secrets/hub-ca.pem -noout -checkend $((825 * 86400)) > /dev/null ||
    echo "DIQQAT: hub CA bundan oldin tugaydi ($(openssl x509 -in secrets/hub-ca.pem -noout -enddate)): ungacha har kompyuterga yangi CA kerak" >&2
  if [ -n "$new" ]; then
    old=$(sed -nE 's#^PUBLIC_ORIGIN=https://([0-9.]+).*#\1#p' .env)
    # Portlar va boshqa qatorlar o'z holicha; LIVEKIT_NODE_IP bo'sh bo'lsa (media o'chiq) bo'sh qoladi. MESH_AGENT_BIND faqat eski IP'ga
    # bog'langan bo'lsa almashadi (0.0.0.0 va 127.0.0.1 qoladi).
    sed -E -e "s#^(MESH_AGENT_BIND=)$(printf %s "$old" | sed 's/\./\\./g')\$#\1$new#" -e "s#^((GATEWAY_)?PUBLIC_ORIGIN=https://)[0-9.]+#\\1$new#" -e "s#^((MESH_AGENT_HOST|LIVEKIT_NODE_IP)=)[0-9.]+#\\1$new#" .env > .env.new
    mv .env.new .env
    if [ "$old" != "$new" ]; then
      for f in .env $(sed -n 's/^COMPOSE_FILE=//p' .env | tr ':' ' '); do
        ! grep -qF "$old" "$f" 2>/dev/null || echo "DIQQAT: $f ichida eski manzil ($old) qoldi: qo'lda almashtiring, aks holda konteynerlar ishga tushmasligi mumkin" >&2
      done
    fi
    echo "Hub manzili endi $new. Hubga yuklash: docker compose up -d --force-recreate"
    exit 0
  fi
  echo "Hubga yuklash: docker compose up -d --force-recreate api"
  exit 0
fi

if [ -e .env ] || [ -e secrets/api_tls_cert ]; then
  echo "init.sh: hub allaqachon sozlangan (.env yoki secrets/api_tls_cert bor), hech narsa o'zgartirilmadi" >&2
  exit 1
fi
case $host in
  # LiveKit (ekran uzatish) IP talab qiladi: DNS nomida media overlay qo'shilmaydi.
  *[!0-9.]*) san="DNS:$host" node_ip='' media='' ;;
  *) san="IP:$host" node_ip=$host media=:compose.media.yaml ;;
esac

mkdir -p secrets
chmod 700 secrets
for s in postgres_superuser_password netschool_db_password meshcentral_db_password; do
  openssl rand -hex 32 | tr -d '\n' > "secrets/$s" # hex: DB URL'da kodlash talab qilmaydi
done
printf 'postgres://netschool:%s@postgres:5432/netschool' "$(cat secrets/netschool_db_password)" > secrets/netschool_database_url
# MeshCentral passwordRequirements (min 16, har sinfdan 1) uchun `-Aa1` qo'shimchasi.
printf '%s-Aa1' "$(openssl rand -hex 24)" > secrets/meshcentral_service_password

mkdir -p "$ca"
if [ ! -e "$ca/hub-ca.key" ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj "/CN=NetSchool hub CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$ca/hub-ca.key" -out "$ca/hub-ca.pem" 2>/dev/null
fi
# O'quvchi kompyuterlari ishonadigan ochiq CA (maxfiy kalit emas).
cp "$ca/hub-ca.pem" secrets/hub-ca.pem
openssl genrsa -out secrets/api_tls_key 2048 2>/dev/null
leaf "$san"
# Konteyner ichidagi postgres/node userlari o'qishi uchun 644; host'da himoya — papka 700.
chmod 644 secrets/*

cat > .env <<EOF
PUBLIC_ORIGIN=https://$host
GATEWAY_PUBLIC_ORIGIN=https://$host:8444
MESH_AGENT_HOST=$host
# O'qituvchi ekranini uzatish: LiveKit IP manzil talab qiladi (DNS nomi emas).
LIVEKIT_API_KEY=$(openssl rand -hex 16)
LIVEKIT_API_SECRET=$(openssl rand -hex 32)
LIVEKIT_NODE_IP=$node_ip
# Ekran yozuvlari uchun jami joy (50 GiB); hub diskidan kichik bo'lsin.
RECORDINGS_QUOTA_BYTES=53687091200
# NetSchool'ni markazdan yangilash: reliz ochiq kaliti (pnpm release:keygen); bo'sh — o'chiq.
UPDATE_PUBLIC_KEY=${UPDATE_PUBLIC_KEY:-}
# Pilot: LAN'dagi kompyuterlar uchun agent porti va ekran uzatish; docker compose buyruqlari shu fayllarni o'zi oladi.
COMPOSE_FILE=compose.yaml:compose.poc.yaml$media
EOF

echo "Tayyor: secrets/ va .env. Hub CA: secrets/hub-ca.pem (kompyuterlarga), maxfiy kaliti: $ca/hub-ca.key (zaxiralang)."
