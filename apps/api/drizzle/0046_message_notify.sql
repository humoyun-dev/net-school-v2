-- Qo'lda yozilgan migratsiya: drizzle-kit trigger, PL/pgSQL funksiya va `AS integer` ketma-ketlikni chiqara olmaydi.
-- Go hubining qurilma buyruqlari kanali (`GET /device/commands` long-poll va `/device/messages/ws`) va outbox ishchisi
-- shu PostgreSQL ishoralari bilan uyg'onadi. NestJS ularni tinglamaydi, unga ta'sir qilmaydi.
-- Tranzaksiya commit bo'lgach qurilma navbatini uyg'otadi: kanalga faqat qurilma ID si boradi.
CREATE FUNCTION ns_wake_message_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ns_message_target', NEW.device_id::text);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER ns_message_target_changed AFTER INSERT ON command_targets
  FOR EACH ROW WHEN (NEW.status IN ('pending', 'sent')) EXECUTE FUNCTION ns_wake_message_target();--> statement-breakpoint
-- ACK navbat boshini bo'shatadi. Undan keyingi yakuniy tasdiq navbatni o'zgartirmaydi.
CREATE TRIGGER ns_message_queue_changed AFTER UPDATE OF status ON command_targets
  FOR EACH ROW WHEN (
    (OLD.status IN ('pending', 'sent')) <> (NEW.status IN ('pending', 'sent'))
    OR (OLD.status = 'sent' AND NEW.status = 'pending')
  ) EXECUTE FUNCTION ns_wake_message_target();--> statement-breakpoint
-- WSS sessiyasi boshqa shlyuzga yoki yangi kalitga o'tsa, eski ulanish uyg'onib egalikni yo'qotganini ko'radi.
CREATE TRIGGER ns_message_session_changed AFTER UPDATE ON ns_message_sessions
  FOR EACH ROW EXECUTE FUNCTION ns_wake_message_target();--> statement-breakpoint
-- Har shlyuz nazorat ulanishi uchun qayta ishlatilmaydigan raqam: pg_advisory_lock(int, int) kalitining ikkinchi yarmi.
CREATE SEQUENCE ns_message_gateway_seq AS integer NO CYCLE;--> statement-breakpoint
-- Outbox qatori commit bo'lgach Go outbox ishchisi intervalni kutmaydi (NestJS `Outbox.kick()` o'rnida, jarayonlararo).
CREATE FUNCTION ns_kick_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ns_outbox', '');
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER ns_outbox_inserted AFTER INSERT ON outbox
  FOR EACH STATEMENT EXECUTE FUNCTION ns_kick_outbox();
