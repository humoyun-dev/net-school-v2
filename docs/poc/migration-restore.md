# C02 · Zaxirani tiklash tekshiruvi

`scripts/migration/restore-check.sh` baza zaxirasi haqiqatan tiklanishini isbotlaydi: manba bazadan `pg_dump -Fc` oladi, bo‘sh bazaga `pg_restore` qiladi va ikkala bazani `scripts/migration/restore-check.sql` bilan solishtiradi. Skript zaxirani diskka yozmaydi (`pg_dump | pg_restore` quvuri). Chiqishda faqat jadval va FK nomlari, qatorlar soni, md5 xeshlar (kalitning eng kichik va eng katta qiymati hamda kalitlar to‘plami) va FK yetimlari soni bor. Kalit qiymati, qator matni, DSN va parol chiqmaydi. `pg_dump`, `pg_restore` va `psql` ning stderr'i uzatilmaydi (u `DETAIL: Key (...)=(...)` kabi qator mazmunini o‘z ichiga olishi mumkin): xatoda skript qat'iy xabar va chiqish kodini beradi. Xatoning sababini bilish uchun vositani qo‘lda, o‘sha hub kompyuterida ishga tushiring.

**Zaxirani hub kompyuteridan tashqariga chiqarmang.** Tekshiruv hub kompyuterining o‘zida bajariladi, ko‘chirib olinadigan narsa faqat skript chiqishidagi son va xeshlar. O‘quvchi va o‘qituvchi ma’lumotlari bor baza nusxasi noutbuk, bulut yoki chatga tushmasligi kerak.

## Nimani solishtiradi

Har jadval (`public` va `drizzle` sxemalari) uchun: qatorlar soni, kalitning `min` va `max` qiymatlarining `md5` xeshi, kalitlar to‘plamining `md5` xeshi. Kalit: birlamchi kalit ustunlari (`id` bor jadvalda `id`), birlamchi kalit bo‘lmasa butun qator matni. Tartib `COLLATE "C"` bilan, shuning uchun ikki bazaning locale'i farq qilsa ham xesh bir xil. Undan keyin har tashqi kalit uchun yetim qatorlar soni (0 bo‘lishi shart) va indekslar soni. Farq bo‘lsa, chiqish kodi `1` va farq qilgan satrlar `diff` bilan `stderr` ga chiqadi.

| Kod | Ma’nosi |
| --- | --- |
| 0 | Hammasi mos |
| 1 | Qator, kalit yoki yetim FK farqi |
| 2 | Tayyorgarlik yoki vosita xatosi (nusxa bo‘sh emas, ulanmadi, `pg_dump` yoki `pg_restore` yiqildi; xabarda faqat vosita nomi va chiqish kodi) |

Nusxa bazasi bo‘sh emas bo‘lsa, skript tiklashni boshlamaydi (kod 2). Shu bilan manbaga tasodifan yozib yuborish ham yo‘qoladi.

## Hub kompyuterida ishga tushirish

Hubdagi PostgreSQL `postgres:17` konteynerida, host'da mos `pg_dump` yo‘q. Skript vositalarni shu konteyner tarmog‘ida `postgres:17` tasviri ichida yuritadi (`RESTORE_CHECK_DOCKER_NETWORK`). Hub repo ildizida:

```sh
cd infra/compose
# 1. Bir martalik bo‘sh nusxa bazasi (jonli bazaga tegmaydi)
docker compose exec -T postgres psql -U postgres -c 'create database ns_restore_check owner netschool'

# 2. Tekshiruv. Parol DSN ichida emas, muhitda (ps ko‘rsatmasligi uchun)
export PGPASSWORD="$(cat secrets/netschool_db_password)"
RESTORE_CHECK_DOCKER_NETWORK=container:$(docker compose ps -q postgres) \
  bash ../../scripts/migration/restore-check.sh \
    postgresql://netschool@127.0.0.1:5432/netschool \
    postgresql://netschool@127.0.0.1:5432/ns_restore_check
unset PGPASSWORD

# 3. Nusxani olib tashlang
docker compose exec -T postgres psql -U postgres -c 'drop database ns_restore_check'
```

Kutilgan chiqish: `restore-check: OK, <N> jadval, <M> FK mos`. `pg_dump` bir lahzalik snapshot oladi, solishtirish esa undan keyin jonli manbaning o‘zini o‘qiydi. Shu orada manbaga yozuv tushsa (`events`, `audit_events`, `outbox`, heartbeat) soni farq qilib, kod `1` chiqadi. Shuning uchun dars bo‘lmagan vaqtda yuriting yoki avval `docker compose stop api` qiling. Kod `1` da diff faqat yozuv tushadigan jadvallarda bo‘lsa, tekshiruvni takrorlang.

## Avtomatik zaxira (`.sql`) faylini tekshirish

`infra/compose/secrets/backup-netschool-auto-*.sql` oddiy SQL. Uni tekshirish uchun fayl hub kompyuterida qoladi: avval bo‘sh nusxaga `psql` bilan tiklang, keyin tiklashsiz solishtiring (`RESTORE_CHECK_VERIFY_ONLY=1`). Solishtirish jonli bazaga qarshi faqat zaxiradan keyin hech narsa yozilmagan bo‘lsa mos keladi. Zaxira eskirgan bo‘lsa, farq `events`, `audit_events` kabi jadvallarda kutiladi. Bunday holda farqning faqat yozuv tushadigan jadvallarda ekanini ko‘ring.

```sh
cd infra/compose
docker compose exec -T postgres psql -U postgres -c 'create database ns_restore_check owner netschool'
docker compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U netschool -d ns_restore_check < secrets/backup-netschool-auto-<vaqt>-<commit>.sql
export PGPASSWORD="$(cat secrets/netschool_db_password)"
RESTORE_CHECK_VERIFY_ONLY=1 RESTORE_CHECK_DOCKER_NETWORK=container:$(docker compose ps -q postgres) \
  bash ../../scripts/migration/restore-check.sh \
    postgresql://netschool@127.0.0.1:5432/netschool \
    postgresql://netschool@127.0.0.1:5432/ns_restore_check
unset PGPASSWORD
docker compose exec -T postgres psql -U postgres -c 'drop database ns_restore_check'
```

## Boshqa sozlamalar

| O‘zgaruvchi | Ma’nosi |
| --- | --- |
| `RESTORE_CHECK_VERIFY_ONLY=1` | Dump va tiklashsiz, ikkala bazani faqat solishtiradi. |
| `RESTORE_CHECK_DOCKER_NETWORK` | `pg_dump`, `pg_restore`, `psql` ni `docker run --network <qiymat> postgres:17` ichida yuritadi. Host vositalari server major versiyasidan eski bo‘lsa kerak (`pg_dump` versiya nomuvofiqligi bilan to‘xtaydi). |
| `RESTORE_CHECK_PG_IMAGE` | Docker rejimidagi tasvir, standart `postgres:17`. |
| `PGSSLMODE`, `PGSSLROOTCERT` | TLS tekshiruvi. Docker rejimida CA fayli konteynerga faqat o‘qish uchun ulanadi. TLS o‘chirilmaydi. |

DSN argument sifatida vositalarga uzatiladi. Parolni DSN ichiga yozsangiz, u shu kompyuterdagi `ps` ro‘yxatida ko‘rinadi, shuning uchun `PGPASSWORD` yoki `~/.pgpass` ishlating. Skript xato xabarlarida DSN ni takrorlamaydi.

## Sinov

`apps/api/test/migration/restore-check.e2e.ts` (vitest `migration` loyihasi): Nest migratsiyali bazani ma’lumot bilan to‘ldiradi, skript tiklashi 0 qaytarishini, nusxadan bitta qator o‘chirilganda 1 qaytarishini (farq `role_assignments` jadvalida ko‘rinishini), bo‘sh bo‘lmagan nusxa rad etilishini (2) va chiqishda parol yo‘qligini tekshiradi. Laboratoriyada server `postgres:17` konteynerida, host'da `pg_dump` 16 bo‘lgani uchun sinov konteyner tarmog‘ini `docker ps` dan o‘zi topadi; konteyner topilmasa host vositalari ishlatiladi (CI da PG 17 xizmati bilan).

Migratorning o‘zi uchun [`apps/hub-go/README.md`](../../apps/hub-go/README.md) ga qarang.
