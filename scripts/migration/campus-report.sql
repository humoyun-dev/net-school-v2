-- F01/F03: oynadagi har buyruq nishoni uchun bitta CSV qator (kvitansiyalar, dars va qurilma xonasi). Faqat o'qiydi.
-- Ishga tushirish: psql -X -q --csv -v from='2026-12-21T09:00:00Z' -v to='2026-12-21T10:30:00Z' [-v rooms='<uuid>,<uuid>'] -f campus-report.sql
-- Oyna: commands.issued_at in [:from, :to). :rooms bo'lmasa hamma xona. Oxirgi qator `total`: nishon qatorlari soni va oyna.
-- campus_report.py shu soni tekshiradi (kesilgan CSV 2 kodi bilan tugaydi). Kadr, matn yoki o'quvchi ismi chiqmaydi.
\set ON_ERROR_STOP on
\if :{?rooms}
\else
\set rooms ''
\endif

WITH t AS (
  SELECT l.room_id, c.lesson_id, c.id AS command_id, c.type, c.issued_at, ct.device_id, ct.sent_at,
         ct.acknowledged_at, ct.finished_at, ct.status,
         r.acknowledged AS r_acknowledged, r.succeeded AS r_succeeded, r.failed AS r_failed,
         r.ack_after_final AS r_ack_after_final,
         CASE WHEN ld.lesson_id IS NOT NULL THEN l.room_id END AS lesson_room_id,
         d.room_id AS device_room_id
    FROM commands c
    JOIN lessons l ON l.id = c.lesson_id
    JOIN command_targets ct ON ct.command_id = c.id
    JOIN devices d ON d.id = ct.device_id
    LEFT JOIN lesson_devices ld ON ld.lesson_id = c.lesson_id AND ld.device_id = ct.device_id
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE x.status = 'acknowledged') AS acknowledged,
             count(*) FILTER (WHERE x.status = 'succeeded') AS succeeded,
             count(*) FILTER (WHERE x.status = 'failed') AS failed,
             count(*) FILTER (WHERE x.status = 'acknowledged' AND x.received_at > f.first_final) AS ack_after_final
        FROM command_receipts x
        CROSS JOIN (SELECT min(y.received_at) AS first_final FROM command_receipts y
                     WHERE y.command_id = ct.command_id AND y.device_id = ct.device_id
                       AND y.status IN ('succeeded', 'failed')) f
       WHERE x.command_id = ct.command_id AND x.device_id = ct.device_id
    ) r
   WHERE c.issued_at >= :'from'::timestamptz AND c.issued_at < :'to'::timestamptz
     AND (:'rooms' = '' OR l.room_id = ANY (string_to_array(:'rooms', ',')::uuid[]))
)
SELECT kind, room_id, lesson_id, command_id, type, issued_at, device_id, sent_at, acknowledged_at, finished_at, status,
       r_acknowledged, r_succeeded, r_failed, r_ack_after_final, lesson_room_id, device_room_id, total, window_from, window_to
  FROM (
    SELECT 0 AS o, 'target' AS kind, room_id::text, lesson_id::text, command_id::text, type,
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
