-- H01/M13: talaba qurilmalari xizmat yuborgan `legacy:found` / `legacy:none` belgisi bo'yicha, xonalar kesimida. Faqat o'qiydi.
-- Ishga tushirish: psql -X -q --csv -f legacy-report.sql  (ulanish sslmode=verify-full va CA fayl bilan)
-- unreported: hisobot yo'q, 90 soniyadan (apps/api HELPER_STATUS_FRESH_MS) eski yoki belgisiz. U "toza" emas: o'chiq PC
-- yoki eski helper ham shunga tushadi, shuning uchun PC'lar yoniq paytda yurgiziladi.
-- Chiqarilgan (retired) va Chromebook (machine_id) qurilmalari kirmaydi. room_id bo'sh qatori: xonaga biriktirilmaganlar.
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
    FROM devices
   WHERE retired_at IS NULL AND machine_id IS NULL
)
SELECT coalesce(room_id::text, '') AS room_id,
       count(*) FILTER (WHERE state = 'found') AS legacy_found,
       count(*) FILTER (WHERE state = 'none') AS legacy_none,
       count(*) FILTER (WHERE state = 'unreported') AS unreported,
       json_agg(hostname ORDER BY hostname)::text AS hostnames
  FROM d
 GROUP BY room_id
 ORDER BY room_id;

COMMIT;
