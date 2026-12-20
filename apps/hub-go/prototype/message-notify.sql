-- Faqat B01 sinov bazasi uchun. Tranzaksiya commit bo‘lgach qurilma navbatini uyg‘otadi.
CREATE OR REPLACE FUNCTION ns_wake_message_target() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ns_message_target', NEW.device_id::text);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER ns_message_target_changed
AFTER INSERT OR UPDATE OF status ON command_targets
FOR EACH ROW WHEN (NEW.status <> 'sent')
EXECUTE FUNCTION ns_wake_message_target();
