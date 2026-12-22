-- H01/M13: talaba qurilmalari xizmat yuborgan `legacy:found` / `legacy:none` belgisi bo'yicha, xonalar kesimida. Faqat o'qiydi.
-- Ishga tushirish: psql -X -q --csv -f legacy-report.sql  (ulanish sslmode=verify-full va CA fayl bilan)
-- unreported: hisobot yo'q, 90 soniyadan (apps/api HELPER_STATUS_FRESH_MS) eski yoki belgisiz. U "toza" emas: o'chiq PC
-- yoki eski helper ham shunga tushadi, shuning uchun PC'lar yoniq paytda yurgiziladi.
-- Chiqarilgan (retired) qurilmalar va Chromebook'lar (tokeni platform = 'chromeos') kirmaydi. machine_id bilan ajratib
-- bo'lmaydi: Windows xona tokeni (nsk_) ham uni yozadi. room_id bo'sh qatori: xonaga biriktirilmaganlar.
-- generated_at: so'rov vaqti; legacy_collect.py eski CSV ni shu bilan rad etadi (fayl vaqti nusxalashda yangilanadi).
-- hostnames: xonadagi qurilma nomlari (JSON); legacy_collect.py talaba PC skanini xonaga shu bilan bog'laydi.
\set ON_ERROR_STOP on

BEGIN READ ONLY;

WITH d AS (
  SELECT room_id, hostname,
         CASE
           WHEN helper_status_at IS NULL OR helper_status_at < now() - interval '90 seconds' THEN 'unreported'
           WHEN helper_status -> 'features' @> '["legacy:found"]' THEN 'found'
           WHEN helper_status -> 'features' @> '["legacy:none"]' THEN 'none'
           ELSE 'unreported'
         END AS state
    FROM devices d
   WHERE retired_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM chromeos_enrollment_tokens t
                      WHERE t.id = d.chromeos_token_id AND t.platform = 'chromeos')
)
SELECT coalesce(room_id::text, '') AS room_id,
       count(*) FILTER (WHERE state = 'found') AS legacy_found,
       count(*) FILTER (WHERE state = 'none') AS legacy_none,
       count(*) FILTER (WHERE state = 'unreported') AS unreported,
       json_agg(hostname ORDER BY hostname)::text AS hostnames,
       to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS generated_at
  FROM d
 GROUP BY room_id
 ORDER BY room_id;

COMMIT;
