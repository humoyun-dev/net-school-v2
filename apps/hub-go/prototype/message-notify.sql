-- Faqat B01 sinov bazasi uchun. Tranzaksiya commit bo‘lgach qurilma navbatini uyg‘otadi.
CREATE OR REPLACE FUNCTION ns_wake_message_target() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ns_message_target', NEW.device_id::text);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER ns_message_target_changed
AFTER INSERT ON command_targets
FOR EACH ROW WHEN (NEW.status IN ('pending', 'sent'))
EXECUTE FUNCTION ns_wake_message_target();

-- ACK navbat boshini bo‘shatadi. Undan keyingi yakuniy tasdiq navbatni o‘zgartirmaydi.
CREATE OR REPLACE TRIGGER ns_message_queue_changed
AFTER UPDATE OF status ON command_targets
FOR EACH ROW WHEN (
  (OLD.status IN ('pending', 'sent')) <> (NEW.status IN ('pending', 'sent'))
  OR (OLD.status = 'sent' AND NEW.status = 'pending')
)
EXECUTE FUNCTION ns_wake_message_target();

-- Har nazorat ulanishi uchun qayta ishlatilmaydigan raqam. Qurilma boshiga PG ulanishi kerak emas.
CREATE SEQUENCE IF NOT EXISTS ns_message_gateway_seq AS integer NO CYCLE;

CREATE TABLE IF NOT EXISTS ns_message_sessions (
  device_id uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  site_id uuid NOT NULL,
  key_fingerprint text NOT NULL,
  gateway_id integer NOT NULL,
  session_id uuid NOT NULL DEFAULT gen_random_uuid()
);

CREATE OR REPLACE TRIGGER ns_message_session_changed
AFTER UPDATE ON ns_message_sessions
FOR EACH ROW EXECUTE FUNCTION ns_wake_message_target();
