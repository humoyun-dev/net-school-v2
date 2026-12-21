-- Zaxira tiklashni tekshirish: har jadval uchun qatorlar soni, kalit min/max md5 qiymatlari va kalitlar to‘plamining md5 qiymati,
-- keyin har FK uchun yetim qatorlar soni. Chiqadigan narsa: jadval/FK nomi, sonlar va md5 xeshlar. Kalit yoki qator matni hech qachon.
-- Faqat o‘qiydi. psql -X -At -F '|' bilan stdin orqali ishga tushiriladi (\gexec kerak).
-- Kalit: PK ustunlari matni (PK bo‘lmasa butun qator matni). COLLATE "C": ikki bazaning locale'i farq qilsa ham tartib bir xil.

SELECT format(
  $q$SELECT %L AS jadval, count(*), md5(min(k COLLATE "C")), md5(max(k COLLATE "C")),
     md5(coalesce(string_agg(k, ',' ORDER BY k COLLATE "C"), '')) FROM (SELECT %s AS k FROM %I.%I t) s$q$,
  'jadval ' || n.nspname || '.' || c.relname,
  coalesce(
    (SELECT 'concat_ws(''|'', ' || string_agg(format('t.%I::text', a.attname), ', ' ORDER BY a.attnum) || ')'
       FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE i.indrelid = c.oid AND i.indisprimary),
    't::text'),
  n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
ORDER BY n.nspname, c.relname
\gexec

SELECT format(
  $q$SELECT %L, count(*) FROM %s c WHERE %s AND NOT EXISTS (SELECT 1 FROM %s p WHERE %s)$q$,
  'fk ' || k.conname || ' (' || k.conrelid::regclass || ')',
  k.conrelid::regclass,
  (SELECT string_agg(format('c.%I IS NOT NULL', a.attname), ' AND ')
     FROM unnest(k.conkey) u(attnum) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum),
  k.confrelid::regclass,
  (SELECT string_agg(format('p.%I = c.%I', pa.attname, ca.attname), ' AND ')
     FROM unnest(k.conkey, k.confkey) u(cnum, pnum)
     JOIN pg_attribute ca ON ca.attrelid = k.conrelid AND ca.attnum = u.cnum
     JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = u.pnum))
FROM pg_constraint k
WHERE k.contype = 'f'
ORDER BY k.conrelid::regclass::text, k.conname
\gexec

SELECT 'indekslar', count(*) FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema');
