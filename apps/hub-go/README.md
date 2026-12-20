# Mustaqil Go hub

Standart rejimda hub HTTPS orqali `/api/v1/healthz` marshrutiga xizmat qiladi. Har bir `GET` va `HEAD` so‘rovida PostgreSQL bazasida `SELECT 1` bajariladi. Baza javob bersa HTTP 200, ulanish yoki so‘rov xatosida HTTP 503 qaytadi. `mesh` va `central` doim `disabled`. `MESHCENTRAL_URL` yoki `CENTRAL_URL` berilsa, prototip ishga tushmaydi.

Go 1.26 bilan `apps/hub-go` katalogidan ishga tushiring. Quyidagi yo‘llarni mahalliy test bazasi, sertifikat va kalitga moslang. Sertifikatning SAN maydonida `127.0.0.1` IP manzili bo‘lishi kerak.

```sh
export DATABASE_URL='host=/var/run/postgresql dbname=netschool_test user=netschool_test'
export TLS_CERT_FILE=/path/to/test-server.crt
export TLS_KEY_FILE=/path/to/test-server.key
go run ./cmd/hub
```

Standart manzil `127.0.0.1:9443`. Boshqa manzil va port uchun `HUB_ADDR` ishlatiladi. Boshqa terminalda server sertifikatini imzolagan CA bilan tekshiring.

```sh
curl --cacert /path/to/test-ca.crt -i https://127.0.0.1:9443/api/v1/healthz
```

Javobdagi `x-correlation-id` so‘rovdagi yagona, 8–64 belgili lotin harflari, raqamlar va chiziqchalardan iborat qiymatni saqlaydi. Boshqa hollarda yangi UUIDv4 qaytadi.

`HEAD` uchun holat kodi, JSON turi, `Content-Length` va kuchsiz `ETag` ayni holatdagi `GET` bilan bir xil. Javob tanasi bo‘sh. Baza sog‘lom bo‘lsa, mos `If-None-Match` bilan `304` qaytadi. Baza uzilsa, shu so‘rov ham `503` oladi.

Nest sinov hubi bilan taqqoslanganda tanasiz `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` va `TRACE` uchun `404` qaytdi. Javobdagi `error.code` qiymati `not_found`, `error.message` qiymati `Not found`, `error.correlationId` esa javob sarlavhasidagi identifikatorga teng. Sog‘liq marshruti Nest’ning kiruvchi JSON tanasini tekshirish va hajmini cheklash middleware’ini qo‘llamaydi. Ulanish sarlavhalarini har bir HTTP server o‘zi boshqaradi.

Ctrl+C yoki SIGTERM yangi ulanishlarni to‘xtatadi va joriy so‘rovlar tugashini 10 soniyagacha kutadi.

## B01. Dars xabarini yetkazish

`HUB_MESSAGE_PROTOTYPE=1` ikki qurilma marshrutini yoqadi. O‘qituvchi odatdagi NestJS hubida dars ochadi va `message.show` yuboradi. Go jarayoni ayni PostgreSQL bazasidan xabarni oladi. Sinov qurilmasi uchun bitta yetkazish yo‘lini tanlang. WSS bilan ishlaydigan qurilmada eski Companion buyruq so‘rovini parallel ishga tushirmang.

- `GET /api/v1/device/messages/ws` mahalliy mijozdan imzolangan WSS ulanishini qabul qiladi. Brauzer Origin sarlavhasi rad etiladi. Har matnli JSON kadrda bitta v1 `DeviceCommand` keladi. Qurilmaning joriy kaliti, tashkiloti, sayti, xonasi va faol darsdagi a’zoligi har yetkazishda tekshiriladi. Bitta ulanish besh daqiqagacha ochiq turadi.
- `POST /api/v1/device/commands/{commandId}/receipt` imzolangan JSON orqali `acknowledged`, `succeeded` yoki sababli `failed` holatini qabul qiladi. Muvaffaqiyatli javob `204`. Mijoz imzoni to‘ldiruvchi belgilarsiz base64url ko‘rinishida yuboradi. Qayta urinishda o‘sha buyruq ID si va yangi imzo vaqtini ishlatadi. Bir xil yakuniy tasdiq qo‘shimcha hodisa yaratmaydi. [Imzo shartnomasi](../../docs/adr/0005-devices-enrollment.md)
- PostgreSQL tranzaksiyasi tugagach, `NOTIFY` faqat qurilma ID sini uzatadi. Go hubi avval obunani ochadi, keyin saqlangan navbatni tekshiradi. Ishora yo‘qolsa, har besh soniyada qayta o‘qiydi. Tasdiqsiz uzilgan mijoz qayta ulanganda o‘sha ID ni oladi. Qurilmada bir amalni takror bajarmaslik uchun mijoz o‘z natijasini saqlashi kerak.

Repo ildizidan Go, .NET 10 SDK, pnpm va alohida PostgreSQL bilan sinang. `TEST_DATABASE_URL` yangi sinov bazasi yaratish huquqiga ega bo‘lishi kerak. Test yangi bazaga sxemani va [laboratoriya triggerini](prototype/message-notify.sql) o‘zi qo‘llaydi, so‘ng bazani olib tashlaydi.

```sh
export MIGRATION_GO_HUB="$(mktemp -d)/netschool-hub"
(cd apps/hub-go && go build -o "$MIGRATION_GO_HUB" ./cmd/hub)
pnpm exec vitest run --project migration
pnpm exec vitest run --project load apps/api/load/go-message.load.ts
```

Qo‘lda sinashda oldindan migratsiya qilingan alohida laboratoriya bazasiga repo ildizidan `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/hub-go/prototype/message-notify.sql` buyrug‘ini bajaring. B01 bitta Go jarayonida ishlaydi. Hubni qayta ishga tushirib, `HUB_MESSAGE_PROTOTYPE` ni olib tashlash tajriba marshrutlarini yopadi. Ko‘p shlyuz o‘rtasida qurilma ulanishini boshqarish va mavjud qurilmalarni bosqichma-bosqich ko‘chirish keyingi bosqichda sinaladi.
