# Tiklash va qaytish

IT mas'uli va hub mas'uli uchun. **Bu hujjatdagi tiklash va qaytish buyruqlari haqiqiy hubda yurgizilmagan.** Avval staging'da (jonli hubdan alohida kompyuterda) bajariladi.

- Buyruqlar Electron (H02) va NestJS yo'li (H04) hali olib tashlanmagan daraxt uchun yozilgan. O'chirishlar qo'llangach tegishli qadamlar va compose servis nomlari qayta tekshiriladi.
- Buyruqlar boshqacha aytilmasa `infra/compose` ichida yuritiladi. Bu katalogdagi har `docker compose` buyrug'i `netschool` loyihasiga tegadi, shuning uchun staging alohida kompyuter bo'lsin.
- `docker compose down -v` va volume o'chirish taqiqlanadi.
- Zaxirada o'quvchi va o'qituvchi ma'lumotlari bor. U faqat hub kompyuterida yoki ajratilgan staging serverda ochiladi: noutbukka, repoga, bulutga va chatga tushmaydi. Tashuvchi shifrlangan bo'ladi.

## 1. Nima zaxiralanadi

| Narsa | Qanday |
| --- | --- |
| `netschool` bazasi | `pg_dump` (quyida) |
| `meshcentral` bazasi | `pg_dump` (quyida) |
| Volume'lar: `packages`, `lesson-files`, `recordings`, `meshcentral-data`, `meshcentral-files` | **Repoda zaxira skripti yo'q, tartib hali belgilanmagan.** [E03](../poc/migration-e-release.md) 5-qadamida dastlabki uchtasini faqat o'qib nusxalash namunasi bor |
| `infra/compose/secrets/` va `.env` | Fayl nusxasi, shifrlangan tashuvchida |
| Kalitlar | 6-bo'lim |

Darsdan tashqari vaqtda:

```sh
docker compose exec -T postgres pg_dump -U postgres -d netschool > secrets/backup-netschool-$(date +%Y%m%d%H%M%S).sql
docker compose exec -T postgres pg_dump -U postgres -d meshcentral > secrets/backup-meshcentral-$(date +%Y%m%d%H%M%S).sql
```

Har fayl oxirida `PostgreSQL database dump complete` bo'lsin. Avtomatik yangilash oladigan `secrets/backup-netschool-auto-*.sql` faqat `netschool` bazasini qamraydi (oxirgi 10 tasi).

## 2. Zaxirani tekshirish

### Baza tiklanadimi (`restore-check.sh`)

Jonli bazani o'qiydi va bir martalik bo'sh bazaga tiklab solishtiradi ([batafsil](../poc/migration-restore.md), shu yerda tayyor `.sql` faylni tekshirish ham bor):

```sh
docker compose exec -T postgres psql -U postgres -c 'create database ns_restore_check owner netschool'
export PGPASSWORD="$(cat secrets/netschool_db_password)"
RESTORE_CHECK_DOCKER_NETWORK=container:$(docker compose ps -q postgres) \
  bash ../../scripts/migration/restore-check.sh \
    postgresql://netschool@127.0.0.1:5432/netschool \
    postgresql://netschool@127.0.0.1:5432/ns_restore_check
unset PGPASSWORD
docker compose exec -T postgres psql -U postgres -c 'drop database ns_restore_check'
```

Kod 0 mos, 1 farq bor, 2 vosita xatosi. Dars paytida yozuv tushib turgani uchun 1 chiqishi mumkin.

### Ma'lumot va fayllar yo'qolmaganmi (`data-check.sh`)

Repo ildizidan. To'liq tayyorlov: [E03](../poc/migration-e-release.md) va [F07, 1-bo'lim](../poc/migration-f-load.md).

```sh
bash scripts/migration/data-check.sh <manba DSN> <bo'sh DSN> <manba fayllar> <nishon fayllar> --environment staging \
  --hub <v> --student <v> --teacher <v> --protocol results/<sana>-<nom>-manual.md --host <ID> \
  --out <katalog>/<sana>-tiklash-mashqi.json
```

Fayl ildizlarida `packages/`, `files/` (`lesson-files`) va `recordings/` bo'ladi. DSN'ga parol yozilmaydi (`PGPASSWORD`). Kod 0 yo'qotish yo'q.

`data-check.sh` faqat **tekshiradi**, hubni tiklamaydi. U `meshcentral` bazasini, `meshcentral-data` va `meshcentral-files` ni, sirlarni, TLS sertifikati va CA ni, kampus kalitini **solishtirmaydi**: ular qo'lda tekshiriladi (sir fayllari `cmp` bilan, qiymati ham xeshi ham yozilmaydi).

## 3. Yangi serverga tiklash

1. Zaxira olingan commit'dagi repo. `secrets/` va `.env` zaxiradan qaytariladi (`init.sh` yurgizilmaydi).
2. Volume'lar. **Buyrug'i hali belgilanmagan** (1-bo'lim). Ularsiz tiklash to'liq emas, ayniqsa `meshcentral-data` siz (6-bo'lim).
3. Faqat bazani ko'taring va bo'sh bazalarga tiklang:

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U netschool -d netschool < secrets/backup-netschool-<vaqt>.sql
docker compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U meshcentral -d meshcentral < secrets/backup-meshcentral-<vaqt>.sql
```

4. Hubni ishga tushirishdan oldin tiklangan bazani va fayllarni manbaga solishtiring: [F07, 1-bo'lim, 3–5-bandlar](../poc/migration-f-load.md) (`RESTORE_CHECK_VERIFY_ONLY=1`, `data-check.sh`).
5. `docker compose up -d --build`, so'ng boshqa LAN kompyuteridan `curl --cacert hub-ca.pem https://<IP>/api/v1/healthz` (`"db":"ok","mesh":"ok"`). Bitta PC'ga xabar yuborib tasdiq kelganini ko'ring.

## 4. Hubni N−1 ga qaytarish

Migratsiyalar faqat oldinga yuradi. **N−1 hub N sxemasida ishlashi sinalmagan.**

Avval avtomatik yangilashni to'xtating va o'chirib qo'ying, aks holda u 5 daqiqada N ni qayta joylaydi:

```sh
# macOS
launchctl disable gui/$(id -u)/uz.netschool.auto-update
launchctl bootout gui/$(id -u)/uz.netschool.auto-update
# Linux
sudo systemctl disable --now netschool-auto-update.timer
sudo systemctl stop netschool-auto-update.service
# tekshiruv: hech narsa chiqmasin
pgrep -fl auto-update.mjs
```

**A. Go'dan NestJS'ga** (faqat H04 qo'llanguncha; keyin N−1 faqat Go N−1 yoki bazani tiklash bilan). `.env` va xizmat muhitidagi `COMPOSE_FILE` dan `compose.go.yaml` ni olib tashlang, `docker compose up -d --build`. Quvvat jadvallari bo'yicha ogohlantirishlar: [compose README, «Go hub»](../../infra/compose/README.md).

**B. Oldingi commit'ga.** `git reset --keep <eski commit>`, `docker compose up -d --build`.

Migratsiyalar yurgan bo'lsa va eski hub ishlamasa, bazani migratsiyadan **oldingi** zaxiradan tiklang. Zaxiradan keyingi yozuvlar yo'qoladi.

```sh
docker compose stop api
docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -c 'alter database netschool rename to netschool_failed' -c 'create database netschool owner netschool' -c 'revoke connect on database netschool from public'
docker compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U netschool -d netschool < secrets/backup-netschool-<vaqt>.sql
git reset --keep <eski commit>
docker compose up -d --build
```

Keyin `healthz` 200 (`status=ok`, `db=ok`) va bitta xabar tasdig'i. Avtomatik yangilash egasining qarorisiz qayta yoqilmaydi.

## 5. PC'ni qaytarish: uch yo'l

**Qaytish hech qachon Electron'ga bo'lmaydi.** Nishon faqat oldingi .NET relizi ([G runbook, 6 va 7-bo'lim](../poc/migration-g-rollout.md)). Imzolangan .NET relizlari hali yo'q, uchala yo'l ham haqiqiy PC'da sinalmagan.

### 5.1. PC o'zi qaytadi

N 3 daqiqada hubga yetmasa, xizmat N−1 ni o'zi qaytaradi va natija `rolled_back` bo'ladi. **.NET xizmatida bu hali belgilanmagan (D Task 18).**

### 5.2. Bitta PC, qo'lda

1. Ikkala juftlikni [`paketlar.md`](paketlar.md) dagi `check-signed.ps1` bilan tekshiring.
2. N ni olib tashlang (Windows dasturlar ro'yxati yoki `msiexec /x {ProductCode} /qn /norestart`).
3. Imzolangan N−1 `NetSchool-<Rol>-Setup.exe` ni ishga tushiring. O'qituvchi uchun ayni foydalanuvchi hisobida.
4. Versiyani tekshiring. Talaba uchun qurilma ID si o'zgarmaganini va xabar tasdig'ini ko'ring ([batafsil](../../packaging/windows/teacher/README.md)).

### 5.3. Butun xona yoki park

MSI quyi versiyani ustidan o'rnatmaydi, shuning uchun N−1 manbasidan **hozirgidan katta** versiyali reliz yig'iladi. Egasi ishtirokida; `$d` yangi reliz katalogi:

```sh
node scripts/release-dotnet.mjs prepare --role student --version <X.Y.Z> --source-rev <N−1 rev> --dir "$d" \
  --update-pubkey "$update_pubkey"
mkdir "$d/signed" && cp "$d/unsigned/NetSchool-Student.msi" "$d/signed/"
node scripts/release-dotnet.mjs sign "$d/signed/NetSchool-Student.msi" --signer pkcs11 --release
node scripts/release-dotnet.mjs stage --role student --dir "$d" --publisher-sha256 "$publisher_sha256"
node scripts/release-dotnet.mjs sign "$d/setup/NetSchool-Student-Setup.exe" --signer pkcs11 --release
```

`$update_pubkey` hubdagi `UPDATE_PUBLIC_KEY` qiymati (ochiq kalit). Uni .NET xizmatiga kiritish D Task 18 ishi, hali belgilanmagan.

So'ng `verify --release` va `bundle --release` ([`paketlar.md`](paketlar.md)). `.nsu` panelda **Dasturlar** → «Katalogga yuklash», keyin «Tarqatish», tur «NetSchool'ni yangilash», faqat zararlangan xona. **`.nsu` ni .NET xizmati qabul qilishi hali belgilanmagan (D Task 18).** Tarqatishni to'xtatish tartibi: G runbook, 6-bo'lim («Davom ettirish» sabab topilmaguncha bosilmaydi).

## 6. Kalitlarni saqlash

Har biri oflayn, shifrlangan va paketlardan alohida saqlanadi. Qiymatlar hujjatga, repoga va chatga yozilmaydi.

| Kalit | Qayerda | Yo'qolsa |
| --- | --- | --- |
| Hub CA kaliti | `~/.netschool/hub-ca.key` (yoki `NETSCHOOL_CA_DIR`) | Har kompyuterga yangi CA o'rnatiladi |
| Yangilash kaliti (`.nsu`) | `~/.netschool/update-signing.key` (`pnpm release:keygen` yaratadi) | Har kompyuterga qo'lda qayta o'rnatish ([ADR 0021](../adr/0021-self-update.md)) |
| Code signing kaliti | Qurilmali token (egasining qarori) | Yangi noshir izi, Setup qayta yig'iladi va imzolanadi |
| MeshCentral server sertifikatlari | `meshcentral-data` volume'i | MeshAgent serverni sertifikat xeshi bo'yicha taniydi: har PC'ga qayta o'rnatiladi |
| Kampus kaliti (ulangan bo'lsa) | `infra/compose/secrets/campus/hub.key` | Markaz bilan qayta juftlanadi ([compose README](../../infra/compose/README.md)) |
| Baza va xizmat parollari, LiveKit kalitlari | `infra/compose/secrets/`, `.env` | Parolni almashtirish: [compose README, «Cheklovlar»](../../infra/compose/README.md) |

TLS sertifikati 825 kun amal qiladi. Muddati tugashidan oldin yoki hub IP'si o'zgarsa shu CA bilan qayta chiqariladi. **Buning buyrug'i repoda yo'q.** Tugash sanasi (`infra/compose` ichida): `openssl x509 -in secrets/api_tls_cert -noout -enddate`. Sana:

Unutilgan panel paroli: Go hubda `docker compose run --rm api-migrate netschool-admin reset-password <username>`; NestJS hubda (H04 gacha) `docker compose run --rm api-migrate node dist/cli.mjs reset-password <username>`.

## 7. Qayta ro'yxatdan o'tkazish

Qachon: kompyuter qayta o'rnatilgan yoki diski almashtirilgan, qurilma shaxsi fayllari yo'qolgan, yozuv xato chiqarilgan, yoki hub eski zaxiradan tiklanib yangi qurilmalarni tanimayapti.

1. Panel → **Kompyuterlar**: eski yozuvni **chiqaring**. Windows xona tokeni faol qurilmani qayta kalitlamaydi (`409 conflict already_enrolled`).
2. **Kompyuterlar → Ro'yxatdan o'tkazish tokenlari → Windows xona tokeni** (`nsk_`): qisqa muddat, cheklangan son. Ish tugagach tokenni bekor qiling.
3. Kompyuterda:
   - .NET mijozi: **buyruq hali belgilanmagan (D Task 17).**
   - Hali Go helper va Companion'da turgan PC: [o'rnatish qo'llanmasi](../install/windows.md) (`setup.cmd ... --force`; faqat H02 qo'llanguncha).
4. Panelda **Bog'lash** holatini tekshiring va xabar tasdig'ini ko'ring.
