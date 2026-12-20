package receipts

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"

	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
)

// Ikki integerli PG advisory lock maydonida B01 shlyuzlari uchun ajratilgan kalit.
const gatewayNamespace = 0x4e534d47

var ErrSessionBusy = errors.New("qurilma allaqachon ulangan")
var ErrSessionLost = errors.New("xabar sessiyasi endi egasi emas")

type MessageGateway struct {
	ID      int
	control *sql.Conn
}

// OpenMessageGateway bir PG sessiyasini band qiladi. Uning uzilishi bilan PG qulfni o‘zi bo‘shatadi.
func OpenMessageGateway(ctx context.Context, db *sql.DB) (*MessageGateway, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	g := &MessageGateway{control: conn}
	err = conn.QueryRowContext(ctx, "SELECT nextval('ns_message_gateway_seq')").Scan(&g.ID)
	if err == nil {
		_, err = conn.ExecContext(ctx, `SELECT pg_advisory_lock($1::int, $2::int),
			set_config('application_name', 'netschool-b01-control:' || $2::int::text, false)`, gatewayNamespace, g.ID)
	}
	if err != nil {
		g.Close()
		return nil, err
	}
	return g, nil
}

func (g *MessageGateway) Ping(ctx context.Context) error { return g.control.PingContext(ctx) }

func (g *MessageGateway) Close() {
	// Sessiya qulfini ushlab turgan jismoniy ulanish pool'ga qaytmasin.
	_ = g.control.Raw(func(any) error { return driver.ErrBadConn })
	_ = g.control.Close()
}

type MessageSession struct {
	GatewayID int
	ID        string
	Device    deviceauth.Device
}

// ClaimMessageSession faqat hali joriy enrollment bilan bo‘sh yoki eskirgan sessiyani oladi.
// Bir nechta da’vogar bir vaqtda o‘lgan shlyuzni tekshira olishi uchun tekshiruv qulfi shared.
func ClaimMessageSession(ctx context.Context, db *sql.DB, gatewayID int, d deviceauth.Device) (MessageSession, error) {
	var enrolled, live bool
	var token sql.NullString
	err := db.QueryRowContext(ctx, `
		WITH device AS MATERIALIZED (
			SELECT id, organization_id, site_id, key_fingerprint FROM devices
			WHERE id=$1 AND organization_id=$2 AND site_id=$3 AND key_fingerprint=$4 AND retired_at IS NULL
			FOR SHARE
		), gateway AS MATERIALIZED (
			SELECT NOT pg_try_advisory_xact_lock_shared($6::int, $5::int) AS live
		), claim AS (
			INSERT INTO ns_message_sessions AS old (device_id, organization_id, site_id, key_fingerprint, gateway_id)
			SELECT d.id, d.organization_id, d.site_id, d.key_fingerprint, $5 FROM device d, gateway WHERE live
			ON CONFLICT (device_id) DO UPDATE SET organization_id=excluded.organization_id, site_id=excluded.site_id,
				key_fingerprint=excluded.key_fingerprint, gateway_id=excluded.gateway_id, session_id=excluded.session_id
			WHERE old.key_fingerprint <> excluded.key_fingerprint
			   OR pg_try_advisory_xact_lock_shared($6::int, old.gateway_id)
			RETURNING session_id
		)
		SELECT EXISTS (SELECT FROM device), live, (SELECT session_id FROM claim) FROM gateway`,
		d.ID, d.OrganizationID, d.SiteID, d.KeyFingerprint, gatewayID, gatewayNamespace).Scan(&enrolled, &live, &token)
	if err != nil {
		return MessageSession{}, err
	}
	if !enrolled {
		return MessageSession{}, deviceauth.ErrUnauthenticated
	}
	if !live {
		return MessageSession{}, ErrSessionLost
	}
	if !token.Valid {
		return MessageSession{}, ErrSessionBusy
	}
	return MessageSession{gatewayID, token.String, d}, nil
}

func (s MessageSession) Release(ctx context.Context, db *sql.DB) error {
	_, err := db.ExecContext(ctx, `DELETE FROM ns_message_sessions
		WHERE device_id=$1 AND gateway_id=$2 AND session_id=$3`, s.Device.ID, s.GatewayID, s.ID)
	return err
}

func (s MessageSession) lock(ctx context.Context, tx *sql.Tx) error {
	d := s.Device
	var live bool
	err := tx.QueryRowContext(ctx, `
		WITH owner AS MATERIALIZED (
			SELECT s.gateway_id FROM devices d JOIN ns_message_sessions s ON s.device_id=d.id
			WHERE d.id=$1 AND d.organization_id=$2 AND d.site_id=$3 AND d.key_fingerprint=$4 AND d.retired_at IS NULL
			  AND s.organization_id=d.organization_id AND s.site_id=d.site_id AND s.key_fingerprint=d.key_fingerprint
			  AND s.gateway_id=$5 AND s.session_id=$6 FOR SHARE OF d,s
		)
		SELECT NOT pg_try_advisory_xact_lock_shared($7::int, gateway_id) FROM owner`,
		d.ID, d.OrganizationID, d.SiteID, d.KeyFingerprint, s.GatewayID, s.ID, gatewayNamespace).Scan(&live)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !live) {
		return ErrSessionLost
	}
	return err
}

// WhileOwner faqat WSS handshake uchun. Xabar uchun WriteCurrent dars va nishonni ham qulflaydi.
func (s MessageSession) WhileOwner(ctx context.Context, db *sql.DB, write func() error) error {
	_, err := guardedWrite(ctx, db, func(tx *sql.Tx) (bool, error) { return true, s.lock(ctx, tx) }, write)
	return err
}

func guardedWrite(ctx context.Context, db *sql.DB, authorize func(*sql.Tx) (bool, error), write func() error) (bool, error) {
	// Kontekst SQL kutishini bekor qiladi. Yozuv boshlanganidan keyin socketning o‘z muddati bor:
	// DB qator qulflari write qaytishidan oldin avtomatik rollback bilan bo‘shamasligi kerak.
	txCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	abort := context.AfterFunc(ctx, cancel)
	defer abort()
	tx, err := db.BeginTx(txCtx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	ok, err := authorize(tx)
	if err != nil || !ok {
		return false, err
	}
	if !abort() || ctx.Err() != nil {
		return false, ctx.Err()
	}
	err = write()
	return err == nil, err
}
