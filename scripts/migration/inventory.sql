-- A01/A03. Ishga tushirish va sanash qoidalari: docs/poc/migration-inventory.md.
BEGIN READ ONLY;

WITH reported AS (
    SELECT d.id, d.site_id, d.room_id, d.last_heartbeat_at, d.helper_status_at,
           c.report ->> 'os' AS family,
           d.helper_status #>> '{inventory,edition}' AS edition,
           CASE WHEN jsonb_typeof(d.helper_status #> '{inventory,build}') = 'number'
                     AND d.helper_status #>> '{inventory,build}' ~ '^[1-9][0-9]{0,8}$'
                THEN d.helper_status #>> '{inventory,build}' END AS build
    FROM public.devices d
    LEFT JOIN public.device_capabilities c ON c.device_id = d.id AND c.organization_id = d.organization_id
    WHERE d.retired_at IS NULL
), endpoints AS (
    SELECT id, site_id, room_id,
           CASE WHEN family IN ('windows', 'macos', 'linux', 'chromeos', 'android', 'ios', 'ipados', 'other')
                THEN family ELSE 'nomalum' END AS os,
           -- Erkin matn o‘rniga faqat versiya raqamini chiqaramiz.
           coalesce(CASE WHEN family IN ('linux', 'macos') THEN
               substring(edition FROM '^[[:alpha:]][[:alpha:] /-]* ([0-9]{1,3}(?:\.[0-9]{1,3}){0,2})(?: LTS| \([[:alpha:] -]+\))?$')
           END, CASE WHEN build IS NOT NULL THEN
               CASE WHEN family = 'windows' THEN 'build ' WHEN family IN ('linux', 'macos') THEN 'major '
                    ELSE 'helper ' END || build
           END, 'nomalum') AS version,
           CASE WHEN last_heartbeat_at > now() - interval '30 seconds' AND last_heartbeat_at <= now() THEN 'yangi'
                WHEN last_heartbeat_at <= now() THEN 'eski' ELSE 'nomalum' END AS heartbeat,
           CASE WHEN helper_status_at >= now() - interval '90 seconds' AND helper_status_at <= now() THEN 'yangi'
                WHEN helper_status_at <= now() THEN 'eski' ELSE 'nomalum' END AS helper
    FROM reported
)
SELECT s.name AS bino, r.name AS xona,
       CASE WHEN grouping(r.id) = 1 THEN 'bino_jami'
            WHEN grouping(e.os) = 0 THEN 'os_kesimi'
            WHEN r.id IS NULL THEN 'xonasiz_jami' ELSE 'xona_jami' END AS satr,
       e.os AS kuzatilgan_os, e.version AS kuzatilgan_versiya,
       count(e.id) AS royxatdagi_qurilmalar,
       count(*) FILTER (WHERE e.heartbeat = 'yangi') AS heartbeat_yangi,
       count(*) FILTER (WHERE e.heartbeat = 'eski') AS heartbeat_eski,
       count(*) FILTER (WHERE e.heartbeat = 'nomalum') AS heartbeat_nomalum,
       count(*) FILTER (WHERE e.helper = 'yangi') AS helper_yangi,
       count(*) FILTER (WHERE e.helper = 'eski') AS helper_eski,
       count(*) FILTER (WHERE e.helper = 'nomalum') AS helper_nomalum
FROM public.sites s
LEFT JOIN (public.rooms r FULL JOIN endpoints e ON e.room_id = r.id)
       ON s.id = coalesce(r.site_id, e.site_id)
GROUP BY s.id, s.name, GROUPING SETS ((), (r.id, r.name), (r.id, r.name, e.os, e.version))
HAVING count(e.id) > 0 OR (grouping(e.os) = 1 AND (grouping(r.id) = 1 OR r.id IS NOT NULL))
ORDER BY s.name, s.id, grouping(r.id) DESC, r.name NULLS LAST, grouping(e.os) DESC, e.os, e.version;

COMMIT;
