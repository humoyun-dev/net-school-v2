# Mustaqil Go hub

Standart rejimda hub HTTPS orqali `/api/v1/healthz` va `/api/v1/me` marshrutlariga xizmat qiladi. `/me` NestJS yaratgan `__Host-ns_sid` sessiyasini o‘qiydi, uni NestJS kabi yangilaydi yoki o‘chiradi va javobni `Cache-Control: no-store` bilan qaytaradi. Har bir `GET` va `HEAD` so‘rovida PostgreSQL bazasida `SELECT 1` bajariladi. Baza javob bersa HTTP 200, ulanish yoki so‘rov xatosida HTTP 503 qaytadi. `mesh` va `central` doim `disabled`. `MESHCENTRAL_URL` yoki `CENTRAL_URL` berilsa, prototip ishga tushmaydi.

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

Nest sinov hubi bilan taqqoslanganda tanasiz `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` va `TRACE` uchun `404` qaytdi. Javobdagi `error.code` qiymati `not_found`, `error.message` qiymati `Not found`, `error.correlationId` esa javob sarlavhasidagi identifikatorga teng. Ulanish sarlavhalarini har bir HTTP server o‘zi boshqaradi.

Barcha yo‘llar `httpx.Mux` quvuridan o‘tadi. Tartib Nest’dagi bilan bir xil: correlation ID, `application/json` tanani 64 KiB gacha o‘qish va tekshirish, marshrut, Origin, sessiya va parol almashtirish talabi. Shuning uchun katta tana `413`, buzilgan JSON esa `400` oladi. Bu javoblar `404`, `403` va `401` dan oldin keladi. O‘zgartiruvchi so‘rovdagi `Origin` `PUBLIC_ORIGIN` ga teng bo‘lishi kerak (`PUBLIC_ORIGIN` majburiy). Qurilma yo‘llari Origin va cookie tekshirmaydi. Go ko‘chirgan yo‘llar [`tests/migration/go-routes.txt`](../../tests/migration/go-routes.txt) da yoziladi. NestJS bilan baytma-bayt solishtirish `apps/api/test/migration/go-pipeline.e2e.ts` da.

## Old eshik va NestJS’ga uzatish

`HUB_NEST_UPSTREAM` berilsa, hub brauzer va qurilmalar uchun yagona kirish nuqtasi bo‘ladi. Go o‘zi ko‘chirgan yo‘llarga o‘zi javob beradi, qolgan barcha HTTP so‘rovlar va WebSocket upgrade’lar (`/api/v1/device/thumbnails`, miniatura oqimlari, `/rtc/*`) NestJS’ga uzatiladi. Uzatilgan so‘rovning tanasini Go o‘qimaydi: `400`, `413`, Origin va sessiya tekshiruvini NestJS o‘zi bajaradi. Javob, jumladan `Set-Cookie`, `ETag` va baytlar, o‘zgarishsiz qaytadi. Uzatilgan so‘rovlarda hubning 10 soniyalik o‘qish va yozish taymautlari o‘chiriladi, shuning uchun long-poll, yuklash va oqimlar kesilmaydi. Buning o‘rniga so‘rov tanasi uchun tanaffus chegarasi qo‘yiladi: ketma-ket ikki o‘qish orasida 30 soniyadan ko‘p jimlik bo‘lsa (`nestproxy.BodyIdleTimeout`), so‘rov uziladi va mijoz `408 validation_failed` (`Request body timed out`) oladi. Muddat har muvaffaqiyatli o‘qishdan keyin yangilanadi, shuning uchun uzoq, lekin to‘xtamaydigan yuklash o‘tadi. 30 soniya Node’ning standart `headersTimeout` qiymati (60 s) yarmi. Tana tugagach muddat olib tashlanadi. Jami tana hajmini Go cheklamaydi (katta yuklashlar uchun); javob tomonini upstream, ya’ni NestJS cheklaydi (Node `requestTimeout` 300 s). Shuningdek sarlavhalarni o‘qishni `ReadHeaderTimeout` (5 s) himoya qiladi.

| O‘zgaruvchi | Ma’nosi |
| --- | --- |
| `PUBLIC_ORIGIN` | Brauzer hubga ulanadigan origin (`https://hub.school.lan`). **Majburiy**: NestJS `config.ts` bilan bir xil qoida (yo‘lsiz `https://host[:port]`, kichik harf, `:443` yozilmaydi), aks holda hub ishga tushmaydi. Go o‘zi xizmat qiladigan o‘zgartiruvchi so‘rovlarda `Origin` shunga teng bo‘lishi shart, ekran uzatish `wss:` manzili ham shundan olinadi. NestJS’dagi `PUBLIC_ORIGIN` bilan bir xil bo‘lishi kerak. |
| `HUB_NEST_UPSTREAM` | NestJS ning ichki HTTPS manzili, masalan `https://api:8443`. Bo‘sh bo‘lsa uzatish yo‘q va ko‘chirilmagan yo‘l `404` oladi. `https` bo‘lmasa hub ishga tushmaydi. |
| `HUB_NEST_CA` | NestJS sertifikatini tekshiradigan CA fayli (PEM). `HUB_NEST_UPSTREAM` bilan birga majburiy. Server nomi upstream URL’idan olinadi, sertifikat shu nomga yozilgan bo‘lishi kerak. TLS tekshiruvi o‘chirilmaydi. |

NestJS yetib bo‘lmasa, Go `503 upstream_unavailable` konvertini so‘rovning correlation ID si bilan qaytaradi. Go o‘zi ko‘chirgan yo‘llar bunga qaramay ishlaydi.

Mijoz IP manzili: Go mijozning `X-Forwarded-For` sarlavhasini olib tashlaydi va o‘zi ko‘rgan soket manzilini yozadi. NestJS bu sarlavhaga faqat soket manzili `TRUSTED_PROXY_ADDRESSES` (vergul bilan ajratilgan IP lar, standart bo‘sh) ro‘yxatida bo‘lsa ishonadi. Login endi Go’da, shuning uchun login cheklovi Go’ning soket manzili bo‘yicha ishlaydi (`X-Forwarded-For` e’tiborga olinmaydi); NestJS’ning o‘z hisoblagichi loginni ko‘rmaydi.

## Kirish va foydalanuvchilar

`POST /auth/login`, `/auth/logout`, `/auth/password` va `/users` yo‘llari (`GET`, `POST`, `PATCH /:userId`, `POST /:userId/password-reset`, `POST /:userId/roles`, `DELETE /:userId/roles/:assignmentId`) Go’da. Yo‘llarni `identity.Routes` beradi, `cmd/hub` faqat yo‘l ro‘yxatlarini yig‘adi; xizmatlar `httpx.APIError` qaytaradi, `httpx.Respond` uni Nest konvertiga yozadi. Sessiyani o‘qish `session` paketida (`httpx` unga bog‘liq, `identity` ga emas). Parol xeshi NestJS bilan bir xil: `scrypt$32768$8$1$<tuz>$<kalit>` (base64url), `golang.org/x/crypto/scrypt`. Nest yaratgan xesh Go’da, Go yaratgani Nest’da tekshiriladi; sessiya cookie `__Host-ns_sid` ikkala serverda ishlaydi. Tekshiruv zod sxemalarining nusxasi (umumiy primitivlar `httpx/validate.go`, foydalanuvchi qoidalari `identity/validate.go`): qat’iy obyekt, uzunlik Unicode kod nuqtalarida, `trim` JS qoidasi bilan, UUID zod 4 qoidasi bilan.

Login cheklovi (IP bo‘yicha 60 soniyada 30 urinish) jarayon xotirasida, Nest’dagi kabi: ikki Go nusxasi alohida sanaydi. Hub oldida PROXY protokolisiz L4 balansirovshchik tursa, hamma mijoz bitta kalitga tushadi. Hisob qulfi (10 xato, 15 daqiqa) bazada, shuning uchun nusxalar orasida umumiy. Bir vaqtda scrypt’lar soni 4 ta bilan cheklangan (Node libuv havzasi kabi, har biri 32 MiB). Login va parol amallari mijoz uzilsa ham tugaydi, aks holda uzib yuborilgan urinish xatolar hisoblagichiga tushmay qolardi.

Fon ishchilari: NestJS’da `HUB_WORKERS_OWNER=go` bo‘lsa outbox, maintenance, quvvat va kampus sinxronlash ishchilari ishga tushmaydi (standart `nest`). MeshCentral principal reconciler’i Go’ga ko‘chmaguncha NestJS’da qoladi. Go ayni o‘zgaruvchini o‘qiydi: `go` bo‘lsa Go nusxalari outbox ishchisini yuritadi (pastda, «Buyruqlar va outbox»). Go outbox’da `notify.*` va `media.close` ni, maintenance’ni to‘liq bajaradi (pastda, «Maintenance»); `remote.revoke` (Task 15) hali Go’da yo‘q, shuning uchun u ko‘chmaguncha ishlab chiqarishda `nest` qoldiring (quvvat va kampus sinxronlash ishchilari ham Task 13/14 gacha NestJS’da) (`/events` endi Go’da va `nest` rejimida ham kechikmaydi, pastdagi «Hodisalar»).

## Tashkilot, saytlar, xonalar va audit jurnali

`GET|POST /sites`, `PATCH /sites/:siteId`, `GET|POST /sites/:siteId/rooms`, `PATCH /rooms/:roomId`, `GET /rooms/:roomId/teachers`, `PUT|DELETE /rooms/:roomId/teachers/:userId` (`organization` paketi), `GET /rooms/:roomId/devices` (`devices`) va `GET /audit-events` (`auditlog`; yozuvchi `audit` da qoladi, chunki `httpx` uni import qiladi) Go’da. Nomdosh sayt yoki xona `409 conflict` (`name_taken`), yaroqsiz, begona yoki noma’lum id `403 scope_denied` (mavjudlik oshkor bo‘lmasin) va denied audit yoziladi; xona o‘qituvchisini biriktirish `room.assign_teacher` ruxsati va saytdagi `teacher` roli talab qiladi (`409 not_a_teacher`).

Xona qurilmalari ro‘yxatida Companion aloqasi 30 soniya oynasi bilan hisoblanadi (`online`/`stale`/`never`), capability’lar helper hisoboti (90 soniyadan yangi bo‘lsa) va faol dars bloklash holatidan `devices.Effective` orqali Nest `effectiveCapabilities` kabi qayta hisoblanadi. Hisobot va audit `details` jsonb matni `internal/jsonord` bilan o‘qiladi: kalit tartibi PostgreSQL jsonb tartibida (uzunlik bo‘yicha), butun son kalitlar JS obyekti kabi avval, sonlar JS `Number` kabi. MeshAgent holati hali hisoblanmaydi (MeshCentral adapteri Go’da yo‘q): bog‘langan qurilma `unknown`, bog‘lanmagani `unbound`. Adapter ko‘chirilganda `devices.Roster` ga tayyor `agents` xaritasi beriladi.

`GET /audit-events` so‘rovi Express 5 kabi (Node `querystring`) o‘qiladi: `limit[]=2` oddiy noma’lum kalit, takrorlangan kalit esa massiv bo‘lib rad etiladi; `limit` JS `Number()` qoidasi bilan (`1e1`, `0x10`, bo‘shliq). Tartib Nest’dagidek: tekshiruv (400), ruxsat (403), keyin cursor (400). Cursor `[at::text, id]` ning base64url ko‘rinishi, shuning uchun mikrosekund yo‘qolmaydi.

## Darslar, dars siyosati va ekran namoyishi

`POST /rooms/:roomId/lessons`, `GET /rooms/:roomId/lessons/active`, `GET /lessons/:lessonId`, `POST /lessons/:lessonId/end` va qayta ishga tushirish yo‘llari (`GET /rooms/:roomId/restart`, `POST|DELETE /lessons/:lessonId/restart`) `lessons` paketida. `GET|PUT /lessons/:lessonId/policy` `policy` paketida (hozircha faqat dars qatlami; `If-Match` bilan, kanonik JSON SHA-256 hash, pattern’lar `NormalizePattern` orqali normallashadi). `POST|DELETE /lessons/:lessonId/show`, `POST /lessons/:lessonId/show/renew` va `GET /device/show` `media` paketida, `GET /media` ham shu yerda (`{ enabled }`). `GET /device/show/status` hali NestJS’da (old eshik uzatadi).

- Dars tugashi bitta tranzaksiyada: dars yopiladi, qurilmalar bo‘shaydi, ochiq buyruq nishonlari bekor bo‘ladi, yordam so‘rovlari (`helprequests`) va masofaviy sessiyalar (`remotesessions`) yopiladi, `media.close` outbox’ga yoziladi. Qator lock’lari xona lock’idan oldin olinadi (`events.LockRooms`). Yangi dars shu xona va qurilmalarning kutilayotgan qayta yuklashini bekor qiladi va yetib bormagan ogohlantirishni qaytaradi.
- Outbox’ga qator yoziladi (`events.Enqueue`). Standart holatda (`HUB_WORKERS_OWNER=nest`) qatorlarni NestJS ishchisi oladi; `go` bo‘lsa Go ishchisi `notify.*` va `media.close` ni bajaradi, `remote.revoke` (Task 15) kutadi («Buyruqlar va outbox»). Shunga o‘xshash yarim ko‘chirilgan joylar kodda `shortcut:` izohi bilan belgilangan.
- Yozuvga ruxsat: `RECORDINGS_ENABLED=true` bo‘lmasa `recordingAuthorized` bilan boshlash `409 capability_unavailable`. `lesson_recording_grants` qatorlarini faqat qurilma yurak urishi yozadi (darslar yo‘llari tegmaydi).
- LiveKit: `LIVEKIT_URL` (faqat ichki `http://host:port`, NestJS bilan bir xil qoida), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (kamida 32 belgi; `*_FILE` ham o‘qiladi). Token HS256 JWT, 10 daqiqa, `nbf` 10 soniya oldin. Xona yaratish `media.RoomService` orqali, 5 soniya chegara; sinovlarda soxta LiveKit.
- `golang.org/x/net/idna` (WHATWG host qoidasi) uchun `golang.org/x/text` `go.mod` ga bilvosita bog‘liqlik sifatida qo‘shildi (x/net ning o‘z bog‘liqligi, oflayn keshda bor).
- Go va TS kodining bir xilligi `tests/migration/lesson-vectors.json` bilan sinaladi: `node scripts/migration/lesson-vectors.ts` uni qayta hosil qiladi.

## Baza migratsiyalari

`migrate.Up(ctx, db, dir)` `apps/api/drizzle` fayllarini NestJS’dagi drizzle-orm 0.45.4 migratori kabi qo‘llaydi: `meta/_journal.json` tartibida, `drizzle.__drizzle_migrations(id, hash, created_at)` jadvali bilan (`hash` fayl matnining sha256 qiymati, `created_at` jurnaldagi `when`), `--> statement-breakpoint` bo‘yicha bo‘lib, hammasi bitta tranzaksiyada. Faqat jurnaldagi oxirgi `created_at` dan yangi `when` qo‘llanadi, shuning uchun NestJS bilan Go bir bazani navbat bilan migratsiya qila oladi va ikkinchisi hech narsa qilmaydi. Go o‘zi DDL yozmaydi: sxema `apps/api/src/db/schema.ts` va drizzle-kit orqali o‘zgaradi.

| O‘zgaruvchi | Ma’nosi |
| --- | --- |
| `HUB_MIGRATE` | `1` bo‘lsa hub tinglashdan oldin migratsiyalarni qo‘llaydi, xato bo‘lsa ishga tushmaydi. Standart o‘chiq: hozircha NestJS ishga tushishda migratsiya qiladi. |
| `HUB_MIGRATIONS_DIR` | `apps/api/drizzle` katalogi. `HUB_MIGRATE=1` bilan birga majburiy. |

Sxema, jurnal jadvali va oxirgi `created_at` ni o‘qish tranzaksiya ichida, `pg_advisory_xact_lock` dan keyin bajariladi. Shuning uchun `HUB_MIGRATE=1` bilan bir vaqtda ishga tushgan ikki Go nusxasi ketma-ket migratsiya qiladi, ikkinchisi hech narsa qilmaydi. Drizzle/NestJS migratorida qulf yo‘q: Go va NestJS bir vaqtda migratsiya qilsa, ikkinchisi duplikat obyekt xatosi bilan to‘xtaydi va hech narsa yozmaydi. Shuning uchun NestJS bilan Go ni bir vaqtda ishga tushirmang. Zaxirani tiklash tekshiruvi: [migration-restore.md](../../docs/poc/migration-restore.md).

Ctrl+C yoki SIGTERM yangi ulanishlarni to‘xtatadi va joriy so‘rovlar tugashini 10 soniyagacha kutadi.

## Buyruqlar va outbox

`POST /lessons/:lessonId/commands`, `GET /commands/:commandId`, `GET /device/commands` (long-poll), `POST /device/commands/:commandId/receipt` va `GET /device/messages/ws` `commands` paketida; qurilma tomoni (navbatni olish, WSS sessiyasi, tasdiq) `receipts` paketida.

- Buyruq NestJS `commands.service.ts` kabi: kalit (`Idempotency-Key`), qat’iy tana (`message.show` 1–500, `overlay.lock` xabari ≤ 200 belgi kod nuqtalarida, `overlay.unlock` bo‘sh; `targetDeviceIds` 1–200 takrorsiz UUID, `ttlSeconds` 10–600), ruxsat (`command.issue` faqat dars egasi yoki admin), saqlangan javob, a’zolik (katta-kichik harf farq qiladi), so‘ng bitta tranzaksiyada nishonlar, overlay holati, `command.created` voqeasi, `notify.devices`/`notify.rooms` va audit. Birinchi javob Nest `view` tartibida, takror jsonb tartibida (Nest ham shunday). A’zosiz darsga `overlay.unlock` Nest’da drizzle xatosi bilan `500`, Go ham `500` beradi.
- Long-poll (`wait` 0–25, JS `Number()` qoidasi bilan): obuna navbatni o‘qishdan oldin ochiladi, kutish paytida DB ulanishi ushlanmaydi, mijoz uzilsa kutish to‘xtaydi. Hubning 10 soniyalik o‘qish/yozish taymautlari shu so‘rov uchun `wait + 10 s` ga suriladi. Navbat qoidasi Nest `#take` bilan bir xil (`receipts.Deliverable`): muddati o‘tmagan `pending`/`sent`, 60 soniyadan beri natijasiz tasdiqlangan `file.deliver` (qayta beriladi va keyingi daqiqagacha jim) va faol dars; yopilgan darsdan faqat qayta yuklash ogohlantirishi (`message.show`). `pending` → `sent` har nishonga voqea va `notify.rooms` bilan.
- Uyg‘otish PostgreSQL ishoralari bilan, shuning uchun kutuvchi qaysi hub nusxasida turganidan qat’i nazar uyg‘onadi: `command_targets` triggeri navbatga kirgan yoki undan chiqqan qurilma ID sini `ns_message_target` ga, Go outbox ishchisi `notify.devices` ni `ns_notify_devices` ga yuboradi. Triggerlar, `ns_message_gateway_seq` va `ns_message_sessions` jadvali `apps/api/drizzle/0045_message_sessions.sql` (drizzle-kit) va qo‘lda yozilgan `0046_message_notify.sql` da. LISTEN qayta ulansa barcha kutuvchilar navbatni qayta o‘qiydi.
- WSS: imzolangan ulanish long-poll yetkazadigan barcha turlarni bitta-bittadan, seq tartibida yuboradi; ack kelguncha navbat boshi qoladi, qayta berilgan `file.deliver` shu ulanishda ham yoziladi. Brauzer Origin sarlavhasi rad etiladi, bitta ulanish 5 daqiqagacha ochiq. Kadr yozishdan oldin aynan shu nishon, sessiya, enrollment va dars holati qator qulflari ostida qayta tekshiriladi: avval commit bo‘lgan bekor qilish kadrni to‘sadi. Mijoz kadrni olib, tasdiq yuborishdan oldin uzilsa, qayta ulanishda ayni buyruq ID si yana keladi, shuning uchun mijoz o‘z natijasini saqlashi kerak.
- Qurilmada bitta transport — mijoz qoidasi, server uni majburlamaydi: mijozlar standart holatda long-poll ishlatadi; WSS bilan ishlaydigan qurilmada long-poll’ni parallel yurgizmang. Ikkalasi birga ishlasa ham buyruq ikki marta bajarilmaydi: D bosqichi mijozining `OutcomeStore` i natijani `commandId` bo‘yicha saqlaydi, tasdiqlar idempotent. Bir qurilma uchun bitta WSS sessiyasi: boshqa shlyuzdagi parallel ulanish `409`.
- Xona chegarasi: yetkazish Nest kabi faqat nishon holatiga qaraydi, kompyuter xonadan ko‘chsa yoki retire qilinsa NestJS (`devices.service.ts` `#leaveLesson`) a’zolikni yopib, ochiq nishonlarni shu tranzaksiyada bekor qiladi. Go buyruq bergan tranzaksiya a’zolik qatorlarini `device_id` tartibida `FOR NO KEY UPDATE` bilan qulflaydi (bir darsdagi buyruqlar navbatga turadi, overlay buyruqlari deadlock bo‘lmaydi): ko‘chirish undan keyin kelsa yangi nishonlarni ham bekor qiladi, oldin kelsa ko‘chgan kompyuter nishon bo‘lmaydi (`go-commands.e2e.ts` poyga sinovlari). Go ko‘chirish va retire (`devices.Admin`, `leaveLesson`) Nest bilan bir xil sweep va lock tartibini bajaradi: devices → lesson_devices → yordam/sessiya qatorlari → xona lock’i → command_targets; Go Issue bilan har ikki tartibda Go’ning o‘zi orqali sinalgan. NestJS Issue ham endi a’zolarni shu tartibda qulflaydi, shuning uchun aralash Nest/Go buyruqlari va ko‘chirishlari navbatga turadi.
- Tasdiq NestJS kabi har buyruq turi uchun: `acknowledged`, `succeeded` yoki sababli `failed`, muvaffaqiyat `204`, terminal holatni boshqasi bilan almashtirish `409`. Imzo to‘ldiruvchisiz base64url; qayta urinishda o‘sha buyruq ID si va yangi imzo vaqti ishlatiladi. Bir xil yakuniy tasdiq qo‘shimcha voqea yaratmaydi. [Imzo shartnomasi](../../docs/adr/0005-devices-enrollment.md)

Outbox ishchisi (`workers`): `HUB_WORKERS_OWNER=go` bo‘lsa har Go nusxasi `workers.Run` bilan `pg_try_advisory_lock(hashtext('netschool.worker.outbox'))` ni olishga urinadi; qulfni alohida ulanishda ushlagan bitta nusxa 250 ms da tick qiladi, boshqalari zaxirada. Qulf ulanishi uzilsa PostgreSQL qulfni bo‘shatadi va zaxira nusxa uni olib davom etadi. Claim, lease (30 s), qayta urinish (1 s dan 60 s gacha), 10 urinishdan keyin to‘xtatish va bir batch’da 16 handler NestJS `outbox.worker.ts` bilan bir xil. Outbox’ga yozilgan tranzaksiya commit bo‘lgach trigger `ns_outbox` ishorasini beradi va ishchi intervalni kutmaydi (Nest `Outbox.kick()` o‘rnida); bekor qilingan tranzaksiya na qator, na ishora qoldiradi. Go faqat o‘zi bajaradigan mavzularni oladi: `notify.devices`, `notify.rooms` va `media.close` (LiveKit `DeleteRoom`, 404 muvaffaqiyat, 5 s; ekran uzatish o‘chiq bo‘lsa no‘l amal, `roomName`siz qator xato). `remote.revoke` (Task 15) qatorlari o‘z handler’i ko‘chguncha kutadi; `notify.rooms` ishorasini (`ns_notify_rooms`) Go `/events` tinglaydi (pastdagi «Hodisalar»).

## Qurilmalar va ro‘yxatdan o‘tish

`enrollments` paketi: `POST /enrollments`, `POST /enrollments/batch`, `POST /enrollments/chromeos`, `POST /enrollments/chromeos/:tokenId/revoke`, `DELETE /enrollments/:enrollmentId`, `GET /sites/:siteId/enrollments[/chromeos]` va qurilma tomonidagi `POST /enrollments/claim`. `devices` paketi: `GET /sites/:siteId/devices`, `PUT /devices/:deviceId/room`, `DELETE /devices/:deviceId` va imzolangan kanal `POST /device/heartbeat`, `PUT /device/capabilities`, `PUT /device/helper/status`, `GET /device/helper/lock-state`, `GET /device/mesh-agent`. Barchasi NestJS `devices/*` bilan bir xil javob baytlari va baza oqibatlari (`go-devices.e2e.ts` ssenariysi).

- Claim: tekshiruv (zod `claimRequestSchema`, `capabilityReportSchema` zod chiqishi sifatida saqlanadi), so‘ng IP bo‘yicha cheklov (`CLAIM_THROTTLE`: 30/daqiqa, jarayon xotirasida), proof va helper kaliti tokenni sarflashdan oldin, keyin tranzaksiya. Kalit va proof Node `Buffer.from(…, 'base64url')` kabi o‘qiladi (`deviceauth.DecodeBase64URL`), kanonik Ed25519 SPKI DER talab qilinadi.
- Helper yo‘llari `X-Ns-Signer: helper` va qurilmaning helper kaliti bilan (`deviceauth.VerifyHelper`, alohida `helper_last_signed_ts`). Helper holati zod chiqishi kabi saqlanadi: noma’lum kalitlar tashlanadi, yaroqsiz `features`/`inventory` hisobotni rad etmaydi. Panel ko‘rinishidagi daraja `HELPER_STATUS_FRESH_MS` (90 s) bilan.
- Heartbeat overlay lease’ini, ochiq yordam so‘rovini, jonli ko‘rsatuvni va siyosat ishorasini (`policy.HintOf`) beradi; `?recording=visible-lesson` va `RECORDINGS_ENABLED=true` bo‘lsa ruxsatli darsda `lesson_recording_grants` ni Nest `#grantRecording` kabi yozadi yoki uzaytiradi.
- `GET /device/mesh-agent`: `devices.MeshAgentSource` interfeysi orqali. shortcut: haqiqiy manba MeshCentral adapteri bilan Task 15 da; ungacha `cmd/hub` manba bermaydi va yo‘l Nest’dagi kabi `409 capability_unavailable`. Kesh (10 daqiqa, umumiy yuklash), qurilma bo‘yicha 5/soat cheklov, default domain bog‘lash va auditlar soxta manba bilan `meshagent_pg_test.go` da sinalgan. Lock-state’dagi `meshAgentOnline` ham Task 15 gacha `null` (`Presence.AgentOnline`).

## Hodisalar, thumbnail va media signal

`GET /events` (`eventsapi` paketi: `events` ni `lessons`, `commands`, `remotesessions` va `helprequests` import qiladi, shuning uchun yozish tomoni `events` da, o‘qish tomoni alohida), `GET /lessons/:lessonId/devices/:deviceId/thumbnail`, `GET /media` va `POST /device/thumbnails` Go’da. Quyidagi WS yo‘llari ham Go’da (old eshik NestJS’ga uzatmaydi): `GET /device/thumbnails` (qurilma imzosi bilan JPEG qabul qilish), `GET /lessons/:lessonId/thumbnails/stream` va `GET /rooms/:roomId/thumbnails/stream` (o‘qituvchi/admin oqimi), `/rtc/*` (LiveKit signal proksisi, faqat `LIVEKIT_URL` berilsa). WS rad etishlari Nest `refuse` kabi bo‘sh tanali xom holat (JSON konvertsiz): oqimda 403 Origin, 401 sessiya, 403 parol almashtirish, audit qilingan 403 doira, 409 dars faol emas; qabulda 401 imzo, 409 doira. Upgrade’siz oddiy GET Nest’dagidek 404 `not_found`.

`/events` long-poll: `after` yo‘q bo‘lsa snapshot, bor bo‘lsa cursor’dan keyingi (≤ 500) voqea; `wait` (0–25) bo‘sh sahifada kutadi. Obuna birinchi o‘qishdan oldin ochiladi, kutish paytida DB ulanishi ushlanmaydi, mijoz uzilsa kutish to‘xtaydi (o‘qish/yozish muddati `wait` + 10 s ga suriladi). Uyg‘otish PostgreSQL `ns_notify_rooms` ishorasi bilan (`notify.rooms` outbox qatorini Go ishchisi bajarsa), shuning uchun kutuvchi voqeani yozgan nusxadan boshqasida turishi mumkin; LISTEN qayta ulansa hamma kutuvchi qayta o‘qiydi. NestJS ishchisi (`HUB_WORKERS_OWNER=nest`) ishorani chiqarmaydi, shuning uchun jarayonga bitta markaziy so‘rovchi (`eventsapi.Poll`) kutuvchisi bor xonalarning `max(seq)` ini bitta so‘rov bilan `HUB_EVENTS_POLL_MS` oralig‘ida o‘qiydi va o‘zgargan xonani uyg‘otadi: so‘rovlar soni kutuvchilar soniga bog‘liq emas (sekundiga `1000/HUB_EVENTS_POLL_MS`). Standart: `nest` ishchilari bilan 1000 ms, `HUB_WORKERS_OWNER=go` bilan 30000 ms (ishora asosiy yo‘l, so‘rovchi faqat zaxira). Saqlash muddati tekshiruvi javob qaytishidan oldin bir marta. Cursor `after` ni JS `Number()` kabi qayta yozadi (`007` → `"7"`, 17–18 raqam float64 ga yaxlitlanadi); saqlash muddati o‘tgan cursor `resync` snapshot oladi; `data` jsonb tartibida (`internal/jsonord`).

Kadrlar (`thumbnails`) faqat jarayon xotirasida: har qurilmaning oxirgi kadri 10 s, DB’ga, outbox’ga, auditga va logga yozilmaydi. Qabul qoidasi bitta: qurilmaning faol darsi, aks holda admin xona oqimi kuzatayotgan bo‘lsa dars tashqarisi, aks holda 409. JPEG POST’ning limiti 262144 bayt (`httpx.AuthenticateDeviceRaw`: parser imzodan oldin ishlaydi, katta tana imzosiz ham 413; JSON 64 KiB chegarasi bunga tegmaydi). Oqim qurilma kadrini 16 bayt UUID bilan beradi, har qurilmadan ≤ 1 kadr/s; sekin klientda yozilmagan baytlar 1 MiB dan oshsa kadr tashlanadi. Oqim sessiyasi har 30 s qayta tekshiriladi (4401, 4410), qurilma soketi har 5 s a’zolikni (4409), bitta qurilmada bitta soket (4000). `/rtc` faqat tokenli (so‘rov satri yoki `Authorization: Bearer`) GET WebSocket upgrade’ni uzatadi (upstream compose ichidagi oddiy `http://livekit:7880`, Nest `signal-proxy.ts` kabi; TLS hub’ning o‘zida), panel cookie’sini olib tashlaydi, LiveKit’ning boshqa HTTP yo‘llariga tunnel emas.

**Mahkamlash qoidasi (majburiy, bir nechta shlyuzda):** `/device/thumbnails`, `/device/heartbeat`, `*/thumbnails/stream` va `*/devices/*/thumbnail` yo‘llari ingress’da doim bitta belgilangan shlyuzga ketadi, ikkinchisi shu yo‘llar uchun sovuq zaxira (HAProxy misoli va sabab: `infra/compose/README.md`; sinov: `go-events.e2e.ts` «pinned gateway»). Aks holda kadr va kuzatuv hisoblagichi turli shlyuzda qoladi: o‘qituvchi kadr ko‘rmaydi, darssiz POST 409 oladi, xato bildirilmaydi. Kadrni PostgreSQL orqali uzatish mumkin emas (kadr DB’ga tushmaydi, NOTIFY 8 KB).

shortcut: kadr do‘koni va kuzatuv hisoblagichi jarayonga xos (Nest ham shunday): bir shlyuzga ulangan qurilma va boshqasiga ulangan o‘qituvchi bir-birini ko‘rmaydi. Go heartbeat darssiz qurilmaga `Hub.Watch.IsWatched` bo‘yicha «rasm yubor» deydi (`go-events.e2e.ts`), shuning uchun heartbeat ham thumbnail shlyuziga mahkamlanadi; NestJS heartbeat’i o‘z (bo‘sh) kuzatuvini o‘qiydi.

Ishga tushishda hub avval bazani 10 soniya ichida tekshiradi: ulanib bo‘lmasa yoki `ns_message_sessions`/`ns_message_gateway_seq` yo‘q bo‘lsa (0045/0046 qo‘llanmagan), aniq xabar bilan chiqadi; LISTEN ham 10 soniya bilan cheklangan, ulanish xatolari logga yoziladi. Eski B01 prototipi SQL qo‘lda qo‘llangan laboratoriya bazasida 0045/0046 dan oldin uning obyektlarini o‘chiring (`DROP FUNCTION ns_wake_message_target() CASCADE; DROP TABLE ns_message_sessions; DROP SEQUENCE ns_message_gateway_seq;` — CASCADE triggerlarni ham olib tashlaydi), aks holda migratsiya «already exists» bilan to‘xtaydi.

Repo ildizidan Go, pnpm va alohida PostgreSQL bilan sinang. `TEST_DATABASE_URL` yangi sinov bazasi yaratish huquqiga ega bo‘lishi kerak; sinov yangi bazaga migratsiyalarni qo‘llaydi, so‘ng bazani olib tashlaydi.

```sh
export MIGRATION_GO_HUB="$(mktemp -d)/netschool-hub"
(cd apps/hub-go && go build -o "$MIGRATION_GO_HUB" ./cmd/hub)
pnpm exec vitest run --project migration
pnpm exec vitest run --project load apps/api/load/go-message.load.ts
```

### Ikki shlyuzni lokal tekshirish

Ikki Go jarayoni bitta bazani ishlatadi. Har shlyuz PostgreSQL bilan ishlash uchun 16 tagacha ulanishni saqlaydi. Shulardan bittasi nazorat ulanishi: u `pg_advisory_lock(<shlyuz maydoni>, <ns_message_gateway_seq>)` sessiya qulfini ushlaydi va `application_name` i `netschool-b01-control:<raqam>`. `LISTEN` uchun yana bitta alohida ulanish ishlatiladi. Qurilma ulanganida `ns_message_sessions` ga shlyuz va sessiya ID si yoziladi (qurilma uchun ko‘pi bilan bitta qator). Shu kalit bilan boshqa shlyuzga parallel ulanish birinchi egasi tirik bo‘lsa `409` oladi. Jarayon halok bo‘lganda yoki nazorat ulanishi uzilganda PostgreSQL qulfni bo‘shatadi va boshqa shlyuz egalikni darhol oladi (muddat kutilmaydi), tasdiqsiz buyruqni avvalgi ID si bilan qayta yuboradi. Enrollment kaliti almashganda yangi kalit bilan imzolangan ulanish yangi sessiya oladi, eski sessiyaning yopilishi yangi qatorni o‘chira olmaydi. Fixture’dagi `hub.startGateway()` ikkinchi shlyuzni ochadi, `go.kill()` tanlangan jarayonni to‘xtatadi.

Yuqoridagi muhit o‘zgaruvchilari bilan repo ildizidan bajaring. HAProxy o‘rnatilgan bo‘lsa, ikkinchi buyruq ayni TLS manzilida asosiy shlyuzdan zaxirasiga o‘tishni tekshiradi.

```sh
pnpm exec vitest run --project migration apps/api/test/migration/go-two-gateways.e2e.ts
MIGRATION_HAPROXY="$(command -v haproxy)" pnpm exec vitest run --project migration apps/api/test/migration/go-ingress.e2e.ts
B01_TWO_GATEWAYS_SIZE=3000 pnpm exec vitest run --project load apps/api/load/go-two-gateways.load.ts
```

Yuk sinovi lokal PostgreSQL talab qiladi. Avval 60 yoki 300 ta mijoz bilan ham ishlatish mumkin. 3 000 ta mijoz uchun test jarayoni va Go shlyuzi har biri 3 000 dan ortiq ochiq fayl deskriptoriga muhtoj. Zarur bo‘lsa shu terminalda `ulimit -n 8192` qo‘ying. Sinov ikkala shlyuzga jami 30 ta sinf oluvchisi va 2 970 ta boshqa xona qurilmasini ulaydi. Sinf avval 20 ta xabar oladi. Bitta shlyuz to‘xtatilgach, uzilgan yarmi ikkinchisiga qaytadi. Tiklanish vaqtida bitta va tiklanishdan keyin yana 20 ta xabar tekshiriladi. JSON natijasida bazaga yozilgan ACK vaqti, HTTP javobi, p95, p99 va eng kech tasdiq bor.

### Bir vaqtda 100 xonaga xabar

Har bir xonada alohida o‘qituvchi 30 ta qurilmaga matn yuboradi. Har xonadan 15 ta qurilma birinchi shlyuzga, 15 tasi ikkinchisiga ulanadi. Tayyorlash va WSS ulanishlari o‘lchovdan oldin tugaydi. `B01_CAMPUS_ROOMS` uchun 2, 10 yoki 100 ni tanlang. Yuqoridagi `MIGRATION_GO_HUB` va lokal `TEST_DATABASE_URL` kerak. Alohida CA bilan PostgreSQL TLS ishlatilsa, `PGSSLROOTCERT` orqali CA faylini ko‘rsating.

```sh
ulimit -n 16384
B01_CAMPUS_ROOMS=100 pnpm exec vitest run --project load --maxWorkers=1 apps/api/load/go-campus-messages.load.ts
```

`B01_CAMPUS` JSON satrida har bir xona va butun kampus uchun p95, p99, eng kech javob hamda javobsiz qurilmalar soni chiqadi. Boshlanish nuqtasi o‘qituvchining HTTPS so‘rovi. Sinov WSS kadri, bazadagi qabul tasdig‘i va ikkala HTTPS 204 javobini alohida hisoblaydi. Xato yoki yo‘qolgan xabar sinovni yiqitadi. 100 xonada `success` yetkazish va saqlash tekshiruvlari natijasini, `campusAckTarget.met` esa barcha 3 000 tasdiq uchun p95 ≤ 250 ms mezoni bajarilganini ko‘rsatadi.

### Maintenance

`workers.Maintenance` (`maintenance.worker.ts`): `HUB_WORKERS_OWNER=go` bo‘lsa har Go nusxasi `workers.Run` bilan `hashtext('netschool.worker.maintenance')` qulfini oladi, qulfni ushlagan bitta nusxa har 1 s tick qiladi (Nest bilan bir xil). Tick tartibi va xato qoidalari Nest’nikidek: avval buyruq nishonlari muddati (xatosi tick’ni to‘xtatadi), so‘ng «yordamchi» qadamlar (hisob amali, rollout, taqiq istisnosi, kampus amali, ko‘rsatuv) — biri yiqilsa qolganlari ishlayveradi va xato oxirida qaytariladi; keyin muddati o‘tgan darslarni `EndLesson(timeout)` bilan yopish (shu orada yopilgan dars `conflict` sifatida o‘tkazib yuboriladi), muddati o‘tgan masofaviy sessiyalarni `lease_expired` bilan yopish va daqiqada bir marta tozalash (idempotentlik kalitlari 1 kun, bajarilgan outbox 1 kun, voqealar 7 kun, dars fayllari `FILES_RETENTION_DAYS`, yozuvlar `RECORDINGS_RETENTION_DAYS` va `RECORDINGS_QUOTA_BYTES`; arxiv papkasini skanerlash soatiga bir marta). Ko‘rsatuv lease’i (30 s) va taqdim etuvchining yurak urishi (60 s) `media.Service.ExpireShows` da.

Sozlamalar (`config.ts` bilan bir xil nom, qoida va standart): `FILES_DIR` (bo‘sh bo‘lsa fayl tozalash o‘tkazib yuboriladi), `FILES_RETENTION_DAYS` (30), `RECORDINGS_DIR` (`/var/lib/netschool/recordings`), `RECORDINGS_RETENTION_DAYS` (7), `RECORDINGS_QUOTA_BYTES` (2^40). Egasini `go` ga o‘tkazishdan oldin Go jarayoni NestJS bilan bir xil fayl va yozuv papkalarini ulashi shart: papka ulanmagan bo‘lsa qatorlar saqlanadi (papka yo‘q yoki belgi faylisiz bo‘sh papka: pastdagi «Arxiv hajmi belgisi»). Yozuvlar tozalashi Nest yuklash yo‘li bilan bir xil `pg_advisory_xact_lock(7310002)` ostida yuradi.

shortcut: hisob, rollout, taqiq, kampus, fayl va yozuv qadamlarining SQL’i hozircha `workers/maintenance_*.go` da (tegishli modul paketlari Task 12–14 da keladi); o‘sha vazifalar ularni modul paketiga ko‘chiradi, tick tartibi o‘zgarmaydi. Quvvat (`power.worker.ts`) va kampus sinxronlash ishchilari Task 13/14 da, `remote.revoke` Task 15 da.

#### Arxiv hajmi belgisi (`.netschool-archive`)

Hub arxiv hajmisiz (volume ulanmay) ishga tushsa `FILES_DIR` va `RECORDINGS_DIR` bo‘sh, lekin mavjud papka bo‘ladi (Dockerfile yaratadi). Nest’dagidek "fayl yo‘q (ENOENT) = o‘chgan" deb o‘qilsa, tozalash `deleting` qatorlarini (fayllarda esa muddati o‘tgan qatorlarni) o‘chirib yuboradi, haqiqiy fayllar esa hajmda yetim bo‘lib qoladi. Shuning uchun Go tozalashi belgi fayliga tayanadi: papkada `.netschool-archive` bo‘lsa ENOENT "o‘chgan" hisoblanadi (Nest bilan bir xil). Belgi yo‘q bo‘lsa: bazada fayli bo‘lishi kerak qatorlar (yozuvlar: `ready` yoki `deleting`; fayllar: `ready`) yo‘q bo‘lsa yoki papkada arxiv fayllari (UUID yoki `.upload-<UUID>`) bor bo‘lsa belgi tozalash o‘tishida yoziladi; qatorlar bor-u papka bo‘sh bo‘lsa belgi yozilmaydi, yo‘q fayllar uchun qatorlar o‘chirilmaydi (dars fayllari tozalashi o‘sha o‘tishda to‘liq o‘tkazib yuboriladi), logda har o‘tishga bir ogohlantirish chiqadi. Fayl mavjud bo‘lsa o‘chirish belgidan qat’i nazar ishlaydi. Hajm haqiqatan bo‘sh bo‘lsa (fayllar yo‘qolgan) egasi `touch <papka>/.netschool-archive` qiladi. Belgi `HUB_WORKERS_OWNER=go` ga o‘tishdan oldin hajm ulanishining o‘rnini bosmaydi, faqat himoya.
