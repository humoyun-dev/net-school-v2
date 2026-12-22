# Migratsiya mezonlari indeksi (18 mezon)

Spec: [28 haftalik ish jadvali](../superpowers/plans/2026-12-21-dotnet-go-ish-jadvali.md), «Qabul mezonlari». Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 1.

Katak grammatikasi `capability-matrix.md` dagidek: `not_tested`, `passed (dalil)`, `partial (dalil)`, `failed (dalil)`. `passed` uchun qoidalar qat'iyroq (`node scripts/poc/criteria.mjs` tekshiradi):

- Dalil faqat `results/<fayl>.json#<mezon ID>` shaklida bo'ladi. Qadam ID si qator ID siga teng, qadam holati `passed`. `stat`, `unit` va `limit` `CRITERIA` dagi bilan aynan bir xil, `value` esa manfiy bo'lmagan son va chegaradan oshmaydi. Chegara `scripts/poc/criteria.mjs` dagi `CRITERIA` dan olinadi.
- `environment` quyidagi ro'yxatdagi muhit bo'lishi shart. `lab` (Mac mashqi) hech qachon `passed` bo'lmaydi va `results/` ga yozilmaydi. `details.withinLimit` (lab belgisi) bo'lgan qadam, hamda `conditions`, `clockSync.hosts` yoki `details` da Mac, Wine yoki lab belgisi bor dalil e'lon qilingan muhitdan qat'i nazar rad etiladi.
- `date` haqiqiy `YYYY-MM-DD` sana bo'ladi va kelajakda emas. `release` (hub, student, teacher) haqiqiy versiyalar bo'ladi (`TODO` yoki bo'sh emas). `conditions` oddiy obyekt bo'ladi. `windows-pc`, `campus` va `staging` muhitlarida `conditions.devices` yoki `conditions.hosts` (qurilma ID si yoki hostname) bo'sh bo'lmasligi shart.
- `protocol` mavjud, bo'sh bo'lmagan `results/*-manual.md` fayli. Unda to'ldirilgan `- Reliz:` qatori (dalildagi versiyalar bilan) va to'ldirilgan `Imzo yoki tasdiq (rol):` qatori bor. Bo'sh shablon nusxasi o'tmaydi.
- `expected` va `observed` berilgan bo'lsa, ikkalasi son va teng bo'lishi shart. K10, K11, K12 va M17 uchun ular majburiy, `expected > 0` (kvitansiyasiz bo'sh oyna «0 yo'qotish» deb o'qilmasin).
- K02, K03, K05, K06 uchun `clockSync.maxOffsetMs` 0 dan 1 gacha va `clockSync.hosts` bo'sh bo'lmagan ro'yxat. K02, K03, K05, K06, K08, K09 uchun `conditions.server` 16 yadro va 32 GiB.
- Qo'lda bayonnoma (`*-manual.md`) mezonni bitta o'zi yopa olmaydi.

Bo'sh shablonlar: [`templates/migration-evidence.json`](templates/migration-evidence.json), [`templates/migration-protocol.md`](templates/migration-protocol.md). Darvozalar: [`migration-gates.md`](migration-gates.md).

| Mezon | Holat |
| --- | --- |
| `K01` | not_tested |
| `K02` | not_tested |
| `K03` | not_tested |
| `K04` | not_tested |
| `K05` | not_tested |
| `K06` | not_tested |
| `K07` | not_tested |
| `K08` | not_tested |
| `K09` | not_tested |
| `K10` | not_tested |
| `K11` | not_tested |
| `K12` | not_tested |
| `M13` | not_tested |
| `M14` | not_tested |
| `M15` | not_tested |
| `M16` | not_tested |
| `M17` | not_tested |
| `M18` | not_tested |

Mezonlar tavsifi (ID, ko'rsatkich, chegara, muhit, yig'uvchi, mashq → fizik yopish):

- `K01` Simli tarmoq, video faol: p95 ≤ 2 ms; muhit campus; `NetProbe`; F04 → G05.
- `K02` Bir xona xabari, 3 000 ulangan, 30 oluvchi: p95 ≤ 50 ms; muhit campus; server, soat; `campus_report.py --scope room`; F01, F03 → G05.
- `K03` 100 xona xabari: p95 ≤ 250 ms; muhit campus; server, soat; `campus_report.py --scope campus`; F03 → G05.
- `K04` Ekran namoyishi: p95 ≤ 150 ms; muhit campus; `display-latency.py`, `show-markers.ps1`; F04 → G05.
- `K05` Bir xona qayta ulanishi: p95 ≤ 2 s; muhit campus; server, soat; `reconnect_watch.py`; F05 → G05.
- `K06` Kampus qayta ulanishi: p95 ≤ 5 s; muhit campus; server, soat; `reconnect_watch.py`; F05 → G05.
- `K07` Paket yo‘qolishi, eng yomon xona: ulush ≤ 0.1 %; muhit campus; `NetProbe`; F04 → G05.
- `K08` Server CPU: p95 ≤ 70 %; muhit campus; server; `sample_host.py`; F02, F06 → G05.
- `K09` Server RAM: maks ≤ 75 %; muhit campus; server; `sample_host.py`; F02, F06 → G05.
- `K10` Yo‘qolgan xabarlar: 0; muhit campus; `campus_report.py`; F01 → G05.
- `K11` Takroriy bajarish: 0; muhit campus; `campus_report.py`; F01 → G05.
- `K12` Xona chegarasi: 0; muhit campus; `campus_report.py`; F01 → G05.
- `M13` Ishlayotgan Electron/WebView2 jarayonlari: 0; muhit campus; `legacy-report.sql`, `legacy-scan.ps1`; — → H01.
- `M14` Electron/WebView2 qolgan paket: 0; muhit release; `package-scan.sh`; E02 → H01.
- `M15` Electron talab qiladigan yig‘ish vositasi: 0; muhit clean-build; `electron-refs.sh`; H02 → H03.
- `M16` Electron talab qiladigan CI bosqichi: 0; muhit clean-build; `electron-refs.sh`; H02 → H03.
- `M17` API mosligi: o‘tmagan majburiy ssenariylar: 0; muhit release; `evidence.py from-vitest`; C08 → H05.
- `M18` Ko‘chirishda yo‘qolgan yozuv yoki fayl: 0; muhit staging; `data-check.sh`; E03 → F07.
