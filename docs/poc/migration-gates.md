# Migratsiya darvozalari indeksi

Reja: [E–H bosqichlari](../superpowers/plans/2026-12-21-e-h-bosqichlari.md), Task 1. Mezonlar: [`migration-criteria.md`](migration-criteria.md).

Darvoza qatorlari `migration-criteria.md` dagi qoidalar bilan tekshiriladi: `passed` faqat `results/<fayl>.json#<qator ID>` dalili, ruxsat etilgan muhit (`lab` hech qachon) va mavjud bayonnoma bilan. Qadam ID si qator ID siga teng bo'lishi shart. Darvoza qadami «bajarilmagan shartlar soni»: `stat` `count`, `unit` `ta`, `value` 0 va `limit` 0 (o'lchov qiymatlari `details` ga yoziladi). Fayldagi boshqa `limit` qabul qilinmaydi. `windows-pc`, `campus` va `staging` qatorlari `conditions.devices` yoki `conditions.hosts` talab qiladi.

Darvoza yopilishi uchun: uning barcha qatorlari, oldingi darvozalar va (G05 uchun K01–K12, H01 uchun M13, M14) mezonlar to'g'ri `passed` bo'lishi shart. Tekshirish: `node scripts/poc/criteria.mjs gate G05`. Chiqish kodi 0 faqat darvoza yopiq bo'lganda. H02/H04 o'chirishlari `G05` va `H01` yopilmaguncha qo'llanmaydi.

| Darvoza | Holat |
| --- | --- |
| `B06.video` | not_tested |
| `B06.xizmat` | not_tested |
| `B06.paket` | not_tested |
| `E07.imzo` | not_tested |
| `E07.migratsiya` | not_tested |
| `E07.qaytish` | not_tested |
| `E07.ruxsat` | not_tested |
| `E07.p1` | not_tested |
| `F07.tiklash` | not_tested |
| `F07.n-1` | not_tested |
| `F07.resurs` | not_tested |
| `F07.reja` | not_tested |
| `G01` | not_tested |
| `G02` | not_tested |
| `G03` | not_tested |
| `G04` | not_tested |
| `G05` | not_tested |
| `H01` | not_tested |

Ruxsat etilgan muhit va mazmun:

- `B06.video`: B06: video; muhit `windows-pc`.
- `B06.xizmat`: B06: xizmat; muhit `windows-pc`.
- `B06.paket`: B06: paket; muhit `windows-pc`.
- `E07.imzo`: E07: imzolangan relizlar; muhit `windows-pc`.
- `E07.migratsiya`: E07: ma'lumot ko'chirish; muhit `staging`.
- `E07.qaytish`: E07: qaytish; muhit `windows-pc`.
- `E07.ruxsat`: E07: ruxsat va maxfiylik; muhit `windows-pc`.
- `E07.p1`: E07: ochiq P1 qolmadi; muhit `windows-pc`.
- `F07.tiklash`: F07: tiklash; muhit `staging`.
- `F07.n-1`: F07: N−1; muhit `staging`.
- `F07.resurs`: F07: resurs; muhit `staging`.
- `F07.reja`: F07: tarqatish rejasi va auto-update qarori; muhit `decision`.
- `G01`: G01 to'lqini; muhit `campus`.
- `G02`: G02 to'lqini; muhit `campus`.
- `G03`: G03 to'lqini; muhit `campus`.
- `G04`: G04 to'lqini; muhit `campus`.
- `G05`: G05 to'lqini; K01–K12 ham `passed` bo'lishi shart; muhit `campus`.
- `H01`: H01 skani; M13 va M14 ham `passed` bo'lishi shart; muhit `campus`.
