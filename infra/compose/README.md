# School hub (Docker Compose, pilot)

Servislar: `postgres` (NetSchool va MeshCentral uchun **alohida** database va user), `meshcentral` (pin qilingan submodule'dan build), `api-migrate` (bir martalik migratsiya), `api` (NetSchool API, HTTPS). `init.sh` sozlagan hubda `api` va `api-migrate` — Go hub ([pastda](#go-hub-hub_implgo)).

Tashqariga faqat `api` chiqadi: `443 → 8443` (API) va `8444 → 8444` (remote session gateway, ADR 0003). MeshCentral web/admin paneli va PostgreSQL hech qanday port publish qilmaydi (spec §13). MeshCentral agent porti faqat PoC/pilot overlay'ida ochiladi (quyida).

## API ↔ MeshCentral

- API `wss://meshcentral:4430/control.ashx` ga `netschool-svc` service account bilan ulanadi. Account'ni `meshcentral` konteyneri ([entrypoint.sh](../meshcentral/entrypoint.sh)) birinchi ishga tushishda `secrets/meshcentral_service_password` bilan yaratadi va site administrator qiladi; keyingi ishga tushishlarda mavjud account'ga tegilmaydi (parol ham o'zgarmaydi).
- TLS: MeshCentral root CA'sining faqat public qismi (`root-cert-public.crt`) `meshcentral-ca` volume orqali api'ga read-only beriladi; `meshcentral-data` (private key'lar) api'ga mount qilinmaydi. Sertifikat nomi `meshcentral` ga qotirilgan — API hostname tekshiruvini o'chirmaydi.
- `api` faqat `meshcentral` healthy bo'lgach (CA fayli bor va 4430 shu CA bilan TLS javob beradi) ishga tushadi. Keyin MeshCentral uzilsa, API ishlashda davom etadi va fonda qayta ulanadi.
- `GET /api/v1/healthz` → `{"status":"ok","db":"ok","mesh":"ok","central":"disabled"}`; `mesh`: `ok` (ulangan) | `down` (ulanmagan — HTTP baribir 200) | `disabled` (`MESHCENTRAL_URL` berilmagan). `central`: `disabled` (kampus sozlamasi yo'q, oddiy hub) | `ok` (oxirgi muvaffaqiyatli sinxronlash 180 s ichida) | `stale` (undan eski, yoki kampus sozlangan lekin hali bog'lanmagan/sinxronlanmagan; HTTP baribir 200).
- Barcha servislar `hub` tarmog'ida, qat'iy subnet bilan (`HUB_SUBNET`, standart `172.31.250.0/24`; boshqa konteynerlar `HUB_DYNAMIC_RANGE`, standart `172.31.250.128/25` dan oladi). `api` qat'iy manzilda (`API_IP`, standart `172.31.250.10`) va MeshCentral `trustedProxy` aynan shu IP (`MESHCENTRAL_TRUSTED_PROXY` → `render-config.mjs`): X-Forwarded-For faqat gateway'dan ishoniladi. DNS nomi ishlatilmaydi — MeshCentral uni faqat ishga tushishda aniqlaydi, `api` esa undan keyin ko'tariladi. Maktab LAN'i bilan to'qnashsa uchala qiymatni `.env`da birga almashtiring.

## Sirlar

Yangi hub'da bir marta, hub'ning LAN IP'si (yoki DNS nomi) bilan:

```bash
infra/compose/init.sh 10.10.0.50
```

Skript `infra/compose/secrets/` (gitignored, papka 700) ichida DB va MeshCentral parollarini, lokal CA bilan imzolangan TLS sertifikatini (`api_tls_cert`, `api_tls_key`; 825 kun) va kompyuterlar ishonadigan `hub-ca.pem`ni, hamda `.env`ni (origin'lar, agent manzili, LiveKit kalitlari, yozuv kvotasi 50 GiB, `COMPOSE_FILE` bilan overlay'lar: `compose.poc.yaml`, IP berilsa `compose.media.yaml`, va Go hub `compose.go.yaml`; muhitda `UPDATE_PUBLIC_KEY` bo'lsa u ham) yaratadi. `.env` yoki sertifikat allaqachon bo'lsa hech narsaga tegmaydi. **CA maxfiy kaliti** `~/.netschool/hub-ca.key` da (`NETSCHOOL_CA_DIR`): uni oflayn zaxiralang. Sertifikat muddati tugashidan oldin `infra/compose/init.sh --renew-cert` yangisini shu CA, shu kalit va shu manzil bilan chiqaradi ([tiklash, 6-bo'lim](../../docs/handover/tiklash.md)); hub IP'si o'zgarsa `infra/compose/init.sh --move <yangi IP>` ([ADR 0033](../../docs/adr/0033-hub-address-change.md)); kalit yo'qolsa har kompyuterga yangi CA o'rnatishga to'g'ri keladi. Maktabning o'z CA'si bo'lsa `secrets/api_tls_cert`/`api_tls_key`ni u bergan sertifikat bilan almashtiring (spec §13); uni maktab CA'si yangilaydi, `--renew-cert` rad etadi.

### Windows 11'da hub

Hub WSL2 Ubuntu ichida Docker Desktop bilan ishlaydi; repo Windows diskida emas, Ubuntu'ning o'z papkasida (`~`) turadi (CRLF va sekin fayl tizimi muammolari bo'lmaydi). Administrator PowerShell'da:

```powershell
wsl --install -d Ubuntu
winget install -e --id Docker.DockerDesktop
# qayta yuklang, Ubuntu foydalanuvchisini yarating, Docker Desktop'ni bir marta ochib shartlarni qabul qiling
New-NetFirewallRule -DisplayName NetSchool-TCP -Direction Inbound -Protocol TCP -LocalPort 443,8444,4433,7881 -Action Allow
New-NetFirewallRule -DisplayName NetSchool-Media-UDP -Direction Inbound -Protocol UDP -LocalPort 7882-7897 -Action Allow
powercfg /change standby-timeout-ac 0
# Docker Desktop birinchi ochilganda firewall so'roviga "Отмена" bosilsa Windows to'sish qoidasi yaratadi (ruxsatdan ustun):
Get-NetFirewallRule -Direction Inbound -Action Block | Where-Object DisplayName -match "Docker" | Remove-NetFirewallRule
```

Ubuntu oynasida (`<IP>` — hub kompyuterining doimiy LAN IP'si):

```bash
sudo apt update && sudo apt install -y git nodejs
git clone --recurse-submodules https://github.com/humoyun-dev/net-school-v2 ~/net-school && cd ~/net-school   # yopiq ombor: GitHub kirishni so'raydi
node infra/meshcentral/upstream/agents/check-releases.js --output infra/meshcentral/agent-cache
docker version   # "Server" bo'limi chiqishi kerak: Docker Desktop ochiq va Ubuntu integratsiyasi yoqiq
infra/compose/init.sh <IP> && cd infra/compose && docker compose up -d --build
docker compose run --rm api-migrate netschool-admin bootstrap --org "Maktab" --site "Asosiy bino" --admin admin
```

Tekshirish boshqa LAN kompyuteridan: `curl --cacert hub-ca.pem https://<IP>/api/v1/healthz` → `"db":"ok","mesh":"ok"`.

- Docker Desktop faqat Windows'ga kirilgandan keyin ishga tushadi: hub kompyuteri qayta yoqilganda kimdir kirishi (yoki avtomatik kirish) va Docker Desktop'da "Start when you sign in" yoqiq bo'lishi kerak.
- Port band degan xato (`ports are not available`) bo'lsa: `netsh int ipv4 show excludedportrange protocol=udp` — ro'yxatdagi biror oraliq 7882–7897 bilan kesishayotgan bo'lishi mumkin.

## Ishga tushirish

MeshCentral image'i pin qilingan agent keshini talab qiladi, shuning uchun build oldidan repo ildizida bir marta `pnpm meshcentral:agents` ni (yoki Node bilan `node infra/meshcentral/upstream/agents/check-releases.js --output infra/meshcentral/agent-cache`) ishga tushiring.

```bash
docker compose up -d --build
docker compose run --rm api-migrate netschool-admin bootstrap --org "Maktab" --site "Asosiy bino" --admin admin
# chiqqan bir martalik parol bilan https://<PUBLIC_ORIGIN> ga kiring va parolni almashtiring
```

Parolni tiklash (oflayn): `docker compose run --rm api-migrate netschool-admin reset-password <username>`.

## PoC / pilot: test kompyuterlari (agent porti)

LAN'dagi kompyuterlarning MeshAgent'i hub'ga ulanishi uchun:

```bash
# .env: PUBLIC_ORIGIN=https://<hub-nomi>, GATEWAY_PUBLIC_ORIGIN=https://<hub-nomi>:8444,
#       MESH_AGENT_HOST=<hub-nomi yoki qat'iy LAN IP>
pnpm meshcentral:agents                       # pin qilingan agentlar (image'ga kiradi)
docker compose -f compose.yaml -f compose.poc.yaml up -d --build
```

- MeshCentral `agentPort` 4433 agent yo'llarini beradi: `agent.ashx`, relay va agent o'rnatuvchisini yuklab olish. Admin UI va `control.ashx` (4430) ochilmaydi. O'rnatuvchini `meshid`ni bilgan LAN foydalanuvchisi ham ola oladi, lekin node faqat admin bog'lagandan keyin NetSchool qurilmasi bo'ladi.
- Intel AMT MPS server'i o'chiriladi (`mpsPort: 0`), chunki u ham standart 4433'ni oladi.
- Sertifikat nomi `meshcentral.hub.internal`, nuqtali bo'lishi shart. Nuqtasiz nomda MeshCentral LAN-only rejimga o'tadi va agentga `MeshServer=local` yozadi (`meshcentral.js:1906`). API ham shu nom bilan ulanadi.
- `MESH_AGENT_HOST` agent `.msh` fayliga yoziladi (`agentAliasDNS`). DHCP'da o'zgaradigan IP ishlatmang.
- Agent serverni sertifikat hash'i (`ServerID`) bo'yicha taniydi, shuning uchun `MESH_AGENT_HOST` sertifikat nomiga mos kelishi shart emas.
- Windows o'rnatuvchisi: `docker compose exec api netschool-admin mesh-agent-installer --site "<bino>" --arch x64|arm64 --out /tmp/agent.exe`, keyin `docker compose cp api:/tmp/agent.exe .`.
- Faqat shu Mac'dan sinash uchun `MESH_AGENT_BIND=127.0.0.1`.

## O'qituvchi ekranini uzatish (P2a, ixtiyoriy)

`.env`ga `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (kamida 32 belgi, masalan `openssl rand -hex 32`) va `LIVEKIT_NODE_IP` (hub'ning maktab tarmog'idagi IP'si) yozing, keyin `docker compose -f compose.yaml -f compose.media.yaml up -d --build`. Tarmoqda TCP 7881 va UDP 7882–7897 ochiq bo'lsin. Har o'quvchi kompyuterida hub CA'si Windows ishonch omboriga o'rnatilgan bo'lishi shart ([o'rnatish qo'llanmasi](../../docs/install/windows.md)).

**Avval o'rnatilgan hub (media portlari 50000–50100 edi).** Yangi portlar joylashtirishdan **oldin** ochiq bo'lishi shart, aks holda ekran uzatishda rasm chiqmasligi mumkin (TCP 7881 zaxira yo'liga tayanmang). `main` ga merge hubni o'zi yangilaydi, shuning uchun 1-qadam merge'dan oldin bajariladi.

1. Windows hubda, Administrator PowerShell'da yangi qoidani qo'shing:

   ```powershell
   New-NetFirewallRule -DisplayName NetSchool-Media-UDP -Direction Inbound -Protocol UDP -LocalPort 7882-7897 -Action Allow
   ```

   Maktab tarmog'i qurilmalarida (VLAN yoki router filtri) ham `7882–7897/udp` ni oching.
2. Yangi versiyani joylashtiring va namoyishda rasm chiqishini tekshiring.
3. Shundan keyingina eski qoidani o'chiring: `Remove-NetFirewallRule -DisplayName NetSchool-UDP`.

## Dars fayllari (P2b)

`lesson-files` volume'i (`FILES_DIR`) tarqatilgan va topshirilgan fayllarni saqlaydi: fayl 100 MiB (`FILES_MAX_BYTES`), tashkilot jami 20 GiB (`FILES_QUOTA_BYTES`), 30 kundan keyin o'chiriladi (`FILES_RETENTION_DAYS`).

## Dars ekran yozuvi (monitoring)

Yangi ekran yozuvi standart holatda o‘chiq. Hubda imkoniyatni ochish uchun `.env`ga `RECORDINGS_ENABLED=true` yozing. Darsni boshlayotgan o‘qituvchi yoki administrator har darsda alohida ruxsat beradi. O‘quvchi ekranida yozuv to‘g‘risida hech qanday belgi ko‘rsatilmaydi (egasi qarori 2026-12-23): ogohlantirish foydalanuvchi qoidasi orqali beriladi, bu tashkilot zimmasida. Faqat video yoziladi. Ruxsat 20 soniyagacha amal qiladi va heartbeat bilan yangilanadi. Aloqa xatosi aniqlanganda yoki ruxsat tugaganda yozuv to‘xtaydi.

Yangi yozuvni o‘chirish uchun `RECORDINGS_ENABLED=false` qo‘ying. Arxiv volume’ini va `RECORDINGS_DIR`ni avvalgi joyida saqlang. Oldingi Compose o‘rnatishlarining standart arxivi `/var/lib/netschool/recordings`. Boshqa yo‘l ishlatilgan bo‘lsa, aynan o‘sha katalogni ulang. Maktab administratori **Ekran yozuvlari** sahifasida avvalgi yozuvlarni ko‘rishda davom etadi. Ko‘rish auditlanadi.

**Ko‘rish.** Kompyuterning bir darsdagi yoki bir imtihondagi (uzoq imtihonda bir kundagi) yozuvi bitta video bo‘lib ochiladi, uni istalgan joyiga surish va yuklab olish mumkin. Hub bo‘laklarni birinchi ochilishda sifatini o‘zgartirmasdan birlashtiradi: uzun kun uchun biroz kutish kerak. Bir vaqtda bitta video birlashtiriladi, boshqasi navbat kutadi. Tayyor video konteynerning vaqtinchalik `netschool-merge` papkasida turadi (ko‘pi bilan 4 ta, oxirgi ko‘rilganidan 1 soat keyin o‘chadi), shuning uchun Docker diskida bir necha kunlik video sig‘adigan bo‘sh joy qoldiring. Eski Companion’ning WebM yozuvi `.webm` bo‘lib ochiladi. Bir oraliqda ham WebM, ham MP4 bo‘lsa (kompyuter o‘sha kuni yangi mijozga o‘tgan) video hozircha ochilmaydi, yozuvning o‘zi hubda qoladi ([ADR 0030](../../docs/adr/0030-screen-recording.md)).

**Imtihon yozuvi** o‘chirilganda kompyuterda qolgan bo‘laklar ham keyin qabul qilinadi. Yozuv yoqiq kompyuter dars tugagandagi avtomatik qayta yuklashdan va NetSchool yangilanishidan chetda turadi: yangilash uchun avval imtihon yozuvini o‘chiring.

Yangilashda hubni va barcha Companion’larni yangilang. Yangi hub eski klientga yozuv ruxsatini bermaydi. **Yangilanish paytida oflayn qolgan eski Companion** avval keshlangan yo‘riqnoma bilan mahalliy yozishni davom ettirishi yoki qayta kirishda boshlashi mumkin. Hub bunday kompyuterni oflayn paytida masofadan to‘xtata olmaydi. U yangi hubga qayta ulanganda eski klient ruxsatni tozalaydi. Yangi Companion eski keshni ishga tushishda olib tashlaydi va oflayn yozishni boshlamaydi.

**Eski Companion buferida qolgan, hali yuklanmagan bo‘laklar** (`dbb4a09`) yangi hubga qabul qilinmaydi: ularda ko‘rinadigan belgi tasdig‘i (`captureMode`) yo‘q. Hub `409` qaytaradi, shuning uchun eski Companion fayllarni o‘chirmaydi: ular kompyuterda qoladi, eng eskisi 30 soniyagacha oraliqda qayta yuboriladi va yozuv holati `buffering` ko‘rinadi. Bu bo‘laklar hubga tushmaydi. **Mijoz yangilangach ular saqlanib qolmasligi mumkin:** yangi Electron rad etilganini o‘chiradi, .NET mijozi yubormaydi va profil papkasidagi 7 kundan eskisini tozalaydi. Kerak bo‘lsa, kompyuterdagi mijozni yangilashdan **oldin** `recordings-spool` papkasidan ko‘chirib oling (`D:\NetSchool\yozuvlar\<foydalanuvchi>-…` yoki `%APPDATA%\netschool-companion`).

- **Kvota:** `.env`da `RECORDINGS_QUOTA_BYTES` (bayt, hub bo'yicha jami; bo'sh — 1 TiB). Hub diskidan kichik qiling, masalan 50 GiB: `RECORDINGS_QUOTA_BYTES=53687091200`, keyin `docker compose up -d`.
- **Boshqa standart qiymatlar** (o'zgartirish uchun `api` `environment`ga qo'shing): `RECORDINGS_RETENTION_DAYS` — 7 kun, `RECORDINGS_MAX_SEGMENT_BYTES` — 32 MiB. Muddati o'tgan va kvotadan oshgan eng eski segmentlarni maintenance worker o'chiradi.
- Dars tugagach ham spool’dagi tayyor bo‘laklar yuklanishi mumkin. Hub bo‘lakning butun davomiyligini qurilmaga bergan uzluksiz ruxsat, a’zolik, darsning yakuni va saqlash muddatiga nisbatan tekshiradi. Hubda yozuv vaqtincha o‘chirilganida yuklash keyinga qoladi.
- Hub muddati o‘tgan yozuvlarni har daqiqada tozalaydi. Soatiga bir marta arxiv fayllarini DB bilan solishtiradi va DB qatori yo‘q UUID fayllarini saqlash muddati tugagach o‘chiradi. Natijalar va qayta urinishlar `api` jurnalida `RecordingsService` nomi bilan ko‘rinadi. Disk xatosida qator va uning hajmi hisobda qoladi.
- **Eski hub'dan yangilash (2026-12-20 gacha yaratilgan volume).** Eski image papkani yaratmagani uchun volume `root` egaligida qolgan va yuklash `EACCES` bilan yiqiladi (panelda bo'laklar `pending`da qoladi). Bir marta: `docker compose exec -u root api chown node:node /var/lib/netschool/recordings`. Yangi o'rnatishda kerak emas.
- **Alohida disk.** `recordings` volume'ini alohida diskka yoki NAS'ga ulang, aks holda yozuv ma'lumotlar bazasi diskini to'ldirib qo'yishi mumkin. Diskda OS shifrlashini (BitLocker/LUKS) yoqing.
- **Zaxira.** Yozuvlar faqat shu volume zaxiralansagina zaxiraga kiradi; zaxira kerak bo'lmasa, uni zaxiradan chiqarib qo'yish ham mumkin (retention baribir 7 kun).


## Dastur paketlari (P2g)

`packages` volume'i (`PACKAGES_DIR`) markaziy katalogdagi dastur fayllari va oxirgi 10 ta NetSchool relizini saqlaydi (eskilari o'zi o'chadi, ADR 0018). Bitta paket chegarasi `SOFTWARE_MAX_BYTES` (default 2 GiB). Zaxiraga shu volume ham kiradi.

**Ruxsat berilgan noshirlar.** `SOFTWARE_PUBLISHERS` bo'sh bo'lsa hech narsa tarqatilmaydi. Qiymat — imzo sertifikati thumbprint'lari, vergul bilan (`infra/compose/.env`). Thumbprint'ni Windows PowerShell'da paketdan oling va noshir nomini tekshiring:

```powershell
$s = Get-AuthenticodeSignature .\dastur.msi
$s.Status; $s.SignerCertificate.Subject; $s.SignerCertificate.Thumbprint
```

`Status` `Valid` bo'lishi shart. O'zgartirgach `docker compose up -d` bilan API qayta ishga tushiriladi.

## NetSchool'ni markazdan yangilash

1. Bir marta, reliz yig'iladigan kompyuterda: `pnpm release:keygen`. Chiqqan `UPDATE_PUBLIC_KEY=...` qatorini `infra/compose/.env`ga yozing va API'ni qayta ishga tushiring. Maxfiy kalitni (`~/.netschool/update-signing.key`) oflayn zaxiralang.
2. Har yangilanishda: `pnpm release`, keyin panelda **Dasturlar** → `.nsu` faylni yuklab, "NetSchool'ni yangilash" amalini bering.
3. Kompyuterda shu kalit bilan yig'ilgan Helper bo'lishi kerak: birinchi marta qo'lda `install.cmd` (shu relizning zip'idan).

### Kompyuterlar o'zi yangilanadi ([ADR 0034](../../docs/adr/0034-client-releases-with-hub.md))

2-qadam o'rniga `.nsu` faylni `infra/compose/releases/` ga qo'ying (hub yangilanishi bilan birga). Hub bir daqiqada uni katalogga qo'shadi va eski versiyadagi kompyuterlarga o'zi beradi: avval ko'pi bilan 5 ta, ular o'rnatgan sari ko'proqqa. Darsdagi va imtihondagi kompyuter tugashini kutadi, o'chig'i yoqilganda oladi.

- To'xtatish: panelda **Dasturlar** da shu tarqatishni bekor qiling yoki paketni katalogdan olib tashlang.
- Butunlay o'chirish: papkani bo'shating.
- Eski versiyaga qaytarish: eski kodni yangi raqam bilan qayta imzolab qo'ying.
- `UPDATE_PUBLIC_KEY` bo'sh bo'lsa ishlamaydi. Begona imzoli yoki chala nusxalangan fayl e'tiborga olinmaydi (sababi `api` log'ida).

### Avtomatik yangilash ([ADR 0032](../../docs/adr/0032-auto-update.md))

Hub kompyuterida har 5 daqiqada `scripts/auto-update/auto-update.mjs` ishlaydi. `origin/main`da yangi commit bo'lsa va quyidagi shartlarning hammasi bajarilsa: repo nusxasi `main`da va toza (kuzatiladigan fayllarda o'zgarish yo'q), lokal commit yo'q, `ci.yml`dagi hamma CI ishlari yashil, faol dars yo'q. Shunda:

1. baza zaxirasi `secrets/backup-netschool-auto-<vaqt>-<commit>.sql` (oxirgi 10 tasi saqlanadi);
2. `git merge --ff-only`, `git submodule update --init` (MeshCentral pin'i o'zgargan bo'lsa `pnpm meshcentral:agents` ham), `docker compose up -d --build`. Shu qadamlardan biri yiqilsa yoki `/api/v1/healthz` 3 daqiqa ichida HTTP 200 va JSON (`status=ok`, `db=ok`) bo'lmasa oldingi commit'ga qaytadi va shu commit'ni qayta urinmaydi (keyingi commit kutiladi);
3. kompyuter paketiga tegishli kod o'zgargan bo'lsa (`apps/companion`, `native/helper`, `packages/contracts`, `packages/domain`, reliz skriptlari, `pnpm-lock.yaml`; testlar va hujjatlar emas): `pnpm release`, `.nsu` hubga yuklanadi, yangi tarqatish yaratilgach, o'sha platforma va arxitekturadagi, qolgan qurilmalari yangi tarqatishga kirgan eski yangilanishlar bekor qilinadi (dars paytida kompyuter yangilanmaydi), GitHub Release (`netschool-<versiya>`, `.nsu` va zip).

Git almashishidan oldin boshlang'ich commit, maqsad commit va tiklash bosqichi diskka yoziladi. Hub uzilsa keyingi ishga tushishda shu bosqich davom etadi. Kompyuter relizi tekshirilgan commitning alohida, toza Git nusxasida yig'iladi. SQL zaxirasi vaqtinchalik faylga oqim bilan yoziladi va to'liq tugagach nomlanadi.

Talablar: `gh` (GitHub'ga kirgan), Docker, Node/pnpm, `secrets/admin_password`, `secrets/hub-ca.pem`, imzo kaliti `~/.netschool/update-signing.key`. Log: `~/.netschool/auto-update/auto-update.log` (faqat o'zgarishlar va kutish sabablari). Tekshirish: `node scripts/auto-update/auto-update.mjs --dry-run` (hech narsa o'zgartirmaydi).

**macOS (launchd):** `scripts/auto-update/uz.netschool.auto-update.plist`dagi `__NODE__` (`which node`), `__REPO__` (repo yo'li), `__PATH__` (`node`, `pnpm`, `docker`, `gh`, `git` papkalari), `__HOME__`ni almashtirib `~/Library/LaunchAgents/`ga qo'ying, keyin `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/uz.netschool.auto-update.plist`. O'chirish: `launchctl bootout gui/$(id -u)/uz.netschool.auto-update`. `COMPOSE_FILE` hubdagi compose fayllariga mos bo'lsin.

**Linux (systemd):** `netschool-auto-update.service` (`Type=oneshot`, `User=<repo egasi>`, `WorkingDirectory=<repo>`, `Environment=COMPOSE_FILE=...`, `ExecStart=/usr/bin/node scripts/auto-update/auto-update.mjs`) va `OnUnitActiveSec=5min` li `.timer`.

Qo'lda ish qilayotganda (boshqa branch, o'zgartirilgan fayllar) skript hech narsa qilmaydi, faqat log'ga sababni yozadi.

## Bir nechta kampus (P3c, ixtiyoriy)

Kampus hub'i markazga holat va audit tarixini yuboradi, markaz uni faqat o'qish uchun ko'rsatadi ([ADR 0023](../../docs/adr/0023-campus-hubs.md)). Ulanish faqat kampusdan markazga (HTTPS); kampus NAT ortida bo'lishi mumkin. Oddiy bitta hub o'rnatmasi bu bo'limga muhtoj emas.

**Markaz.** Hech narsa sozlanmaydi: butun tashkilot IT admini panelda **Kampuslar** sahifasida kampus nomini kiritib bir martalik juftlash tokenini oladi (24 soat, faqat bir marta ko'rsatiladi). Tokenni kampus adminiga xavfsiz kanal bilan bering. Markaz sertifikatini kampus tekshiradi: kampusdagi `CENTRAL_URL` xosti markaz TLS sertifikatida (SAN) bo'lishi va sertifikat kampusga pin qilingan CA (`secrets/central_ca`) bilan imzolangan bo'lishi shart.

**Kampus** (ikkinchi, mustaqil compose hub; yuqoridagi "Sirlar" va "Ishga tushirish" xuddi shunday bajariladi):

```bash
cd infra/compose
cp /path/to/markaz-ca.pem secrets/central_ca   # markaz TLS sertifikatini imzolagan CA (pin); tizim CA lari ishlatilmaydi
chmod 644 secrets/central_ca
mkdir -p secrets/campus && chmod 700 secrets/campus
# Linux'da konteyner `node` (uid 1000) shu katalogga yozadi: sudo chown 1000:1000 secrets/campus
echo 'CENTRAL_URL=https://markaz.universitet.uz' >> .env   # faqat origin
# .env dagi COMPOSE_FILE oxiriga `:compose.campus.yaml` qo‘shing (avtomatik yangilash yoqilgan bo‘lsa uning launchd/systemd muhitiga ham).
# `-f` bilan yurgizmang: keyingi oddiy `docker compose up` markaz sozlamasini jimgina tushirib qoldiradi.
docker compose up -d --build
docker compose exec api netschool-admin campus-join --token <token>
```

Ikki haqiqiy compose hub orasida bu tartib (va Linux'dagi `chown`) hali sinab ko'rilmagan.

- `CENTRAL_URL`, `CENTRAL_CA_FILE` (`/run/secrets/central_ca`) va `CAMPUS_KEY_FILE` (`/var/lib/netschool/campus/hub.key`) `compose.campus.yaml` da; uchalasi birga majburiy, biri yo'q bo'lsa API ishga tushmaydi.
- `campus-join` Ed25519 kalit yaratadi, tokenni markazga beradi va `central_link` qatorini yozadi. **Maxfiy kalit `secrets/campus/hub.key` da (0600) — sir:** `secrets/` gitignored, repoga, loglarga va zaxira nusxalarga ochiq qo'yilmaydi. Kalit fayli bor bo'lsa `campus-join` uni ustidan yozmaydi (chiqish kodi 2), allaqachon bog'langan bo'lsa ham to'xtaydi (1). API qayta ishga tushirishsiz bog'lanishni o'zi ko'radi.
- Tekshirish: `healthz` `central` `ok` bo'ladi (birinchi sinxronlashgacha, ~1 daqiqagacha, `stale`); markaz panelida kampus "Kampuslar" da ko'rinadi. Xato sababi `central_link.last_error` da va API logida. To'g'ri kalit bilan doimiy `central hub answered 401 unauthenticated` odatda soatlar 30 s dan ko'p farq qilishini bildiradi: qayta bog'lamang (yangi hub ostida audit tarixi boshidan boshlanadi), ikkala hub'da NTP'ni tuzating. Soati og'gan yoki markazda revoke qilingan kampusning snapshot'i katta bo'lsa (so'rov tanasi 64 KB dan oshsa), markaz 401 emas, 413 `validation_failed` qaytaradi (1-bo'lakdagi imzodan oldingi tana tekshiruvi): sabab xuddi shu, soatni yoki bekor qilinganligini tekshiring.
- Kampus markazsiz ishlashda davom etadi; aloqa tiklangach tarix yo'qolmasdan yetib boradi. Markaz 180 s dan eski holatni "eskirgan" deb belgilaydi.

**Markazdan amal (ixtiyoriy, 2-bo'lak).** Butun tashkilot IT admini markaz panelida **Kampuslar** → kampus tafsilotida **Amallar** bo'limidan quvvat amalini (o'chirish, qayta yuklash, uxlatish, yoqish; bino, xona yoki kompyuterlar, soni tasdiqlanadi) yoki bino bazaviy siyosatini yuboradi ([ADR 0024](../../docs/adr/0024-campus-actions.md)). Kampusda alohida sozlama yo'q: `campus-join` (yoki yangilangan kampusning birinchi sinxronlashi) `_central` xizmat foydalanuvchisini yaratadi — kirish mumkin emas, amallar shu nom bilan bajariladi va kampus auditida "markaz nomidan" deb ko'rinadi. Amal kampusga keyingi sinxronlashda (≤ 60 s) yetadi; 10 daqiqada yetmasa yoki kampus javob bermasa `expired`. **Yangilash tartibi: avval markaz hub'ini, keyin kampuslarni** (yangi kampus eski markazning qat'iy sxemalarida yiqiladi). Kampus admini `_central` foydalanuvchisini panelda yoqmasligi va uning parolini o'zgartirmasligi kerak. Oflayn `netschool-admin reset-password _central` ham `disabledAt`ni tozalaydi va uni kirish mumkin bo'lgan tashkilot adminiga aylantiradi — buni qilmang. Kampus admini uni panelda yoqishi yoki parolini tiklashi ham mumkin; shundan keyin undan kelgan kampus audit yozuvlari markaz qilganini isbotlamaydi.

**Markazdan dastur (ixtiyoriy, 3-bo'lak).** Kampus **Amallar** bo'limidagi **Dastur o'rnatish** turi bilan butun tashkilot IT admini markaz katalogidagi paketni (MSI: o'rnatish/o'chirish; NetSchool yangilanishi: faqat yangilash) tanlangan bino, xona yoki kompyuterlarga yuboradi (partiya hajmi va soni tasdig'i bilan; `update` uchun `software.publish` ham kerak). Kampus faylni markazdan o'zi yuklaydi, SHA-256 ni tekshiradi, o'z qoidalari bilan katalogiga qo'shadi va o'z rollout'i bilan tarqatadi; jarayon (yuklash / tarqatish, sonlar) markaz ro'yxatida ko'rinadi ([ADR 0025](../../docs/adr/0025-campus-software.md)). Buning uchun **kampus** hub'ida sozlangan bo'lishi shart: `PACKAGES_DIR` (paket katalogi, volume), `SOFTWARE_PUBLISHERS` (ruxsat berilgan noshirlar) va NetSchool yangilanishi uchun `UPDATE_PUBLIC_KEY` (markazdagi bilan **bir xil** reliz kaliti). Aks holda amal kampusda `rejected` bo'ladi. Yuklash `sync`ni to'xtatmaydi, lekin katta fayl sekin tarmoqda uzoq davom etadi va kampusda disk joyi kerak; uzilib qolgan `.central-*` vaqtinchalik fayllarni (paket katalogida) qo'lda o'chiring. **Yangilash tartibi:** avval markaz, keyin kampuslar.

**Qayta bog'lash (kalit yo'qolgan, hub qayta o'rnatilgan yoki `campus-join` 201 dan keyin yiqilgan).** Eski hub shu tashkilotning bino ID'larini ushlab turadi, shuning uchun avval uni bekor qilish shart (ADR 0023, R2):

1. Markaz panelida **Kampuslar** ro'yxatida shu kampus qatoridagi «⋯» menyusida **Kampusni uzish** (tasdiqlang; holat **Uzilgan** bo'ladi, kalit darhol ishlamaydi). Yangi juftlash tokeni yarating.
2. Kampusda eski bog'ni va kalitni o'chiring:

   ```bash
   docker compose exec postgres psql -U netschool -d netschool -c 'delete from central_link'
   docker compose exec api rm /var/lib/netschool/campus/hub.key
   ```
3. Yangi token bilan qayta bog'lang (yangi kalit yaratiladi):

   ```bash
   docker compose exec api netschool-admin campus-join --token <yangi token>
   ```

   Bino ID'lari yangi hub'ga o'tadi; kampus audit tarixi yangi hub ostida boshidan keladi, eski yozuvlar bekor qilingan hub'da qoladi.

Kalit o'g'irlangan bo'lsa ham xuddi shu tartib: avval markazda bekor qilish.

## Cheklovlar

- MeshCentral `autoBackup` o'chiq: backup rejasi (NetSchool DB + MeshCentral DB + MeshCentral data/sertifikatlar) alohida vazifa (spec §13).
- `secrets/meshcentral_service_password` ni almashtirish mavjud account parolini o'zgartirmaydi (entrypoint account'ni faqat yo'q bo'lsa yaratadi). Parol MeshCentral to'xtagan holatda CLI bilan yangilanadi; image `ENTRYPOINT` argumentlarni e'tiborsiz qoldiradi, shuning uchun `--entrypoint node`:

  ```sh
  docker compose stop api meshcentral
  # Avval yangi parol (min 16, har sinfdan 1) secrets/meshcentral_service_password ga yoziladi (boshi/oxirida bo'sh joysiz).
  docker compose run --rm --entrypoint node meshcentral meshcentral.js \
    --datapath /opt/meshcentral/meshcentral-data --resetaccount netschool-svc \
    --pass="$(tr -d '\r\n' < secrets/meshcentral_service_password)"
  docker compose up -d
  ```

  CLI xatoda ham 0 bilan chiqadi: `api` loglarida MeshCentral'ga ulanish xatosi yo'qligini tekshiring.

## Go hub (`HUB_IMPL=go`)

`compose.go.yaml` overlay'i `api` va `api-migrate` servislarini NestJS o'rniga Go image'ida ([hub-go.Dockerfile](hub-go.Dockerfile)) ishga tushiradi. `HUB_IMPL` degan o'zgaruvchi yo'q: Go hub overlay bilan tanlanadi. Servis nomi, IP, portlar, sirlar, volume'lar va boshqa overlay'lar o'zgarmaydi.

O'tishdan oldin quvvat jadvallarining vaqt mintaqalarini tekshiring (NestJS ishlab turganda):

```bash
docker compose exec postgres psql -U netschool -d netschool -c 'SELECT id, timezone, enabled, next_run_at FROM power_schedules'
```

- NestJS (Node 24.24.0 image'i) API orqali qabul qiladigan 637 mintaqa nomining hammasini (`PST`, `IST`, `SystemV/*` ham) Go hub qabul qiladi. Qo'lda bazaga yozilgan noto'g'ri nomli jadval Go'da to'xtaydi (`next_run_at` bo'shaydi, logda `power schedule ... stopped`): panelda uni o'chirib, yangidan yarating (panel qoidani tahrirlamaydi).
- Vaqt bazasi: Go image'i Alpine'ning `tzdata` paketini, NestJS esa Node ichidagi nusxani ishlatadi; ikkalasi ham image yig'ilgan paytdagi versiya. 2026-12-22 da o'lchangan (2026f va 2026e, 637 nom, 2026–2030 yillar har soatda): faqat `America/Havana` va `Cuba` farq qiladi, 2026-11-01 dan boshlab 1 soat (Go jadvali UTC bo'yicha 1 soat oldinroq ishlaydi). Shunday jadval bo'lsa NestJS'ga qaytishda u bir kechada ikki marta (1 soat oraliq bilan) ishlashi mumkin.
- `tzdata` qo'shilishidan oldin yig'ilgan Go image'ini ishlatmang (pastdagi `--build` uni qayta yig'adi): undagi 2025c bazasida 13 nom farq qiladi va NestJS'dan o'tish kechasida `America/Vancouver`, `America/Edmonton`, `America/Winnipeg` jadvali ikki marta ishlaydi.

1. `.env` dagi `COMPOSE_FILE` oxiriga `:compose.go.yaml` qo'shing (yangi hubda `init.sh` buni o'zi yozadi). Avtomatik yangilash yoqilgan bo'lsa uning launchd/systemd muhitidagi `COMPOSE_FILE` ga ham qo'shing — u `.env` dan ustun, aks holda keyingi yangilanish NestJS'ga qaytaradi.
2. `docker compose up -d --build`.
3. Orqaga qaytish: `compose.go.yaml`ni `COMPOSE_FILE` dan olib tashlab, yana `docker compose up -d --build`.

- Image'da `hub`, `netschool-admin`, migratsiyalar va panel bor; uid 1000 (NestJS'dagi `node` bilan bir xil), shuning uchun mavjud volume va `secrets/campus` egaligi o'zgarmaydi. Build kontekstiga faqat [ruxsat ro'yxati](hub-go.Dockerfile.dockerignore) kiradi.
- Boshqaruv buyruqlari nomi va parametrlari bir xil, `node dist/cli.mjs` o'rniga `netschool-admin`:

  ```bash
  docker compose run --rm api-migrate netschool-admin bootstrap --org "Maktab" --site "Asosiy bino" --admin admin
  docker compose run --rm api-migrate netschool-admin reset-password <username>
  docker compose exec api netschool-admin mesh-agent-installer --site "<bino>" --arch x64|arm64 --out /tmp/agent.exe
  docker compose exec api netschool-admin campus-join --token <token>
  ```

- `PGSSLMODE: disable`: compose `postgres`i ichki tarmoqda TLS'siz (NestJS ham shunday ulanadi), Go drayveri esa aks holda TLS talab qilib ishga tushmaydi. Tashqi PostgreSQL ishlatsangiz buni o'chirib, `sslmode=verify-full` va CA'ni bering.
- `HUB_WORKERS_OWNER=go` shu overlay'da: fon ishlari Go'da, NestJS ishlamaydi. `lesson-files` va `recordings` volume'lari (NestJS'dagi o'shalar) ulangan bo'lishi shart. Har birida arxiv belgisi `.netschool-archive` bo'ladi ([apps/hub-go/README.md](../../apps/hub-go/README.md) "Arxiv hajmi belgisi"): yangi o'rnatishda yoki fayllari bor volume'da uni hub o'zi yozadi; belgi ham, fayl ham yo'q, bazada esa qatorlar bo'lsa (volume ulanmagan bo'lishi mumkin) ogohlantiradi va qatorlarni o'chirmaydi.
- Gateway (8444) va miniatura kadrlari jarayon xotirasida: Go hub'ning **bitta** nusxasi ishlasin (bir nechtasi uchun quyidagi bo'lim).

## Bir nechta Go shlyuzi: thumbnail yo'llari bitta shlyuzga mahkamlanadi

Go hub (`HUB_IMPL=go`) oldida bir nechta shlyuz (nusxa) turganda quyidagi yo'llar ingress'da **doim bitta, belgilangan shlyuzga** yo'naltirilishi shart (ikkinchisi shu yo'llar uchun sovuq zaxira):

- `/api/v1/device/thumbnails` (qurilma: imzolangan POST va WS),
- `/api/v1/lessons/*/thumbnails/stream` va `/api/v1/rooms/*/thumbnails/stream` (o'qituvchi/admin WS),
- `/api/v1/lessons/*/devices/*/thumbnail` (oxirgi kadrni o'qish).

Sabab: miniatura kadrlari va "kuzatilmoqda" hisoblagichi faqat jarayon xotirasida turadi (kadr hech qachon DB'ga yozilmaydi). Qurilma A shlyuzga, o'qituvchi B shlyuzga ulansa o'qituvchi kadr ko'rmaydi; darssiz admin kuzatuvi B da turib A ning `IsWatched` ini yoqmaydi, shuning uchun qurilma POST'i 409 oladi. Heartbeat'ning "rasm yubor" yo'riqnomasi esa mahkamlashni talab qilmaydi: kuzatuv metama'lumoti umumiy `thumbnail_watches` jadvalida (kadr emas). Hech qaysi holat xato bilan bildirilmaydi. Sticky (manzil bo'yicha) balansirovka yetmaydi: qurilma va o'qituvchi turli manzildan keladi. Lesson/room bo'yicha xeshlash ham ishlamaydi: qurilma ingest yo'lida dars yoki xona yo'q.

HAProxy misoli (TLS ingress'da ochiladi; sinov konfiguratsiyasi `apps/api/test/migration/go-message-fixture.ts` dagi `startPinnedIngress`):

```
frontend classroom
  bind :443 ssl crt /etc/ssl/hub.pem alpn http/1.1
  acl pinned_path path_reg ^/api/v1/(device/thumbnails|lessons/[^/]+/(thumbnails/stream|devices/[^/]+/thumbnail)|rooms/[^/]+/thumbnails/stream)/?$
  use_backend pinned if pinned_path
  default_backend shared
backend pinned
  server hub1 hub1:8443 ssl verify required ca-file /etc/ssl/ca.pem
  server hub2 hub2:8443 ssl verify required ca-file /etc/ssl/ca.pem backup
backend shared
  balance roundrobin
  server hub1 hub1:8443 ssl verify required ca-file /etc/ssl/ca.pem
  server hub2 hub2:8443 ssl verify required ca-file /etc/ssl/ca.pem
```

Belgilangan shlyuz o'chsa `backup` server ishga tushadi: xotiradagi kadrlar yo'qoladi, qurilmalar qayta ulanadi (kadr TTL 10 s). Kadrni PostgreSQL NOTIFY orqali shlyuzlar orasida uzatib bo'lmaydi (8 KB chegarasi, kadr DB orqali o'tmasligi kerak). Faol thumbnail shlyuzi 1 tadan ko'p bo'lishi uchun nusxalararo uzatish alohida vazifa (reja: Task 17). `/rtc` (LiveKit signal) bu qoidaga kirmaydi: u holatsiz tunnel; upstream compose ichidagi oddiy `http://livekit:7880` (Nest `signal-proxy.ts` kabi), hub'ning o'z TLS'i tashqariga beriladi.

## Brauzer extension'i (P2c)

Extension do'konga (Chrome Web Store, Edge Add-ons) unlisted chiqarilgach `.env`ga 32 harfli ID'larni yozing va `api`ni qayta ishga tushiring: `NETSCHOOL_EXTENSION_ID_CHROME`, `NETSCHOOL_EXTENSION_ID_EDGE`. Bo'sh bo'lsa Helper extension'ni majburan o'rnatmaydi (panelda `extension_unpublished`). Tartib: [runbook A](../../docs/poc/results/windows-x64-2026-11-12-policy-manual.md).
