# NetSchool

Maktab sinflari uchun masofaviy qurilma boshqaruvi va dars boshqaruvi. Masofaviy qurilma boshqaruvi dvigateli sifatida [MeshCentral](https://github.com/Ylianst/MeshCentral) ishlatiladi.

Arxitektura: [docs/architecture/NETSCHOOL_ARCHITECTURE_v1.md](docs/architecture/NETSCHOOL_ARCHITECTURE_v1.md)

## Tuzilma

| Yo'l | Mazmun |
|---|---|
| `apps/api/` | School hub API (NestJS): oflayn login, rollar, tashkilot/site/xona, audit; `netschool-admin` CLI |
| `apps/web/` | O'qituvchi va IT admin veb-paneli (React) |
| `apps/companion/` | O'quvchi kompyuteridagi Electron ilovasi — [README](apps/companion/README.md) |
| `native/helper/` | Windows SYSTEM helper xizmati (Go) |
| `packages/remote-viewer/` | Panel ichidagi masofaviy ekran ko'ruvchisi |
| `packages/domain/` | Transportdan mustaqil tiplar, portlar va ruxsat qoidalari (`authorize`) |
| `packages/contracts/` | Versiyalangan schema'lar (capability report, REST v1 DTO'lari) |
| `packages/meshcentral-adapter/` | MeshCentral bilan gaplashadigan yagona kod: `control.ashx` klienti, inventory, eventlar, sessiya principal'lari |
| `packages/session-gateway/` | Remote session gateway: bir martalik ticket, gateway cookie, filtrlangan HTTP/WebSocket reverse proxy, revoke (MeshCentral'ni bilmaydi) |
| `packages/test-support/` | Testlar uchun umumiy yordamchilar (self-signed sertifikat va b.) |
| `tests/contracts/` | Pin qilingan real MeshCentral'ga qarshi contract testlar |
| `tests/e2e/` | MVP qabul mezonlari butun stek ustida ([ADR 0016](docs/adr/0016-mvp-acceptance.md)) |
| `infra/meshcentral/` | MeshCentral pin (`upstream.lock.json`), `upstream/` submodule, qattiqlashtirilgan config shabloni, Dockerfile |
| `infra/compose/` | School hub deploy (postgres, meshcentral, api) — [README](infra/compose/README.md) |
| `docs/architecture/` | Arxitektura hujjatlari |
| `docs/adr/` | Qarorlar va sabablar |
| `docs/superpowers/plans/` | Yo'l xaritasi va sub-plan rejalari |

## Klon qilish

```bash
git clone --recurse-submodules git@github.com:humoyun-dev/net-school-v2.git
# yoki klondan keyin:
git submodule update --init
```

`infra/meshcentral/upstream` MeshCentral'ning aniq commit'iga pin qilingan, uni to'g'ridan-to'g'ri tahrirlamang. Yangilash tartibi: [infra/meshcentral/README.md](infra/meshcentral/README.md).

## Ishlab chiqish

Node 24+ va pnpm 11 kerak.

```bash
pnpm install
pnpm meshcentral:install   # submodule'dagi MeshCentral bog'liqliklari (contract testlar uchun)
pnpm test                  # unit testlar (API DB testlari lokal PGlite'da; TEST_DATABASE_URL bo'lsa real PostgreSQL)
pnpm test:contract         # vaqtinchalik real MeshCentral ishga tushirib, adapterni tekshiradi (~2 daqiqa)
pnpm test:e2e              # MVP qabul mezonlari: real MeshCentral + hub + Companion yadrosi (~2 daqiqa)
pnpm typecheck && pnpm lint
pnpm build:api             # apps/api/dist/{main,cli}.mjs
```

Hub'ni ishga tushirish (Docker Compose): [infra/compose/README.md](infra/compose/README.md).
