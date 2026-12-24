# ADR 0032: main yangilanganda hub va kompyuterlarni avtomatik yangilash

Sana: 2026-12-20 · Holat: qabul qilindi (egasi tanladi)

## Kontekst

Egasi har `main` yangilanishida hub va kompyuterlardagi NetSchool avtomatik yangilanishini va GitHub'da reliz chiqishini so'radi. Hub maktab LAN'ida turadi (PoC'da egasining Mac'i), GitHub'dan unga kirib bo'lmaydi. Kompyuterlarga boradigan `.nsu` paketi imzo kaliti bilan imzolanadi (ADR 0021); kaliti bor odam hamma kompyuterlarga SYSTEM huquqli kod yubora oladi.

## Variantlar

1. **Hub o'zi tekshiradi (tanlandi).** Hub kompyuterida rejalashtirilgan vazifa (`launchd` / `systemd` timer) har 5 daqiqada `origin/main`ni tekshiradi, yangilaydi, relizni o'sha yerda yig'ib imzolaydi va GitHub Release chiqaradi. Imzo kaliti hub kompyuteridan chiqmaydi.
2. **GitHub Actions** relizni yig'ib imzolaydi, hub tortib oladi — rad etildi: imzo kaliti ochiq (public) repo'ning secret'iga tushadi; GitHub hisobi yoki workflow buzilsa, hamma kompyuterlarga zararli yangilanish yuborish mumkin bo'lardi.

## Qaror

`scripts/auto-update/auto-update.mjs` (qaror qismi `lib.mjs`, unit testli). Bir tsikl:

- `git fetch --no-tags origin main`. Yangi commit bo'lmasa — hech narsa.
- Kutadi (hech narsa qilmaydi, sababni log'ga bir marta yozadi): repo `main`da emas, kuzatiladigan fayllar o'zgargan, lokal commit bor, shu commit avval yiqilgan, CI qizil yoki tugamagan (`ci.yml`dagi har bir ish uchun check-run bo'lishi shart: push'dan keyin CI hali boshlanmagan bo'lsa "yashil" deb o'ylanmaydi), faol dars bor (hub qayta ishga tushsa dars uziladi).
- Yangilash: baza zaxirasi (oxirgi 10 tasi), `git merge --ff-only`, `git submodule update --init`, MeshCentral pin'i o'zgargan bo'lsa `pnpm meshcentral:agents`, `docker compose up -d --build`, `/api/v1/healthz` 3 daqiqada HTTP 200 va JSON (`status=ok`, `db=ok`). Shu qadamlardan biri yiqilsa `git reset --keep <oldingi>`, ayni qadamlar bilan qayta yig'ish va shu commit `failedSha` sifatida eslab qolinadi (keyingi commit'gacha qayta urinilmaydi). Migratsiyalar orqaga qaytarilmaydi (faqat oldinga, qo'shimcha); baza zaxiradan qo'lda tiklanadi.
- Kompyuter paketiga tegishli yo'llar o'zgargan bo'lsa (`apps/companion`, `native/helper`, `packages/contracts`, `packages/domain`, reliz skriptlari, `pnpm-lock.yaml`; testlar, e2e va `.md` emas): `pnpm install --frozen-lockfile`, `pnpm release`, `.nsu` hubga yuklanadi, butun tashkilotga yangilanish (`confirmDeviceCount` preview'dan). Dars paytidagi kompyuterlar dars tugagach oladi (rollout). Reliz yiqilsa 3 martagacha keyingi tsikllarda qayta uriniladi. GitHub Release `netschool-<versiya>` (`.nsu` + zip, commit ro'yxati) — yiqilsa hub va kompyuterlar baribir yangilangan bo'ladi.
- Hub API'ga shu kompyuterning o'zidan (`127.0.0.1`, `--resolve`) ulanadi, sertifikat `PUBLIC_ORIGIN` nomi bo'yicha `hub-ca.pem` bilan tekshiriladi. Admin paroli vaqtinchalik 0600 faylda, log'ga hech narsa maxfiy yozilmaydi. Bir vaqtda ikki tsikl ishlamaydi (lokal SQLite tranzaksiyasi; jarayon tugaganda qulf bo'shaydi).
- Reliz versiyasi endi `git rev-parse --short HEAD` (avval `git describe --tags`): Release tag'lari versiya nomiga kirmasin.

Git almashishidan oldin boshlang'ich commit, maqsad commit va tiklash bosqichi diskka yoziladi. Hub uzilsa keyingi ishga tushishda shu bosqich davom etadi. Kompyuter relizi tekshirilgan commitning alohida, toza Git nusxasida yig'iladi. SQL zaxirasi vaqtinchalik faylga oqim bilan yoziladi va to'liq tugagach nomlanadi.

**MeshCentral submodule'i (2026-12-24).** `git merge` va `git reset` faqat submodule havolasini almashtiradi, `infra/meshcentral/upstream` fayllari esa eski qoladi. Shuning uchun pin o'zgargan yangilanish eski MeshCentral'ni yig'ardi, repo ham "o'zgargan" ko'rinib, keyingi hamma yangilanish `dirty_checkout` da to'xtab qolardi. Endi submodule merge'dan keyin ham, orqaga qaytishdan keyin ham pin'ga keltiriladi, pin o'zgarganda agent keshi ham yangilanadi. Merge va submodule yangilanishi orasida uzilgan tsikl keyingi ishga tushishda davom etadi. Orqaga qaytishda eski agentlarni olib bo'lmasa ham eski hub ko'tariladi: log'da `eski MeshCentral agentlari olinmadi` chiqadi, shunda `pnpm meshcentral:agents` ni bajarib hub qo'lda qayta yig'iladi (ungacha MeshAgent o'rnatish va yangilash ishlamasligi mumkin).

## Oqibatlar

- `main`ga tushgan va CI'dan o'tgan har qanday kod hub'ga va (paketga tegishli bo'lsa) kompyuterlarga avtomatik boradi: `main`ga merge — bu deploy. Merge faqat egasining ruxsati bilan.
- Hub qayta yig'ilishi bir necha soniya API'ni uzadi; dars paytida bajarilmaydi. Darssiz paytda ochiq panel qayta ulanadi.
- Har paket o'zgarishida ~330 MB GitHub'ga yuklanadi (ochiq repo: paket hammaga ko'rinadi; ichida maxfiy narsa yo'q, kalit va hub manzili yo'q).
- Skript o'zini ham yangilaydi, lekin commit'ni qo'shayotgan tsikl hali eski skriptda ishlaydi. Shuning uchun yuqoridagi submodule tuzatishi bilan bitta deploy'da MeshCentral pin'i o'zgartirilmaydi.
- Eski skript bilan `dirty_checkout` da qolgan hub (log'da `kutilmoqda: dirty_checkout`, `git status` da faqat `infra/meshcentral/upstream`) qo'lda tuzatiladi: `git submodule update --init && pnpm meshcentral:agents`, keyin `infra/compose` da `docker compose up -d --build`.
- **Ma'lum bo'shliqlar:** yangilanish navbati 24 soat (`TARGET_TTL_MS`): undan uzoq oflayn kompyuter keyingi relizni yoki panelda qo'lda berilgan yangilanishni kutadi. Hub yiqilsa baza avtomatik tiklanmaydi. Mac uxlab qolsa tekshiruv uyg'ongach ishlaydi.
