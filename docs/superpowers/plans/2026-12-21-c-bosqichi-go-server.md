# C bosqichi: Go server · amalga oshirish rejasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** NestJS v1 API, fon ishchilari, MeshCentral adapteri va sessiya shlyuzini `apps/hub-go` ga ko‘chirish. Har bir yo‘lning HTTP kodi, JSON baytlari, ETag, audit va baza holati NestJS bilan bir xil bo‘lishi kerak. C bosqichi oxirida hub NestJS jarayonisiz ishlaydi.

**Architecture:** Strangler usuli qo‘llanadi: hubga kiradigan yagona eshik Go bo‘ladi. Go o‘zi ko‘chirgan yo‘llarga o‘zi javob beradi. Qolgan HTTP va WS so‘rovlari CA bilan tekshiriladigan ichki HTTPS orqali NestJS’ga uzatiladi (`HUB_NEST_UPSTREAM`). Ikkala server bitta PostgreSQL’dan foydalanadi. Sxema `apps/api/drizzle` fayllarida qoladi, Go o‘zi DDL yozmaydi. Har bir ko‘chirilgan guruh `apps/api/test/migration/go-<guruh>.e2e.ts` sinovi bilan qabul qilinadi. Bu sinovda Go NestJS’ga uzatmasdan ishga tushadi, shuning uchun ko‘chirilmagan yo‘l `404` qaytaradi va sinov yiqiladi.

**Tech Stack:** Go 1.26 standart kutubxonasi (`net/http` ServeMux naqshlari, `database/sql`), `lib/pq`, `gorilla/websocket`. Sinovlar vitest migration loyihasi, PostgreSQL 17 va TLS’da yuradi.

**Spec:** [28 haftalik ish jadvali](2026-12-21-dotnet-go-ish-jadvali.md), C01–C08. Xatti-harakat bo‘yicha asosiy manba `feat/dotnet-go-migration` HEAD’idagi NestJS kodi. Har vazifada ko‘chiriladigan Nest fayllari ko‘rsatilgan. [Bajarilgan ishlar va dalillar](2026-12-20-dotnet-go-migratsiya.md)

**B06 haqida:** C bosqichi B06 qaroridan oldin boshlanadi. Bu egasining 2026-12-21 dagi qarori. Fizik Windows qabul sinovlari oxirida birga o‘tkaziladi. Ular yopilmaguncha B06 va 18 mezon «ochiq» deb yoziladi.

## Global Constraints

- Shox faqat lokal: `feat/dotnet-go-migration` push va merge qilinmaydi. `main` ga merge qilish hub va kompyuterlarga avtomatik joylashtirishni ishga tushiradi.
- Go 1.26.12 `GOPROXY=off` va faqat o‘qiladigan `netschool-gomod` kesh bilan yig‘iladi. `go.mod` dagi kutubxonalar (`gorilla/websocket`, `lib/pq`, `x/net`) va oflayn keshdagi `golang.org/x/crypto` v0.61.0 (faqat scrypt uchun) ishlatiladi. Boshqa yangi bog‘liqlik qo‘shilmaydi.
- TLS tekshiruvi hech qachon o‘chirilmaydi. NestJS, MeshCentral va LiveKit’ga ulanish CA fayl orqali tekshiriladi, `InsecureSkipVerify` taqiqlanadi.
- O‘qituvchi API’sida ixtiyoriy shell yoki skript bajarilmaydi.
- Har bir biznes yozuvida `organization_id`, kerak bo‘lsa `site_id` bor. Sxema o‘zgarishi faqat `apps/api/src/db/schema.ts` va drizzle-kit orqali qilinadi.
- Kadrlar (thumbnail, ekran, yozuv) DB, outbox va auditga yozilmaydi.
- Xato konverti: `{"error":{"code","message","reason"?,"correlationId"}}`. Kodlar va HTTP holatlari `apps/api/src/common/errors.ts` dagi `ERROR_STATUS` bilan mos. Tekshiruv xatosi faqat `validation_failed` bo‘ladi, tafsilot berilmaydi.
- JSON baytlari NestJS bilan bir xil: maydon tartibi Nest obyektidagi tartibda, `SetEscapeHTML(false)`, vaqt `YYYY-MM-DDTHH:MM:SS.mmmZ` (`toISOString`). ETag Express’dagi kabi `W/"<len hex>-<base64 sha1>"`.
- Hujjat, README va izohlar o‘zbekcha. Commitlar inglizcha conventional formatda.
- Har bir vitest yurishidan oldin `~/.netschool/migration-lab/go-build.sh current` bajariladi. Eski `hub-current` sinovni yolg‘ondan o‘tkazib yuboradi.
- Sinov muhiti: `source ~/.netschool/migration-lab/env.sh`. Go sinovlari `~/.netschool/migration-lab/pg-go-tests.sh current` bilan yuradi. Jonli `netschool-*` konteynerlariga ulanilmaydi.

## Review Focus

1. **Ikki server bir ishni ikki marta bajarishi.** Outbox, quvvat, kampus va maintenance ishchilari NestJS va Go’da birga ishlasa, buyruq ikki marta ketadi. Har ishchi `pg_try_advisory_lock(<nom>)` bilan bitta egaga ega bo‘ladi. NestJS’da `HUB_WORKERS_OWNER=go` bo‘lsa, ishchi ishga tushmaydi. Sinov: ikkita Go nusxasi va NestJS ishlayotganda bitta outbox qatori bitta yetkazish beradi (Task 10).
2. **JSON baytlari va ETag farqi.** Go standart vaqt formati (`RFC3339Nano`), HTML belgilarini escape qilish yoki maydon tartibi ETag’ni o‘zgartiradi, brauzer keshi esa buziladi. Har parity sinovi faqat `json` ni emas, `bytes` ni ham solishtiradi (Task 1, `parity()` yordamchisi).
3. **Noto‘g‘ri yoki katta tana.** 64 KiB dan katta tana (kampus sync’da 8 MiB) `413 validation_failed "Request body is too large"` qaytaradi. Buzilgan JSON va JSON bo‘lmagan `Content-Type` NestJS’dagi kabi `400` beradi (Task 1).
4. **Origin va parol almashtirish talabi.** `Origin` sarlavhasisiz yoki begona `Origin` bilan kelgan o‘zgartiruvchi so‘rov `403 scope_denied` oladi. `mustChangePassword` foydalanuvchisi faqat ruxsat berilgan yo‘llarga kira oladi. Qurilma yo‘llari cookie va Origin tekshirmaydi (Task 1).
5. **Takrorlanuvchi so‘rov poygasi.** Bir xil `Idempotency-Key` bilan ikkita parallel so‘rovda bitta mutatsiya bajariladi, ikkinchisi saqlangan javobni oladi. Boshqa tanali so‘rov esa `409 conflict` oladi (Task 2).

---

## Fayl tuzilishi

`apps/hub-go` ostida:

| Paket | Vazifasi | Nest manbasi |
| --- | --- | --- |
| `httpx/` | Correlation ID, xato konverti, `SendJSON`/ETag, tana o‘qish va limit, Origin, sessiya, marshrut bayroqlari | `src/common/*`, `identity/auth.guard.ts` |
| `access/` | `Authorize(actor, action, target)` va rad etishni audit qilish | `packages/domain/src/access/*`, `src/common/access.ts` |
| `audit/` | `Write(tx, entry, correlationID)` va maxfiy kalitlarni tozalash | `modules/audit/*` |
| `idempotency/` | `Replay`, `Run` | `src/common/idempotency.ts` |
| `nestproxy/` | Ko‘chirilmagan HTTP/WS so‘rovni NestJS’ga uzatish | — |
| `migrate/` | `apps/api/drizzle` SQL fayllarini drizzle jurnali tartibida qo‘llash | `src/db/migrate.ts` |
| `organization/`, `lessons/`, `commands/`, `devices/`, `enrollments/`, `policy/`, `power/`, `software/`, `accounts/`, `campus/`, `lessonfiles/`, `recordings/`, `media/`, `thumbnails/`, `helprequests/`, `events/`, `remotesessions/` | Har biri bitta Nest modulining yo‘llari va servislari | `src/modules/<nom>` |
| `meshcentral/` | MeshCentral protokoli bilan ishlaydigan yagona paket | `packages/meshcentral-adapter` |
| `gateway/` | Bir martalik ticket, HttpOnly cookie, ruxsat berilgan HTTP/WS proksi (8444) | `packages/session-gateway` |
| `workers/` | Advisory lock bilan outbox va maintenance ishchilari | `modules/workers/*` |
| `web/` | Yig‘ilgan React panel va CSP | `src/web/static-web.ts` |
| `cmd/hub/` | Yig‘ish, `routes()`, `run()` | `src/app.ts`, `src/main.ts` |
| `cmd/netschool-admin/` | CLI | `src/cli/*` |

Mavjud `identity/`, `deviceauth/`, `receipts/` va `health/` paketlari saqlanadi. `cmd/hub` dagi `sendJSON` va `correlationID` funksiyalari `httpx` ga ko‘chadi.

Kuzatuv ro‘yxati: `tests/migration/go-routes.txt` da Go ko‘chirgan yo‘llar `v1-routes.txt` formatida yoziladi. C08 da u `v1-routes.txt` bilan bir xil bo‘lishi kerak.

---

### Task 1: Go so‘rov quvuri va parity yordamchisi (C01)

**Files:**
- Create: `apps/hub-go/httpx/{correlation,errors,json,body,origin,auth,route}.go` + `_test.go`
- Create: `apps/hub-go/cmd/hub/routes_test.go` (`TestRouteCoverage`)
- Create: `tests/migration/go-routes.txt` (`GET /api/v1/healthz`, `GET /api/v1/me`, `POST /api/v1/device/commands/:commandId/receipt`)
- Create: `apps/api/test/migration/parity.ts`, `apps/api/test/migration/go-pipeline.e2e.ts`
- Modify: `apps/hub-go/cmd/hub/{main,profile}.go`, `apps/hub-go/identity/profile.go`

**Interfaces:**
- Produces:
  - `httpx.Fail(w http.ResponseWriter, r *http.Request, code string, message string, reason string)`: bo‘sh `message` uchun Nest’dagi standart matn ishlatiladi. `reason` bo‘sh bo‘lsa, maydon chiqmaydi.
  - `httpx.SendJSON(w, r, status int, v any)`: tartibli struct’ni `SetEscapeHTML(false)` bilan kodlaydi va ETag/304/HEAD qoidasini qo‘llaydi.
  - `httpx.Time`: `time.Time` turi, `MarshalJSON` natijasi `2006-01-02T15:04:05.000Z` (UTC).
  - `httpx.DecodeBody(r *http.Request, limit int64, dst any) error`: limitdan oshsa `ErrTooLarge`, buzilgan JSON uchun `ErrInvalid`.
  - `httpx.Route{Method, Pattern string; Public, Device, AllowDuringPasswordChange bool; Handle func(*Ctx)}`
  - `httpx.Ctx{W, R, DB *sql.DB, Actor *access.Actor, SessionID, CorrelationID string}`
  - `httpx.Mux(db *sql.DB, publicOrigin string, routes []Route, fallback http.Handler) http.Handler`: ichida correlation → Origin → sessiya → parol talabi → handler zanjiri bor. Mos yo‘l bo‘lmasa, `fallback` chaqiriladi, `nil` bo‘lsa `404 not_found`.
  - `identity.LoadSession(ctx, db, token) (*Session, error)` va `Session{ID string; User UserSummary; OrganizationID string; Assignments []Assignment; RoomIDs []string; DisabledAt *time.Time}`. `LoadProfile` shu funksiya orqali ishlaydi.
  - TS: `parity(hub: Hub, cases: ParityCase[])` va `ParityCase{name; method; path; cookie?; headers?; body?; expectStatus; normalize?(json)}`. Har bir holat `nest` va `go` ga yuboriladi. `status`, `bytes` (normalize bo‘lmasa), `etag`, `content-type`, `cache-control` solishtiriladi.

- [ ] **Step 1: Write the failing tests**

`go-pipeline.e2e.ts` (`profileMigration` fixture, `parity()` bilan). Har holat ikkala serverda bir xil chiqishi kerak:
- `GET /api/v1/no-such` → 404 `not_found`
- `PUT /api/v1/me` → 404
- Cookie’siz `GET /api/v1/sites` → 401 `unauthenticated`
- `POST /api/v1/auth/logout` `Origin`siz → 403 `scope_denied`
- `POST /api/v1/auth/logout` `Origin: https://evil.example` bilan → 403
- 65 537 baytlik tana bilan `POST /api/v1/auth/login` → 413 `"Request body is too large"`
- `{` tanasi bilan `POST /api/v1/auth/login` → 400 `validation_failed`
- `mustChangePassword` foydalanuvchisi `GET /api/v1/sites` → 403 `password_change_required`, `GET /api/v1/me` → 200

Bu bosqichda `/sites` va `/auth/*` hali Go’da yo‘q. Ularning holatlari Task 3–4 ishga tushirilgunga qadar `test.todo` sifatida yoziladi. Hozir `no-such`, `PUT /me` va `/me` ning parol holati tekshiriladi.

`routes_test.go`: `TestRouteCoverage` `go-routes.txt` dagi har bir yo‘l `routes()` da ro‘yxatdan o‘tganini (`404` emasligini) va har bir qatori `v1-routes.txt` da borligini tekshiradi.

`httpx/json_test.go`: `httpx.Time` uchun `2026-12-21T05:00:00.123456Z` → `"2026-12-21T05:00:00.123Z"`; `SendJSON` `<&>` ni escape qilmasligi; 304 holatida tana va `Content-Type` yo‘qligi.

- [ ] **Step 2: Sinovlarni ishga tushirish, yiqilishini ko‘rish**

`pg-go-tests.sh current` → `httpx` paketi yo‘q. `go-build.sh current && pnpm vitest run --project migration apps/api/test/migration/go-pipeline.e2e.ts` → yiqiladi.

- [ ] **Step 3: `httpx` paketini yozish va `cmd/hub` ni unga ko‘chirish**

Mavjud `healthz`, `/me` va receipt yo‘llari `httpx.Route` sifatida ro‘yxatga olinadi. Marshrut naqshi `"GET /api/v1/me"` ko‘rinishidagi Go 1.22+ ServeMux sintaksisida yoziladi. Usul mos kelmasa, Nest’dagi kabi `404` qaytadi, `405` emas.

- [ ] **Step 4: Go sinovlari va butun migration loyihasini ishga tushirish**

`pg-go-tests.sh current` → hammasi `ok`. `go-build.sh current && pnpm vitest run --project migration` → mavjud 17 fayl va yangi `go-pipeline` o‘tadi.

- [ ] **Step 5: Commit** — `feat(hub-go): add the shared v1 request pipeline and parity helper`

### Task 2: Ruxsat, audit va idempotency (C01)

**Files:**
- Create: `apps/hub-go/access/{authorize,roles,deny}.go` + `authorize_test.go`
- Create: `apps/hub-go/audit/writer.go` + `writer_test.go`
- Create: `apps/hub-go/idempotency/idempotency.go` + `idempotency_pg_test.go`
- Create: `scripts/migration/authorize-vectors.ts`, `tests/migration/authorize-vectors.json`
- Create: `apps/api/test/migration/authorize-vectors.test.ts` (vektorlar fayli yangiligini tekshiradi, unit loyihasi)

**Interfaces:**
- Consumes: `httpx.Ctx`, `httpx.Fail`
- Produces:
  - `access.Actor{UserID, OrganizationID string; Assignments []access.Assignment; RoomIDs []string}`
  - `access.Target{OrganizationID string; SiteID *string; RoomID, OwnerUserID string; Role *access.Assignment}`
  - `access.Authorize(a access.Actor, action string, t access.Target) bool`
  - `access.Require(c *httpx.Ctx, action string, t access.Target, on audit.Target) error`: rad etilganda audit `denied` alohida tranzaksiyada yoziladi va `ErrDenied` qaytadi (`403 scope_denied`).
  - `audit.Entry{OrganizationID, SiteID *string; ActorUserID *string; Action, TargetType, TargetID, Result string; Details map[string]any}`
  - `audit.Write(ctx, tx *sql.Tx, e audit.Entry, correlationID string) error`: `password|token|cookie|secret` kalitlari olib tashlanadi. JSON 4096 baytdan oshsa, `{"truncated":true}` yoziladi.
  - `idempotency.Replay(ctx, db, actorUserID, scope, key string, request any) (*Stored, error)` va `idempotency.Run(ctx, db, actorUserID, scope, key string, request any, status int, work func(*sql.Tx) (any, error)) (status int, body json.RawMessage, err error)`. Hash `sha256(canonical JSON)` Nest’dagi `canonical-json.ts` bilan bir xil. TTL 24 soat.

- [ ] **Step 1: Write the failing tests**
  - `authorize-vectors.ts` barcha `Action` × beshta rol × to‘rt nishon (o‘z sayti, begona sayt, `null` sayt, begona tashkilot, egasi bor yoki yo‘q dars) kombinatsiyasida TS `authorize` natijasini JSON’ga yozadi.
  - `TestAuthorizeVectors` har bir vektorda `access.Authorize` natijasi TS bilan bir xil ekanini tekshiradi.
  - `authorize-vectors.test.ts` skriptni qayta yurgizib, fayl bilan baytma-bayt solishtiradi.
  - `TestScrub`: `{"a":{"Password":1,"b":2}}` → `{"a":{"b":2}}`.
  - `TestRunConcurrent`: bir kalitli ikki goroutine’da `work` bir marta chaqiriladi va ikkala javob bir xil bo‘ladi. Boshqa tana `ErrConflict` beradi.
  - `TestCanonical`: `{"b":1,"a":[{"d":1,"c":2}]}` hash’i TS `canonical()` natijasi bilan mos (vektor faylga qo‘shiladi).
- [ ] **Step 2: Yiqilishini ko‘rish** — `pg-go-tests.sh current`
- [ ] **Step 3: Paketlarni yozish**
- [ ] **Step 4: `pg-go-tests.sh current` va `pnpm vitest run --project unit apps/api/test/migration/authorize-vectors.test.ts` o‘tishi**
- [ ] **Step 5: Commit** — `feat(hub-go): port authorization, audit and idempotency`

### Task 3: NestJS’ga uzatish va Go’ni old eshik qilish (C01)

**Files:**
- Create: `apps/hub-go/nestproxy/proxy.go` + `proxy_test.go`
- Create: `apps/api/test/migration/go-fallback.e2e.ts`
- Modify: `apps/hub-go/cmd/hub/main.go`, `apps/hub-go/README.md`
- Modify: `apps/api/src/modules/workers/*.ts`, `apps/api/src/modules/power/power.worker.ts`, `apps/api/src/modules/campus/campus-sync.worker.ts`, `apps/api/src/config/config.ts` (`HUB_WORKERS_OWNER`)
- Modify: `apps/api/test/migration/go-message-fixture.ts` (`fallback: boolean` fixture parametri)

**Interfaces:**
- Produces:
  - `nestproxy.New(upstream *url.URL, caFile string) (http.Handler, error)`: HTTP va WS upgrade uzatiladi. `X-Correlation-Id` o‘tkaziladi. Mijoz IP manzili `X-Forwarded-For` ga qo‘shiladi. Nest’ning `trust proxy` sozlamasi faqat Go manzili uchun yoqiladi.
  - Muhit o‘zgaruvchilari: `HUB_NEST_UPSTREAM` (masalan `https://127.0.0.1:8446`), `HUB_NEST_CA`. Bo‘sh bo‘lsa, fallback yo‘q.
  - NestJS: `HUB_WORKERS_OWNER=go` bo‘lsa, outbox, maintenance, power va campus-sync ishchilari ishga tushmaydi.
- [ ] **Step 1: Write the failing test** — `go-fallback.e2e.ts`. Go `fallback: true` bilan ishga tushadi:
  - `GET /api/v1/sites` Go orqali Nest javobini baytma-bayt beradi.
  - `POST /api/v1/auth/login` `Set-Cookie` ni o‘zgartirmaydi.
  - `/api/v1/events` long-poll uzatiladi.
  - `/api/v1/device/thumbnails` WS upgrade Nest’ga yetadi.
  - Nest o‘chirilsa, `503 upstream_unavailable` konverti qaytadi.
  - Nest login throttling’i (agar bo‘lsa) Go orqali kelgan bir nechta IP ni bitta mijoz deb hisoblamaydi.
- [ ] **Step 2: Yiqilishini ko‘rish**
- [ ] **Step 3: Proksini, Nest ishchilarini o‘chirish bayrog‘ini va `run()` dagi ulanishni yozish**
- [ ] **Step 4: Migration loyihasi va `pnpm vitest run --project unit apps/api/test/{outbox,power-worker,campus-sync}*.test.ts` o‘tishi**
- [ ] **Step 5: Commit** — `feat(hub-go): front the hub and forward unported routes to Nest`

### Task 4: Kirish va foydalanuvchilar (C01)

**Yo‘llar:** `POST /auth/login`, `POST /auth/logout`, `POST /auth/password`, `GET|POST /users`, `PATCH /users/:userId`, `POST /users/:userId/password-reset`, `POST /users/:userId/roles`, `DELETE /users/:userId/roles/:assignmentId`
**Nest manbasi:** `modules/identity/*` (parol xeshi, login cheklovi, sessiya yaratish), `modules/organization/users*`
**Files:** `apps/hub-go/identity/{login,password,users}.go`, `apps/api/test/migration/go-identity.e2e.ts`
- Parol `identity/password.ts` dagi `scrypt$N$r$p$<salt>$<key>` formatida saqlanadi. Go `golang.org/x/crypto/scrypt` (v0.61.0, oflayn keshda bor) bilan aynan shu formatni tekshiradi va yozadi. Noma’lum foydalanuvchi uchun `DUMMY_HASH` ishi ham bajariladi. Sinov: Nest yaratgan xesh Go’da, Go yaratgan xesh Nest’da tasdiqlanadi. `login-throttle.ts` chegaralari IP bo‘yicha bir xil.
- Sinov holatlari: to‘g‘ri va noto‘g‘ri parol, bloklangan va o‘chirilgan hisob, login cheklovi chegarasi, Nest’da yaratilgan sessiya Go’da ishlashi va aksincha, parolni almashtirish boshqa sessiyalarni o‘chirishi, rol berish va olishning auditi, begona sayt admini `403`.
- [ ] Yiqiladigan sinov → yiqilishini ko‘rish → kod → o‘tishi → `go-routes.txt` yangilanadi → commit `feat(hub-go): port login, password and user management`

### Task 5: Baza migratori va zaxirani tiklash tekshiruvi (C02)

**Files:**
- Create: `apps/hub-go/migrate/migrate.go` + `migrate_pg_test.go`
- Create: `scripts/migration/restore-check.sh`, `scripts/migration/restore-check.sql`
- Create: `docs/poc/migration-restore.md`

**Interfaces:**
- Produces: `migrate.Up(ctx, db *sql.DB, dir string) error`. `meta/_journal.json` tartibida, drizzle’ning `drizzle.__drizzle_migrations(hash, created_at)` jadvali bilan mos ishlaydi: hash `sha256(fayl matni)`, `created_at` jurnaldagi `when`. `--> statement-breakpoint` bo‘yicha bo‘laklarga ajratadi. Hammasi bitta tranzaksiyada bajariladi.
- `restore-check.sh <manba DSN> <bo‘sh DSN>`: `pg_dump -Fc` → `pg_restore` → har jadval uchun qatorlar soni, `min/max(id)`, ID’lar to‘plamining `md5` qiymati va FK yaxlitligini solishtiradi. Farq bo‘lsa, chiqish kodi 1.
- [ ] **Step 1: Failing tests**
  - `TestUpMatchesDrizzle`: Go bilan migratsiya qilingan baza va Nest `migrateDb` bilan migratsiya qilingan bazaning `information_schema` hamda `pg_indexes` dampi bir xil.
  - Go’dan keyin Nest `migrateDb` hech narsa qilmaydi, va aksincha.
  - `restore-check.sh` seed qilingan bazada 0, bitta qator o‘chirilgan nusxada 1 qaytaradi.
- [ ] **Step 2–4:** yozish va o‘tkazish
- [ ] **Step 5: Commit** — `feat(hub-go): apply drizzle migrations and verify backup restores`

### Task 6: Tashkilot, saytlar, xonalar (C03)

**Yo‘llar:** `GET|POST /sites`, `PATCH /sites/:siteId`, `GET|POST /sites/:siteId/rooms`, `PATCH /rooms/:roomId`, `GET /rooms/:roomId/teachers`, `PUT|DELETE /rooms/:roomId/teachers/:userId`, `GET /rooms/:roomId/devices`, `GET /audit-events`
**Nest manbasi:** `modules/organization/*`, `modules/devices/*room*`, `modules/audit/audit.controller.ts`
**Files:** `apps/hub-go/organization/*.go`, `apps/api/test/migration/go-organization.e2e.ts`
- Mavjud `room-directory.e2e.ts` va `room-devices.e2e.ts` holatlari Go endpoint uchun ham yurgiziladi. Endpoint ro‘yxatiga `hub.go` qo‘shiladi.
- Qo‘shimcha holatlar: nomdosh xona `409`, admin bo‘lmagan foydalanuvchi uchun teacher biriktirish `403` va audit, `audit-events` sahifalash chegarasi.
- [ ] TDD tsikli → commit `feat(hub-go): port sites, rooms and the audit log`

### Task 7: Darslar, namoyish va qayta ishga tushirish (C03)

**Yo‘llar:** `POST /rooms/:roomId/lessons`, `GET /rooms/:roomId/lessons/active`, `GET /lessons/:lessonId`, `POST /lessons/:lessonId/end`, `GET|PUT /lessons/:lessonId/policy`, `GET /rooms/:roomId/restart`, `POST|DELETE /lessons/:lessonId/restart`, `POST|DELETE /lessons/:lessonId/show`, `POST /lessons/:lessonId/show/renew`, `GET /device/show`
**Nest manbasi:** `modules/lessons/*`, `modules/media/show*`
**Files:** `apps/hub-go/lessons/*.go`, `apps/api/test/migration/go-lessons.e2e.ts`
- Mavjud `lesson-lifecycle.e2e.ts` va `show.e2e.ts` Go endpoint’ga ham qo‘llanadi.
- Qabul sharti (jadvaldagi C03): eski dars buyrug‘i yangi darsga o‘tmaydi. O‘zgargan tanlov qayta tekshiriladi. Sinov: dars A da yuborilgan buyruq dars A tugab, dars B boshlangandan keyin `GET /device/commands` da ko‘rinmaydi. Nishonlar o‘zgargach eski `Idempotency-Key` `409` qaytaradi.
- [ ] TDD → commit `feat(hub-go): port lessons, show and restart`

### Task 8: Buyruqlar va outbox (C04)

**Yo‘llar:** `POST /lessons/:lessonId/commands`, `GET /commands/:commandId`, `GET /device/commands`, `POST /device/commands/:commandId/receipt` (mavjud)
**Nest manbasi:** `modules/commands/*`, `modules/workers/outbox.worker.ts`, `src/common/idempotency.ts`
**Files:** `apps/hub-go/commands/*.go`, `apps/hub-go/workers/{lock,outbox}.go`, `apps/api/test/migration/go-commands.e2e.ts`
**Interfaces:** `workers.Run(ctx, db, name string, every time.Duration, tick func(context.Context) error)`: `pg_try_advisory_lock(hashtext('netschool.worker.'||name))` ushlab turgan bitta jarayon tick bajaradi.
- C04 shartlari: bekor qilingan tranzaksiya xabar yubormaydi (sinov: `work` ichida xato → `outbox` qatori yo‘q). Takroriy xabar bir marta bajariladi (sinov: bir xil kalit bilan uch marta POST → bitta `commands` qatori, uchta bir xil javob). Ikki Go nusxasi va `HUB_WORKERS_OWNER=go` bilan ishlayotgan Nest bitta outbox qatorini bir marta yetkazadi.
- B01 dagi `HUB_MESSAGE_PROTOTYPE` bayrog‘i olib tashlanadi. `prototype/message-notify.sql` qo‘lda yozilgan drizzle migratsiyasiga aylanadi (`apps/api/drizzle/00NN_message_notify.sql` + izoh). Sxema ro‘yxati `test/support/db.ts` da yangilanadi.
- [ ] TDD → commit `feat(hub-go): port commands and the outbox worker`

### Task 9: Hodisalar, thumbnail va media signal kanallari (C05)

**Yo‘llar:** `GET /events` (long-poll, `after`, `wait`), `POST /device/thumbnails` (WS ingest), thumbnail stream WS (`thumbnail-stream.ts` dagi `STREAM_PATH` va `ROOM_STREAM_PATH`), `GET /lessons/:lessonId/devices/:deviceId/thumbnail`, `GET /media`, `/rtc/*` (LiveKit signal proksi)
**Nest manbasi:** `modules/events/*`, `modules/thumbnails/*`, `modules/media/signal-proxy.ts`
**Files:** `apps/hub-go/{events,thumbnails,media}/*.go`, `apps/api/test/migration/go-events.e2e.ts`
- C05 shartlari: TCP 443 orqali xona signallari ikki Go shlyuziga tarqaladi. Uzilib qaytganda `after` tartib raqami bilan yo‘qotishsiz davom etadi. Sinov: ikki shlyuz, 30 obunachi, shlyuz o‘ldiriladi, qayta ulanishda tartib raqamlari uzluksiz. Kadrlar faqat xotirada turadi va DB’ga yozilmaydi (sinov: stream’dan keyin `audit_events` va `outbox` da kadr baytlari yo‘q).
- [ ] TDD → commit `feat(hub-go): port events, thumbnails and the media signal proxy`

### Task 10: Fon ishchilari (C04/C05)

**Files:** `apps/hub-go/workers/maintenance.go`, `apps/api/test/migration/go-workers.e2e.ts`
- `maintenance.worker.ts` dagi har bir tozalash (idempotency TTL, sessiyalar, yozuvlar retention va boshqalar) aynan shu chegaralar bilan ko‘chiriladi.
- Review Focus 1 sinovi shu yerda yoziladi: ikki Go nusxasi va Nest bilan maintenance va outbox bir marta bajariladi.
- [ ] TDD → commit `feat(hub-go): run maintenance with single-owner workers`

### Task 11: Qurilmalar va ro‘yxatdan o‘tish (C06)

**Yo‘llar:** `POST /enrollments`, `POST /enrollments/batch`, `POST /enrollments/claim`, `DELETE /enrollments/:enrollmentId`, `POST /enrollments/chromeos`, `POST /enrollments/chromeos/:tokenId/revoke`, `GET /sites/:siteId/enrollments`, `GET /sites/:siteId/enrollments/chromeos`, `GET /sites/:siteId/devices`, `DELETE /devices/:deviceId`, `PUT /devices/:deviceId/room`, `POST /device/heartbeat`, `PUT /device/capabilities`, `PUT /device/helper/status`, `GET /device/helper/lock-state`, `GET /device/mesh-agent`
**Nest manbasi:** `modules/devices/*` (MeshCentral bilan bog‘liq qismlar bundan mustasno)
**Files:** `apps/hub-go/{enrollments,devices}/*.go`, `apps/api/test/migration/go-devices.e2e.ts`
- Imzo tekshiruvi mavjud `deviceauth` orqali qilinadi. Claim cheklovi (`CLAIM_THROTTLE`) va heartbeat holati (`HELPER_STATUS_FRESH_MS`) Nest’dagi qiymatlar bilan bir xil.
- `room-roster-live.e2e.ts` holatlari Go endpoint uchun ham yurgiziladi.
- [ ] TDD → commit `feat(hub-go): port device enrollment and device channel routes`

### Task 12: Siyosat, fayllar, yordam, yozuvlar (C06)

**Yo‘llar:** `policies/*` (11), `GET /device/policy`, `PUT /device/policy/receipt`, `GET /device/helper/policy`, `PUT /device/helper/policy/receipt`, `GET /device/wallpaper/:sha256`, `POST /lessons/:lessonId/files`, `GET /rooms/:roomId/lesson-files`, `GET /lesson-files/:fileId/content`, `DELETE /lesson-files/:fileId`, `POST /device/files`, `GET|DELETE /device/files/:fileId`, `PUT /device/files/:fileId/content`, `POST|DELETE /device/help-request`, `DELETE /help-requests/:helpRequestId`, `POST /device/recordings`, `PUT /device/recordings/:id/content`, `GET /devices/:deviceId/recordings`, `GET /rooms/:roomId/recordings`, `GET /recordings/:id/content`
**Nest manbasi:** `modules/policy`, `lesson-files`, `help-requests`, `recordings`, `src/common/receive-file.ts`
**Files:** `apps/hub-go/{policy,lessonfiles,helprequests,recordings}/*.go`, `apps/api/test/migration/go-content.e2e.ts`
- C06 shartlari: fayl o‘z darsiga tegishli (sinov: dars B dan dars A fayliga so‘rov → `403`/`404` Nest bilan bir xil). Auditdagi kechikkan yozuvlar qayta ishlanadi. Yuklash oqim bilan yoziladi, butun fayl xotiraga olinmaydi (sinov: 200 MiB yuklashda jarayon RSS o‘sishi 64 MiB dan kam). `Range` va `Content-Disposition` Nest bilan bir xil.
- `help-requests.e2e.ts` Go endpoint uchun ham yurgiziladi.
- [ ] TDD → commit `feat(hub-go): port policies, lesson files, help requests and recordings`

### Task 13: Quvvat, dasturlar, hisoblar (C06)

**Yo‘llar:** `power-actions/*` (5), `power-schedules/*` (4), `software/*` (9), `GET /device/helper/software-action`, `PUT /device/helper/software-action/:id/result`, `GET /device/helper/packages/:sha256`, `account-actions/*` (5), `GET /device/helper/account-action`, `PUT /device/helper/account-action/:id/result`, `GET /policies/app-block-suspensions` turkumi Task 12 da
**Nest manbasi:** `modules/power` (`power.worker.ts` bilan), `software`, `accounts`, `packages/domain/src/power.ts`
**Files:** `apps/hub-go/{power,software,accounts}/*.go`, `apps/hub-go/workers/power.go`, `apps/api/test/migration/go-admin-actions.e2e.ts`
- Ommaviy amalda `confirmation_required` (admin tasdiqlagan son joriy son bilan teng emas), quvvat jadvalining vaqt zonasi va DST chegarasi Nest bilan mos (`packages/domain/test/power.test.ts` vektorlari Go’ga ko‘chiriladi).
- Quvvat amali haqiqatda MeshCentral orqali bajariladi. Task 15 gacha Go `power` paketi `meshcentral.Port` interfeysini oladi, sinovda soxta (fake) amalga oshirish ishlatiladi.
- [ ] TDD → commit `feat(hub-go): port power, software and account actions`

### Task 14: Kampus (C06)

**Yo‘llar:** `campus-hubs/*` (8), `POST /campus/claim`, `GET /campus/packages/:sha256`, `POST /campus/sync`
**Nest manbasi:** `modules/campus/*` (`central-client.ts`, `campus-verifier.ts`, `campus-sync.worker.ts`, `campus-executor.service.ts`)
**Files:** `apps/hub-go/campus/*.go`, `apps/hub-go/workers/campus.go`, `apps/api/test/migration/go-campus.e2e.ts` (mavjud `go-campus-fixture.ts` dan foydalanadi)
- Imzo (`CentralSigner`) baytlari Nest bilan mos. Kampus sync tanasi 8 MiB limitga ega. Kechikkan kvitansiyalar qayta moslashtiriladi (9e9137c audit tuzatishi). Sinov: Go markaz ↔ Nest hub va Nest markaz ↔ Go hub ikkala yo‘nalishda sinxronlashadi.
- [ ] TDD → commit `feat(hub-go): port campus pairing, sync and actions`

### Task 15: MeshCentral adapteri, masofaviy sessiyalar, shlyuz (C06)

**Yo‘llar:** `PUT|DELETE /devices/:deviceId/mesh-binding`, `POST /device/mesh-binding/auto`, `PUT /sites/:siteId/mesh-domain`, `GET /sites/:siteId/mesh-nodes`, `POST /devices/:deviceId/remote-sessions`, `POST /lessons/:lessonId/remote-sessions`, `GET|DELETE /remote-sessions/:sessionId`, `POST /remote-sessions/:sessionId/renew`, `POST /remote-sessions/:sessionId/ticket`, gateway porti 8444
**Nest manbasi:** `packages/meshcentral-adapter/src/*`, `packages/session-gateway/src/*`, `modules/remote-sessions`, `modules/devices/mesh-binding*`, `modules/health` (`MESH_LINK`)
**Files:** `apps/hub-go/meshcentral/*.go`, `apps/hub-go/gateway/*.go`, `apps/hub-go/remotesessions/*.go`, `tests/contracts/go-meshcentral.contract.ts`
**Interfaces:** `meshcentral.Port` interfeysi `packages/domain/src/ports` dagi `DeviceManagementPort` bilan bir xil metodlarga ega. Faqat `meshcentral` paketi `control.ashx` protokolida gaplashadi.
- Qabul: `pnpm test:contract` dagi har bir adapter holati Go adapteri uchun ham pinlangan haqiqiy MeshCentral bilan o‘tadi. `run()` dagi `MESHCENTRAL_URL` taqiqi olib tashlanadi. Masofaviy sessiyada `control_busy` va `device_offline` Nest bilan bir xil. Gateway faqat ruxsat ro‘yxatidagi yo‘llarni uzatadi.
- [ ] TDD → commit `feat(hub-go): port the MeshCentral adapter, remote sessions and gateway`

### Task 16: Panel va kengaytmalar (C07)

**Files:** `apps/hub-go/web/*.go`, `apps/hub-go/cmd/hub/main.go`, `tests/e2e-web` sozlamasi (Go hub bilan ishga tushirish)
- `static-web.ts` va `webCsp` dagi CSP satri baytma-bayt mos. SPA fallback va kesh sarlavhalari ham bir xil.
- Qabul: `pnpm test:e2e:web` Go hub ustida o‘tadi. Kengaytma (`extensions/browser`) policy sinovlari Go hubiga ulanadi.
- [ ] TDD → commit `feat(hub-go): serve the web panel`

### Task 17: CLI va joylashtirish (C08)

**Files:** `apps/hub-go/cmd/netschool-admin/*.go`, `infra/compose/hub-go.Dockerfile`, `infra/compose/README.md` (`HUB_IMPL=go` bo‘limi)
- `bootstrap`, `reset-password`, `campus-join`, `mesh-agent` buyruqlarining chiqish kodlari va matni `src/cli` bilan bir xil (sinov: `apps/api/test/cli*.test.ts` holatlari Go binari bilan).
- Thumbnail/stream yo‘llari ingress’da bitta shlyuzga mahkamlanadi (`/device/thumbnails`, `*/thumbnails/stream`, `*/devices/*/thumbnail`; `infra/compose/README.md` va `apps/hub-go/README.md` dagi qoida). Nusxalararo kadr uzatish (>1 faol thumbnail shlyuzi) alohida vazifa, u bajarilguncha ingress sozlamasiga qo‘llanma kiradi (Task 9 `shortcut:`).
- `FILES_DIR` va `RECORDINGS_DIR` hajmlari (NestJS bilan bir xil volume) compose/launchd’da Go konteyneriga ulanishi `HUB_WORKERS_OWNER=go` dan oldin qat’iy shart (Task 10: ulanmagan bo‘sh papka belgi fayli `.netschool-archive` yo‘qligi bilan tozalashni to‘xtatadi, lekin ulanishning o‘rnini bosmaydi; `apps/hub-go/README.md`). Joylashtirish sinovi: hajm ulangan, belgi bor, ikkala jarayon bir papkani ko‘radi.
- MeshCentral va `HUB_WORKERS_OWNER` (Task 15): Go hubida `MESHCENTRAL_URL` faqat `HUB_WORKERS_OWNER=go` bilan ishga tushadi (shlyuz registry’si, `remote.revoke` va reconciler bitta Go jarayonida). Compose/launchd `HUB_WORKERS_OWNER=go` ni faqat Task 13 (quvvat ishchisi) va Task 14 (kampus sinxronlash) Go’ga ko‘chgandan keyin qo‘yadi; ungacha MeshCentral’li Go hubining xavfsiz ishlab chiqarish sozlamasi yo‘q (`apps/hub-go/README.md`). Shlyuz bitta Go nusxasida (ticket, redeem va 8444 shu nusxaga), ko‘p nusxa alohida vazifa.
- [ ] TDD → commit `feat(hub-go): port the admin CLI and container image`

### Task 18: Eski va yangi API’ni to‘liq solishtirish (C08)

**Files:** `apps/api/test/migration/routes.e2e.ts` (Go varianti), `docs/superpowers/plans/2026-12-20-dotnet-go-migratsiya.md` (C bo‘limi), `docs/superpowers/plans/2026-12-21-dotnet-go-ish-jadvali.md` (C qatorlari)
- [ ] **Step 1:** `TestRouteCoverage`: `go-routes.txt` == `v1-routes.txt` (141).
- [ ] **Step 2:** Barcha migration sinovlari Go `fallback: false` bilan o‘tadi. `pnpm test:e2e` (§15.1) Go hub + MeshCentral bilan, NestJS jarayonisiz o‘tadi.
- [ ] **Step 3:** Har bir amal uchun farqlar jadvali (bo‘lsa sababi bilan) plan hujjatiga yoziladi. API mosligi mezoni: «majburiy ssenariylardan o‘tmaganlari 0».
- [ ] **Step 4:** To‘liq regressiya: `pnpm typecheck && pnpm lint`, `pg-go-tests.sh current`, unit (PG17), migration.
- [ ] **Step 5: Commit** — `docs(plan): record C-stage parity results`
