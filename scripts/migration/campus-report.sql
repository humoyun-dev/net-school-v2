-- F01/F03: oynadagi har buyruq nishoni uchun bitta CSV qator (kvitansiyalar, dars va qurilma xonasi). Faqat o'qiydi.
-- Ishga tushirish (faqat-SELECT DB roli bilan): psql -X -q --csv -v from='2026-12-21T09:00:00Z' -v to='2026-12-21T10:30:00Z'
--   [-v rooms='<uuid>,<uuid>'] -f campus-report.sql
-- Oyna: commands.issued_at in [:from, :to). :rooms bo'lmasa hamma xona.
-- Qatorlar: `target` (command_targets), `missing` (buyruq berilganda dars a'zosi bo'lgan, lekin nishoni yo'q qurilma:
-- hamma a'zoga yuborilgan buyruqda bu yo'qotish) va oxirgi `total` (target + missing soni va oyna).
-- Faqat tezkor `fanout` buyruqlari (targetDeviceIds'siz) uchun `missing` ma'noli: tanlangan qurilmalarga yuborilgan buyruqda
-- qolgan a'zolar ham `missing` bo'ladi. campus_report.py total ni tekshiradi (kesilgan CSV 2 kodi bilan tugaydi).
-- Kadr, matn yoki o'quvchi ismi chiqmaydi. Kvitansiyalar bitta o'tishda guruhlanadi (command_receipts da FK dan boshqa indeks yo'q).
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
\if :{?rooms}
\else
\set rooms ''
\endif

WITH w AS (
  SELECT c.id AS command_id, c.lesson_id, c.type, c.issued_at, l.room_id AS lesson_room
    FROM commands c
    JOIN lessons l ON l.id = c.lesson_id
   WHERE c.issued_at >= :'from'::timestamptz AND c.issued_at < :'to'::timestamptz
     AND (:'rooms' = '' OR l.room_id = ANY (string_to_array(:'rooms', ',')::uuid[]))
), r AS (
  SELECT command_id, device_id,
         count(*) FILTER (WHERE status = 'acknowledged') AS acknowledged,
         count(*) FILTER (WHERE status = 'succeeded') AS succeeded,
         count(*) FILTER (WHERE status = 'failed') AS failed,
         count(*) FILTER (WHERE status = 'acknowledged' AND received_at > first_final) AS ack_after_final
    FROM (SELECT x.command_id, x.device_id, x.status, x.received_at,
                 min(x.received_at) FILTER (WHERE x.status IN ('succeeded', 'failed'))
                   OVER (PARTITION BY x.command_id, x.device_id) AS first_final
            FROM command_receipts x JOIN w ON w.command_id = x.command_id) x
   GROUP BY command_id, device_id
), t AS (
  SELECT 'target' AS kind, w.lesson_room AS room_id, w.lesson_id, w.command_id, w.type, w.issued_at, ct.device_id,
         ct.sent_at, ct.acknowledged_at, ct.finished_at, ct.status,
         coalesce(r.acknowledged, 0) AS r_acknowledged, coalesce(r.succeeded, 0) AS r_succeeded,
         coalesce(r.failed, 0) AS r_failed, coalesce(r.ack_after_final, 0) AS r_ack_after_final,
         CASE WHEN ld.lesson_id IS NOT NULL THEN w.lesson_room END AS lesson_room_id, d.room_id AS device_room_id
    FROM w
    JOIN command_targets ct ON ct.command_id = w.command_id
    JOIN devices d ON d.id = ct.device_id
    LEFT JOIN lesson_devices ld ON ld.lesson_id = w.lesson_id AND ld.device_id = ct.device_id
    LEFT JOIN r ON r.command_id = ct.command_id AND r.device_id = ct.device_id
  UNION ALL
  SELECT 'missing', w.lesson_room, w.lesson_id, w.command_id, w.type, w.issued_at, ld.device_id,
         NULL, NULL, NULL, 'missing', 0, 0, 0, 0, w.lesson_room, d.room_id
    FROM w
    JOIN lesson_devices ld ON ld.lesson_id = w.lesson_id AND ld.joined_at <= w.issued_at
                          AND (ld.released_at IS NULL OR ld.released_at > w.issued_at)
    JOIN devices d ON d.id = ld.device_id
   WHERE NOT EXISTS (SELECT 1 FROM command_targets ct WHERE ct.command_id = w.command_id AND ct.device_id = ld.device_id)
)
SELECT kind, room_id, lesson_id, command_id, type, issued_at, device_id, sent_at, acknowledged_at, finished_at, status,
       r_acknowledged, r_succeeded, r_failed, r_ack_after_final, lesson_room_id, device_room_id, total, window_from, window_to
  FROM (
    SELECT 0 AS o, kind, room_id::text, lesson_id::text, command_id::text, type,
           to_char(issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS issued_at, device_id::text,
           to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sent_at,
           to_char(acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS acknowledged_at,
           to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS finished_at, status,
           r_acknowledged::text, r_succeeded::text, r_failed::text, r_ack_after_final::text,
           lesson_room_id::text, device_room_id::text, '' AS total, '' AS window_from, '' AS window_to
      FROM t
    UNION ALL
    SELECT 1, 'total', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', (SELECT count(*) FROM t)::text,
           to_char(:'from'::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           to_char(:'to'::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  ) u
 ORDER BY o, room_id, issued_at, command_id, device_id;
