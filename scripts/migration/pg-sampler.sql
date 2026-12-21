-- F02/F06/G04: bazadagi yuk namunasi. Har qator `metrika|son`. Faqat o'qiydi (sessiya default_transaction_read_only=on).
-- Ishga tushirish: psql -X -q -At -F'|' -v ON_ERROR_STOP=1 -f pg-sampler.sql (sample_host.py record --source pg shuni yuritadi).
-- Ruxsat: SELECT outbox ga va `pg_read_all_stats` roli. Usiz boshqa sessiyalarning holati va kutish hodisasi yashirin chiqadi
-- (bo'sh baza bo'lib ko'rinadi): `masked_sessions` > 0 bo'lsa sample_host.py summarize buni xato deb to'xtatadi.
SET default_transaction_read_only = on;
SELECT 'outbox_depth', count(*) FROM outbox WHERE processed_at IS NULL AND attempts < 10;
SELECT 'outbox_parked', count(*) FROM outbox WHERE processed_at IS NULL AND attempts >= 10;
SELECT 'outbox_oldest_age_s', coalesce(round(extract(epoch FROM now() - min(created_at))::numeric, 3), 0)
  FROM outbox WHERE processed_at IS NULL AND attempts < 10;
SELECT 'conn.' || state, count(*) FROM pg_stat_activity
 WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND state IS NOT NULL
 GROUP BY state;
SELECT 'wait.' || wait_event_type || '.' || wait_event, count(*) FROM pg_stat_activity
 WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
   AND wait_event IS NOT NULL AND wait_event_type <> 'Client'
 GROUP BY wait_event_type, wait_event;
SELECT 'blocked', count(*) FROM pg_stat_activity
 WHERE datname = current_database() AND backend_type = 'client backend' AND cardinality(pg_blocking_pids(pid)) > 0;
SELECT 'masked_sessions', count(*) FROM pg_stat_activity
 WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND state IS NULL;
