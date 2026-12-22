# Tarmoq

## 1. Segmentlar (A01 xona varag'i)

**Hali yig'ilmagan.** Varaq hub inventaridan tuziladi va joyida to'ldiriladi ([tartib](../poc/migration-inventory.md), repo ildizidan):

```sh
PGSERVICE=netschool_inventory psql -Xq --csv -v ON_ERROR_STOP=1 -f scripts/migration/inventory.sql -o inventar.csv &&
  python3 scripts/migration/room-survey.py inventar.csv > xona-shabloni.csv
```

To'ldirilgan varaqdagi `tarmoq_yoli` ustunidan shu jadval yoziladi:

| Kommutator segmenti | Xonalar | Hubgacha yo'l | VLAN |
| --- | --- | --- | --- |
| belgilanmagan | | | |

## 2. Hubga kiruvchi portlar

| Port | Protokol | Kim ulanadi | Nima | Qayerda belgilangan |
| --- | --- | --- | --- | --- |
| 443 | TCP | Talaba va o'qituvchi PC'lari, admin brauzeri | API, panel, WebSocket, LiveKit signali (`/rtc`) | [`compose.yaml`](../../infra/compose/compose.yaml) |
| 8444 | TCP | O'qituvchi va admin brauzeri | Masofaviy sessiya shlyuzi | `compose.yaml` |
| 4433 | TCP | Talaba PC'lari (MeshAgent) | MeshCentral agent porti | [`compose.poc.yaml`](../../infra/compose/compose.poc.yaml) (`init.sh` uni `COMPOSE_FILE` ga qo'shadi) |
| 7881 | TCP | Ekran uzatish qatnashchilari | LiveKit media, TCP | [`compose.media.yaml`](../../infra/compose/compose.media.yaml) |
| 7882–7897 | UDP | Ekran uzatish qatnashchilari | LiveKit media | `compose.media.yaml` |

PostgreSQL (5432), MeshCentral boshqaruvi (4430) va LiveKit signali (7880) tashqariga ochilmaydi.

### Media portlari: diqqat

- Migratsiya daraxtida UDP portlari **7882–7897**.
- `main` (va `main` dan joylashtirilgan hub) hamda pilot shoxidagi maktab hubi hali **50000–50100/udp** ni ochadi. `fix/media-udp-ports` shoxi `main` ga **merge qilinmagan** (faqat lokal, push qilinmagan).
- 7882–7897/udp hub firewall'ida va tarmoq qurilmalarida (VLAN, router filtri) o'zgarish joylashtirilishidan **oldin** ochiladi. Eski qoida namoyishda rasm chiqqani tekshirilgandan keyin o'chiriladi ([compose README](../../infra/compose/README.md)).

Windows hubda, administrator PowerShell:

```powershell
New-NetFirewallRule -DisplayName NetSchool-TCP -Direction Inbound -Protocol TCP -LocalPort 443,8444,4433,7881 -Action Allow
New-NetFirewallRule -DisplayName NetSchool-Media-UDP -Direction Inbound -Protocol UDP -LocalPort 7882-7897 -Action Allow
```

## 3. Manzil va ichki tarmoq

- Hubga doimiy IP yoki DNS nomi beriladi: u sertifikatga va agent sozlamasiga yoziladi. LiveKit IP talab qiladi (`LIVEKIT_NODE_IP`).
- Compose ichki tarmog'i standart `172.31.250.0/24`. Maktab tarmog'i bilan to'qnashsa `.env` da `HUB_SUBNET`, `HUB_DYNAMIC_RANGE` va `API_IP` birga almashtiriladi.
- Wake-on-LAN uchun BIOS va tarmoq kartasi qo'llashi, kompyuter tokda bo'lishi va **o'sha segmentda** yoqiq agent bo'lishi kerak ([ADR 0010](../adr/0010-power-management.md)).
- Tekshiruv, boshqa LAN kompyuteridan: `curl --cacert hub-ca.pem https://<IP>/api/v1/healthz`. TLS tekshiruvi o'chirilmaydi.

## 4. Soat sinxronligi (NTP)

**NTP manbai hali belgilanmagan.** Repo hech qayerda vaqt manbasini sozlamaydi. IT mas'uli tanlaydi:

| Hostlar | NTP manbai | Mas'ul rol |
| --- | --- | --- |
| Hub va LiveKit tugunlari | belgilanmagan | |
| Talaba va o'qituvchi PC'lari | belgilanmagan | |
| Kampus hublari va markaz | belgilanmagan | |

Talablar:

- Qurilma va hub soati **30 soniyadan** ko'p farq qilsa, imzolangan so'rov `401` bilan rad etiladi.
- Kampus hubi va markaz orasida ham 30 soniya. `401 unauthenticated` takrorlansa qayta juftlamang, ikkala hubda NTP'ni tuzating.
- O'lchov hostlarida (yuk mashinasi, hub, shlyuzlar, baza) `chrony`, eng katta farq **1 ms** (K02, K03, K05, K06). O'lchash: [F runbook](../poc/migration-f-load.md), `clock_collect.py`.
