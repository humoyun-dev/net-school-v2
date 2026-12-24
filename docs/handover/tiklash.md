# Tiklash va qaytish

IT mas'uli va hub mas'uli uchun. **Bu hujjatdagi tiklash va qaytish buyruqlari haqiqiy hubda yurgizilmagan.** Avval staging'da (jonli hubdan alohida kompyuterda) bajariladi.

- Buyruqlar Electron (H02) va NestJS yo'li (H04) hali olib tashlanmagan daraxt uchun yozilgan. O'chirishlar qo'llangach tegishli qadamlar va compose servis nomlari qayta tekshiriladi.
- Buyruqlar boshqacha aytilmasa `infra/compose` ichida yuritiladi. Bu katalogdagi har `docker compose` buyrug'i `netschool` loyihasiga tegadi, shuning uchun staging alohida kompyuter bo'lsin.
- `docker compose down -v` va volume o'chirish taqiqlanadi. Istisno faqat 3-bo'limda, yangi yoki staging serverda: yarim ochilgan volume va `pgdata.tar` yo'li.
- Jonli zaxiradan tiklangan staging hubida (4-bo'limni bajarganda ham) 3-bo'limdagi qoidalar amal qiladi: ajratilgan tarmoq, kampus overlay'i va kalitisiz, jonli IP'siz.
- Zaxirada o'quvchi va o'qituvchi ma'lumotlari bor. U faqat hub kompyuterida yoki ajratilgan staging serverda ochiladi: noutbukka, repoga, bulutga va chatga tushmaydi. Tashuvchi shifrlangan bo'ladi.

## 1. Nima zaxiralanadi

| Narsa | Qanday |
| --- | --- |
| `netschool` va `meshcentral` bazalari | `pg_dump` |
| Volume'lar: `pgdata`, `meshcentral-data`, `meshcentral-files`, `meshcentral-ca`, `packages`, `lesson-files`, `recordings` (compose fayllaridagi hamma nomli volume, ular `compose.yaml` da) | `tar`, servislar to'xtatilgan holda |
| `infra/compose/secrets/` (kampus kaliti ham) va `.env` | Fayl nusxasi |
| Kalitlar | 6-bo'lim |

Darsdan tashqari vaqtda: zaxira davomida hub ishlamaydi. `<media>` shifrlangan tashuvchidagi katalogning mutlaq yo'li. Hamma qadam bitta terminalda, bash yoki zsh da (Windows hubda WSL Ubuntu, PowerShell emas).

1. Avtomatik yangilash yoqilgan bo'lsa, to'xtating: aks holda u zaxira o'rtasida servislarni qayta ko'taradi.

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

2. Yozuvchi servislar to'xtatiladi, baza dump'lari olinadi, so'ng hamma servis to'xtatiladi:

```sh
stamp=$(date +%Y%m%d%H%M%S)
docker compose stop api meshcentral &&
git rev-parse HEAD > secrets/backup-commit-$stamp.txt &&
docker compose exec -T postgres pg_dump -U postgres -d netschool > secrets/backup-netschool-$stamp.sql &&
docker compose exec -T postgres pg_dump -U postgres -d meshcentral > secrets/backup-meshcentral-$stamp.sql &&
docker compose stop &&
cp -Rp secrets .env "<media>/" || echo "TO'XTANG"
```

3. Volume'lar, hamma servis to'xtagan holda. Jonli nusxa olinmaydi: yozilayotgan PostgreSQL va MeshCentral fayllari yaroqsiz nusxa berishi mumkin. Volume'ni ishlayotgan konteyner ulagan bo'lsa, u arxivlanmaydi. Mavjud arxiv katalogi ustiga yozilmaydi. Har arxiv yozilgach undagi yozuvlar soni volume'dagi bilan solishtiriladi va SHA-256 yoziladi, oxirida yetti nomning hammasi tekshiriladi:

```sh
out="<media>/volumes-$stamp"
if mkdir "$out"; then
  for v in pgdata meshcentral-data meshcentral-files meshcentral-ca packages lesson-files recordings; do
    docker volume inspect "netschool_$v" > /dev/null &&
    busy=$(docker ps -q --filter "volume=netschool_$v") && [ -z "$busy" ] ||
      { echo "TO'XTANG: netschool_$v yo'q yoki uni ishlayotgan konteyner ulagan"; break; }
    docker run --rm -v "netschool_$v:/from:ro" -v "$out:/out" postgres:17 sh -ec '
      umask 077
      tar -C /from --numeric-owner -cf "/out/$1.tar" .
      [ "$(find /from | wc -l)" = "$(tar -tf "/out/$1.tar" | wc -l)" ]
      cd /out && sha256sum "$1.tar" >> SHA256SUMS' sh "$v" ||
    { echo "TO'XTANG: $v"; break; }
  done
  docker run --rm -v "$out:/out:ro" postgres:17 sh -ec 'cd /out
    for v in pgdata meshcentral-data meshcentral-files meshcentral-ca packages lesson-files recordings; do
      [ "$(grep -c "  $v.tar\$" SHA256SUMS)" = 1 ] || { echo "SHA256SUMS da aynan bitta bo‘lishi shart: $v.tar"; exit 1; }
    done
    sha256sum -c SHA256SUMS' || echo "TO'XTANG: zaxira to'liq emas"
else
  echo "TO'XTANG: $out yaratilmadi (mavjud zaxira ustiga yozilmaydi)"
fi
```

**2 yoki 3-qadamda `TO'XTANG` chiqsa ham 4-qadamni bajaring** (hub to'xtab qolgan), sababini keyin qidiring. Qayta urinish 4-qadamdan keyin yana 2-qadamdan, yangi vaqt belgisi bilan boshlanadi.

4. Hubni qayta yoqing va `healthz` ni tekshiring. `curl` darhol xato bersa, hub hali ko'tarilmagan: bir daqiqagacha qayta urinib ko'ring:

```sh
docker compose start
curl --cacert secrets/hub-ca.pem https://<IP>/api/v1/healthz
```

Avtomatik yangilash oldin yoqilgan bo'lsa, qayta yoqishdan **oldin** diskdagi skriptda PC relizi kaliti borligini tekshiring ([F07 §4, 6-band](../poc/migration-f-load.md); hub migratsiyaga o'tayotgan bo'lsa, o'sha banddagi hamma shart bajarilsin):

```sh
grep -c pcReleaseEnabled ../../scripts/auto-update/lib.mjs
```

Natija `0` bo'lsa **yoqmang** va egasiga xabar bering: diskda eski skript, u keyingi deploy'da butun tashkilotga PC relizi yuboradi. `0` emas bo'lsagina yoqing:

```sh
# macOS
launchctl enable gui/$(id -u)/uz.netschool.auto-update
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/uz.netschool.auto-update.plist
# Linux
sudo systemctl enable --now netschool-auto-update.timer
```

`TO'XTANG` chiqsa zaxira yaroqsiz. Arxivlarda MeshCentral va PostgreSQL maxfiy ma'lumotlari bor: faqat shifrlangan tashuvchi. Linux'da fayllar `root` egaligida yoziladi. `recordings` alohida diskka yoki NAS'ga ulangan bo'lsa ([compose README](../../infra/compose/README.md)), `docker volume inspect netschool_recordings` bilan uning haqiqiy joyini tekshiring.

Har `.sql` fayli oxirida `PostgreSQL database dump complete` bo'lsin. `backup-commit-<vaqt>.txt` shu ma'lumotni yaratgan commit: tiklash aynan shu commit'dan boshlanadi.

**Rejali zaxira yo'q:** repoda uni jadval bo'yicha yurgizadigan vazifa yo'q. Davriylik va mas'ul rol: belgilanmagan.

**Avtomatik zaxira** (`secrets/backup-netschool-auto-<vaqt>-<commit>.sql`, faqat `netschool` bazasi, oxirgi 10 tasi). Nomidagi commit o'sha paytda joylanayotgan **yangi** commit, ma'lumotni yaratgani emas. Ma'lumot commit'i `~/.netschool/auto-update/auto-update.log` dagi `deploy <eski> -> <yangi> (zaxira <fayl>)` qatorining chap tomonida. Yiqilgan yangilanishdan qaytishda shu yangilanish qatoridagi fayl olinadi (bir nechta bo'lsa, migratsiyadan oldingi birinchisi). Bunday faylni tashuvchiga olsangiz, log qatorini ham yozing.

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

**Staging mashqi: tiklangan hub jonli hubning shaxsi bilan yonadi** (sertifikati jonli IP'ga yozilgan, kampus kaliti bilan markazga ulanib, haqiqiy markaziy amallarni bajaradi). Shuning uchun staging'da:

- 2-qadamdan keyin server **ajratilgan tarmoqda** bo'ladi: jonli hubga, maktab PC'lariga, markazga va internetga yo'l yo'q.
- `compose.campus.yaml` ishlatilmaydi (`.env` dagi `COMPOSE_FILE` da ham, `-f` bilan ham) va `secrets/campus/` staging'ga ko'chirilmaydi.
- Staging'ga **jonli IP hech qachon berilmaydi**.

Jonli IP va kampus ulanishi faqat haqiqiy almashtirishda, eski hub butunlay o'chirilgan bo'lsa beriladi.

1. Internet bor paytda, repo nusxasida (ildizdan) zaxiradagi commit (`<media>/secrets/backup-commit-<vaqt>.txt`), MeshCentral submodule'i va agent keshi:

```sh
git checkout <commit> &&
git submodule update --init &&
node infra/meshcentral/upstream/agents/check-releases.js --output infra/meshcentral/agent-cache || echo "TO'XTANG"
```

2. `secrets/` va `.env` zaxiradan `infra/compose` ga qaytariladi (`init.sh` yurgizilmaydi, staging'da yuqoridagi qoidalar bilan). Hali internet bor paytda imijlar olinadi va yig'iladi:

```sh
docker compose pull --ignore-buildable && docker compose build || echo "TO'XTANG"
```

Shundan keyin staging ajratilgan tarmoqqa o'tkaziladi.

3. Volume'lar (`pgdata` dan tashqari: baza 4-qadamda dump'dan tiklanadi). `docker compose up` yoki `create` hali yurgizilmagan bo'lsin: ular volume'ni imijdagi fayllar bilan to'ldirishi mumkin. Avval hamma arxiv tekshiriladi, keyin volume yaratiladi (yoki borligi `docker volume inspect` bilan ko'riladi) va arxiv faqat **bo'sh** volume'ga ochiladi:

```sh
src="<media>/volumes-<vaqt>"
volumes_ok() {
  for v in meshcentral-data meshcentral-files meshcentral-ca packages lesson-files recordings; do
    docker volume inspect "netschool_$v" > /dev/null &&
    docker run --rm -v "netschool_$v:/to:ro" -v "$src:/in:ro" postgres:17 tar -C /to --numeric-owner -df "/in/$v.tar" ||
      { echo "TO'XTANG: netschool_$v arxivga mos emas, davom etmang"; return 1; }
  done
}
if docker run --rm -v "$src:/in:ro" postgres:17 sh -ec 'cd /in
    for v in pgdata meshcentral-data meshcentral-files meshcentral-ca packages lesson-files recordings; do
      [ "$(grep -c "  $v.tar\$" SHA256SUMS)" = 1 ] || { echo "SHA256SUMS da aynan bitta bo‘lishi shart: $v.tar"; exit 1; }
    done
    sha256sum -c SHA256SUMS'
then
  for v in meshcentral-data meshcentral-files meshcentral-ca packages lesson-files recordings; do
    { docker volume inspect "netschool_$v" > /dev/null 2>&1 ||
      docker volume create --label com.docker.compose.project=netschool --label com.docker.compose.volume="$v" "netschool_$v" > /dev/null; } &&
    docker run --rm -v "netschool_$v:/to" -v "$src:/in:ro" postgres:17 sh -ec '
      if [ -n "$(ls -A /to)" ]; then echo "netschool_$1 bo‘sh emas, tegilmadi" >&2; exit 1; fi
      tar -C /to --numeric-owner -xpf "/in/$1.tar"' sh "$v" ||
    { echo "TO'XTANG: $v"; break; }
  done
  volumes_ok && echo "volume'lar tiklandi"
else
  echo "TO'XTANG: arxivlar tekshiruvdan o'tmadi, hech narsa tiklanmadi"
fi
```

**`volume'lar tiklandi` chiqmaguncha davom etmang:** bo'sh `meshcentral-data` yangi sertifikat yaratadi va hamma agent hubdan uziladi. 4- va 6-qadamlar `volumes_ok` bilan boshlanadi (volume'larni arxiv bilan solishtiradi), shuning uchun ular shu terminalda yurgiziladi. Solishtirish arxivlarni to'liq o'qiydi: katta `recordings` bilan uzoq davom etadi.

Yangi terminalda `volumes_ok` va `src` yo'q bo'ladi: `infra/compose` ichida yuqoridagi blokdan faqat `src=` qatorini va `volumes_ok() { … }` ta'rifini qayta joylang. Blok tiklangan volume'larda to'liq qayta yurgizilsa, avval `TO'XTANG: meshcentral-data`, so'ng `volume'lar tiklandi` chiqadi: oxirgi qator hal qiladi.

Yiqilgandan keyin qayta yurgizishda **ikkinchi** `for` ro'yxatida faqat yiqilgan va undan keyingi nomlarni qoldiring: tiklangan volume bo'sh emas deb rad etiladi. Ochish yarmida uzilgan volume ham bo'sh emas: faqat shu holatda, yangi yoki staging serverda, nomini tekshirib `docker volume rm netschool_<nom>` bilan o'chiring va blokni o'sha nomdan qayta yurgizing.

4. Faqat bazani ko'taring va bo'sh bazalarga tiklang:

```sh
volumes_ok &&
docker compose up -d --wait postgres &&
docker compose exec -T postgres psql -X -q --single-transaction -v ON_ERROR_STOP=1 -U netschool -d netschool < secrets/backup-netschool-<vaqt>.sql &&
docker compose exec -T postgres psql -X -q --single-transaction -v ON_ERROR_STOP=1 -U meshcentral -d meshcentral < secrets/backup-meshcentral-<vaqt>.sql || echo "TO'XTANG"
```

Har tiklash bitta tranzaksiya: xatoda o'sha baza bo'sh qoladi, yarim holat yo'q. Sababni tuzatib faqat yiqilgan (va undan keyingi) qatorni qayta yuriting.

**Dump tiklanmasa: `pgdata.tar` yo'li.** Faqat yangi yoki staging serverda, ayni `postgres:17` imiji va protsessor arxitekturasida. Blok 4-qadam yaratgan `netschool_pgdata` ni **o'chiradi**: jonli hubda hech qachon yurgizilmaydi.

```sh
volumes_ok &&
docker compose down &&
docker volume rm netschool_pgdata &&
docker volume create --label com.docker.compose.project=netschool --label com.docker.compose.volume=pgdata netschool_pgdata > /dev/null &&
docker run --rm -v "netschool_pgdata:/to" -v "$src:/in:ro" postgres:17 tar -C /to --numeric-owner -xpf /in/pgdata.tar &&
echo "pgdata tiklandi" || echo "TO'XTANG"
```

`pgdata tiklandi` chiqqach 4-qadam qayta yurgizilmaydi. 5-qadam bazani talab qiladi, shuning uchun avval uni ko'taring (`volumes_ok && docker compose up -d --wait postgres`), so'ng 5-qadamga o'ting.

5. Hubni ishga tushirishdan oldin tiklangan bazani va fayllarni manbaga solishtiring: [F07, 1-bo'lim, 3–5-bandlar](../poc/migration-f-load.md) (`RESTORE_CHECK_VERIFY_ONLY=1`, `data-check.sh`).
6. Hubni ishga tushiring. `volumes_ok` faqat birinchi ishga tushirishgacha o'tadi, keyingi safar oddiy `docker compose up -d`:

```sh
volumes_ok && docker compose up -d || echo "TO'XTANG"
```

So'ng `"db":"ok","mesh":"ok"` ni tekshiring (`curl` darhol xato bersa, bir daqiqagacha qayta urining). Staging'da jonli nom bilan, lekin staging manziliga ulaning (TLS tekshiruvi yoqiq qoladi):

```sh
curl --cacert secrets/hub-ca.pem --connect-to <jonli IP>:443:<staging IP>:443 https://<jonli IP>/api/v1/healthz
```

Haqiqiy almashtirishda boshqa LAN kompyuteridan `curl --cacert hub-ca.pem https://<IP>/api/v1/healthz`, so'ng bitta PC'ga xabar yuborib tasdiq kelganini ko'ring.

### Nima mashq qilingan

2026-12-22, bitta Mac (Docker Desktop), bir martalik `nsmig-` loyihalari, haqiqiy MeshCentral va PostgreSQL, NestJS hubining oldin yig'ilgan imijlari (shu daraxtdan emas). 1-bo'limning 2–4-qadamlari (zsh) va 3-bo'limning 3, 4, 6-qadamlari hamda `pgdata.tar` yo'li (bash) shu yerdagi matn bilan yurgizildi: faqat loyiha nomi, yo'l (ichida bo'sh joy bilan), manzil va port almashtirildi, `curl` oldidan esa hub ko'tarilishi kutildi. Tiklangan volume'lar arxivga mos, `healthz` da `db` va `mesh` `ok`, baza qatorlari manbadagidek. Fayl, egalik va MeshCentral sertifikatlarining manba bilan bir xilligi oldingi yurishda, o'sha `tar` qatorlari bilan alohida solishtirilgan.

Rad etilgani ko'rilgan: ishlayotgan konteyner ulagan volume'ni arxivlash, ayni vaqt belgisi bilan qayta zaxira, buzilgan arxiv va noto'g'ri `SHA256SUMS`, yarim ochilgan volume, tiklash tugamasdan 4- va 6-qadam, ishlab turgan hubda 6-qadam va `pgdata.tar` yo'li.

**Sinalmagan:** haqiqiy hub; Windows'dagi WSL2 (tashuvchining `/mnt/...` yo'li, fayl egaligi, tirnoqlar; PowerShell'da bu buyruqlar ishlamaydi); Go hub; katta hajmdagi yozuvlar va zaxira davomiyligi; ajratilgan tarmoq; 3-bo'limning 1, 2 va 5-qadamlari.

## 4. Hubni N−1 ga qaytarish

Tartib faqat bitta joyda: [E05, «Hubni N−1 ga qaytarish»](../poc/migration-e-release.md). Shartlar (shu N va N−1 juftligida `hub-rollback.e2e.ts`, darsdan tashqari vaqt), avtomatik yangilashni to'xtatish, zaxira, `git switch --detach`, bazani zaxiradan tiklash, `healthz` va N ga qaytish o'sha yerda. Go'dan NestJS'ga qaytish (faqat H04 qo'llanguncha): [F07 §2, 1-band](../poc/migration-f-load.md); quvvat jadvallari bo'yicha ogohlantirishlar: [compose README, «Go hub»](../../infra/compose/README.md). Lab sinovi bor, haqiqiy hubda yurgizilmagan.

## 5. PC'ni qaytarish: uch yo'l

**Qaytish hech qachon Electron'ga bo'lmaydi.** Nishon faqat oldingi .NET relizi ([G runbook, 6 va 7-bo'lim](../poc/migration-g-rollout.md)). Imzolangan .NET relizlari hali yo'q, uchala yo'l ham haqiqiy PC'da sinalmagan.

### 5.1. PC o'zi qaytadi

N 3 daqiqada hubga yetmasa, .NET xizmati N−1 ni o'zi qaytaradi va natija `rolled_back` bo'ladi (D Task 18, haqiqiy PC'da sinalmagan). Saqlangan N−1 paketi yo'q PC yangilanmaydi (`no_rollback_package`, [xizmat README](../../native/dotnet/NetSchool.Service/README.md)).

### 5.2. Bitta PC, qo'lda

N−1 D18 yoki undan keyingi reliz bo'lsin: undan oldingisi (`NetSchool.Watch.exe` li) bu tartibda sinalmaydi.

1. Ikkala juftlikni [`paketlar.md`](paketlar.md) dagi `check-signed.ps1` bilan tekshiring.
2. N ni olib tashlang (Windows dasturlar ro'yxati yoki `msiexec /x {ProductCode} /qn /norestart`).
3. Imzolangan N−1 `NetSchool-<Rol>-Setup.exe` ni ishga tushiring. O'qituvchi uchun ayni foydalanuvchi hisobida.
4. Versiyani tekshiring. Talaba uchun qurilma ID si o'zgarmaganini va xabar tasdig'ini ko'ring ([batafsil](../../packaging/windows/teacher/README.md)).

### 5.3. Butun xona yoki park

MSI quyi versiyani ustidan o'rnatmaydi, shuning uchun N−1 manbasidan **hozirgidan katta** versiyali reliz yig'iladi. N−1 manbasi o'zini yangilaydigan (D18 va keyingi) bo'lishi shart. Egasi ishtirokida; `$d` yangi reliz katalogi:

```sh
node scripts/release-dotnet.mjs prepare --role student --version <X.Y.Z> --source-rev <N−1 rev> --dir "$d" \
  --update-pubkey "$update_pubkey"
mkdir "$d/signed" && cp "$d/unsigned/NetSchool-Student.msi" "$d/signed/"
node scripts/release-dotnet.mjs sign "$d/signed/NetSchool-Student.msi" --signer pkcs11 --release
node scripts/release-dotnet.mjs stage --role student --dir "$d" --publisher-sha256 "$publisher_sha256"
node scripts/release-dotnet.mjs sign "$d/setup/NetSchool-Student-Setup.exe" --signer pkcs11 --release
```

`$update_pubkey` hubdagi `UPDATE_PUBLIC_KEY` qiymati (ochiq kalit). `prepare` uni .NET xizmatiga kiritadi; imzolash kaliti unga mos kelmasa `bundle` `.nsu` yasamaydi.

So'ng `verify --release` va `bundle --release` ([`paketlar.md`](paketlar.md)). `.nsu` panelda **Dasturlar** → «Dastur qo'shish», keyin ro'yxatdagi shu qatorda «Yangilash», faqat zararlangan xona. `.nsu` ni .NET xizmati qabul qiladi (D Task 18), lekin haqiqiy PC'da sinalmagan; dars paytida o'rnatmaydi. Tarqatishni to'xtatish tartibi: G runbook, 6-bo'lim («Davom ettirish» sabab topilmaguncha bosilmaydi).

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

TLS sertifikati 825 kun amal qiladi. Muddati tugashidan oldin hubda (dars yo'q paytda, CA kaliti joyida):

```bash
infra/compose/init.sh --renew-cert && cd infra/compose && docker compose up -d --force-recreate api
```

Kompyuterlarda hech narsa qilinmaydi: CA, hub kaliti va manzil o'zgarmaydi. CA kaliti shu hubniki bo'lmasa yoki joriy sertifikatni maktabning o'z CA'si bergan bo'lsa (uni maktab yangilaydi) buyruq rad etadi va eski sertifikat joyida qoladi. Hub IP'si o'zgargan bo'lsa eng osoni eski IP'ni hubga qaytarish (router'da DHCP bandlash). Iloji bo'lmasa, hubda (CA kaliti joyida):

```bash
infra/compose/init.sh --move <yangi IP> && cd infra/compose && docker compose up -d --force-recreate
```

Kompyuterlar hubni o'zlari topadi (odatda 2–5 daqiqa; hub uzoq o'chiq turgan bo'lsa u yonganidan keyin 8 daqiqagacha, [ADR 0033](../adr/0033-hub-address-change.md)), panel esa `https://<yangi IP>` da ochiladi. MeshAgent (masofadan boshqarish) eski manzilda qoladi: qayta o'rnatiladi. Sertifikat tugash sanasi (`infra/compose` ichida): `openssl x509 -in secrets/api_tls_cert -noout -enddate`. Sana:

Unutilgan panel paroli: Go hubda `docker compose run --rm api-migrate netschool-admin reset-password <username>`; NestJS hubda (H04 gacha) `docker compose run --rm api-migrate node dist/cli.mjs reset-password <username>`.

## 7. Qayta ro'yxatdan o'tkazish

Qachon: kompyuter qayta o'rnatilgan yoki diski almashtirilgan, qurilma shaxsi fayllari yo'qolgan, yozuv xato chiqarilgan, yoki hub eski zaxiradan tiklanib yangi qurilmalarni tanimayapti.

1. Panel → **Kompyuterlar**: eski yozuvni **chiqaring**. Windows xona tokeni faol qurilmani qayta kalitlamaydi (`409 conflict already_enrolled`).
2. **Kompyuterlar → Kompyuter qo'shish → Butun Windows xonasi** (`nsk_`): qisqa muddat, cheklangan son. Ish tugagach tokenni bekor qiling.
3. Kompyuterda:
   - .NET mijozi: administrator PowerShell'da, token muhit o'zgaruvchisida (buyruq satrida ko'rinmasin). Haqiqiy PC'da sinalmagan. Chiqish kodlari: [talaba paketi](../../packaging/windows/student/README.md).

     ```powershell
     $env:NETSCHOOL_ENROLL_TOKEN = Read-Host 'Token'
     .\NetSchool-Student-Setup.exe --hub https://<hub> --ca hub-ca.pem --force
     ```
   - Hali Go helper va Companion'da turgan PC: [o'rnatish qo'llanmasi](../install/windows.md) (`setup.cmd ... --force`; faqat H02 qo'llanguncha).
4. Panelda **Bog'lash** holatini tekshiring va xabar tasdig'ini ko'ring.
