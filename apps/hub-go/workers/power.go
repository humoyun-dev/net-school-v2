package workers

import (
	"context"
	"database/sql"
	"log"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/power"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
	"github.com/lib/pq"
)

// Qiymatlar power.worker.ts bilan bir xil.
const (
	PowerInterval   = time.Second
	sendConcurrency = 16
	// actionsPerTick bitta tick’da ko‘pi bilan shuncha amal (har biri bitta to‘lqin).
	actionsPerTick = 20
	// lessonMissedGrace dars tugashi amali kechiksa keyingi darsga tushadi: unga qisqa muhlat.
	lessonMissedGrace = 2 * time.Minute
)

// Power power.worker.ts: vaqti kelgan jadval va amallarni boshlash, to‘lqinlar bilan yuborish, natijani kuzatish, yakunlash.
// Yuborish ko‘pi bilan bir marta: target `sent` bo‘lib commit qilinadi, keyin MeshCentral’ga ketadi — jarayon o‘lsa yoki javob
// kelmasa qayta yuborilmaydi (reboot ikki marta bo‘lmaydi), natijani kuzatuv hal qiladi. `workers.Run` qulfi ostida bitta nusxada.
type Power struct {
	DB   *sql.DB
	Now  func() time.Time
	Mesh *remotesessions.Mesh
	// Connected MeshCentral ulanishi; nil yoki false bo‘lsa yangi buyruq yuborilmaydi.
	Connected func() bool
	Every     time.Duration // nol — PowerInterval
}

func (p *Power) now() time.Time {
	if p.Now != nil {
		return p.Now().UTC().Truncate(time.Millisecond)
	}
	return time.Now().UTC().Truncate(time.Millisecond)
}

// nowAfter hozirgi vaqt, lekin tekshiruv boshidan oldin emas.
func (p *Power) nowAfter(tick time.Time) time.Time {
	if at := p.now(); at.After(tick) {
		return at
	}
	return tick
}

// Run ishchini "power" qulfi ostida yuritadi; ctx tugaguncha qaytmaydi.
func (p *Power) Run(ctx context.Context) {
	run(ctx, p.DB, "power", cmpOr(p.Every, PowerInterval), nil, func(ctx context.Context) error { return p.Tick(ctx, p.now()) })
}

func (p *Power) sends() bool {
	return p.Connected != nil && p.Connected() && p.hasMesh()
}

func (p *Power) hasMesh() bool { return p.Mesh != nil && p.Mesh.Factory != nil }

// snapshots bitta tick davomida site’lar bo‘yicha listDevices keshi (nil xarita — sozlanmagan yoki javob bermadi).
type snapshots struct {
	p       *Power
	domains map[string]*string
	cache   map[string]map[string]meshcentral.DeviceSnapshot
}

func (s *snapshots) get(ctx context.Context, siteID string) map[string]meshcentral.DeviceSnapshot {
	if found, ok := s.cache[siteID]; ok {
		return found
	}
	var nodes map[string]meshcentral.DeviceSnapshot
	if domain, ok := s.domains[siteID]; ok {
		if port, _, err := s.p.Mesh.Port(siteID, domain); err == nil {
			if list, err := port.ListDevices(ctx, siteID); err == nil {
				nodes = make(map[string]meshcentral.DeviceSnapshot, len(list))
				for _, d := range list {
					nodes[d.Upstream.NodeID] = d
				}
			}
		}
	}
	s.cache[siteID] = nodes
	return nodes
}

// Tick bitta o‘tish: jadvallar, vaqti kelgan amallar, to‘lqinlar, kuzatuv, yakunlash.
func (p *Power) Tick(ctx context.Context, now time.Time) error {
	// Site qatorlari oldindan: snapshot claim tranzaksiyasi ichida olinadi, u yerda tashqi DB so‘rovi bo‘lmasin.
	snap := &snapshots{p: p, domains: map[string]*string{}, cache: map[string]map[string]meshcentral.DeviceSnapshot{}}
	rows, err := p.DB.QueryContext(ctx, `SELECT id, mesh_domain_id FROM sites`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		var domain *string
		if err := rows.Scan(&id, &domain); err != nil {
			rows.Close()
			return err
		}
		snap.domains[id] = domain
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if err := power.RunDueSchedules(ctx, p.DB, now); err != nil {
		return err
	}
	if err := p.startDue(ctx, now); err != nil {
		return err
	}
	if err := p.dispatch(ctx, now, snap); err != nil {
		return err
	}
	if err := p.reconcile(ctx, now, snap); err != nil {
		return err
	}
	return p.finish(ctx, now)
}

type actionRow struct {
	id, organizationID, kind string
	sites                    []string
}

// systemAudit tizim yozgan `power.*` audit (actor yo‘q).
func systemAudit(ctx context.Context, tx *sql.Tx, a actionRow, name string, details map[string]any) error {
	d := map[string]any{"type": a.kind}
	for k, v := range details {
		d[k] = v
	}
	e := audit.Entry{OrganizationID: &a.organizationID, Action: name, TargetType: "power_action", TargetID: a.id, Result: "succeeded", Details: d}
	if len(a.sites) == 1 {
		e.SiteID = &a.sites[0]
	}
	return audit.Write(ctx, tx, e, "power-"+uuid.New())
}

func (p *Power) inTx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := p.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (p *Power) ids(ctx context.Context, query string, args ...any) ([]string, error) {
	rows, err := p.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// startDue har amal o‘z tranzaksiyasida: bittasining xatosi boshqalarini to‘smaydi.
func (p *Power) startDue(ctx context.Context, now time.Time) error {
	due, err := p.ids(ctx, `SELECT id FROM power_actions WHERE status = 'scheduled' AND run_at <= $1 ORDER BY run_at LIMIT $2`, now, actionsPerTick)
	if err != nil {
		return err
	}
	for _, id := range due {
		if err := p.inTx(ctx, func(tx *sql.Tx) error {
			a := actionRow{id: id}
			var lesson *string
			var runAt time.Time
			err := tx.QueryRowContext(ctx, `SELECT organization_id, type, site_ids, lesson_id, run_at FROM power_actions
				WHERE id = $1 AND status = 'scheduled' FOR UPDATE SKIP LOCKED`, id).Scan(&a.organizationID, &a.kind, pq.Array(&a.sites), &lesson, &runAt)
			if err == sql.ErrNoRows {
				return nil
			}
			if err != nil {
				return err
			}
			grace := power.MissedGrace
			if lesson != nil {
				grace = lessonMissedGrace
			}
			if now.Sub(runAt) <= grace {
				return power.Materialize(ctx, tx, id, now, nil)
			}
			if _, err := tx.ExecContext(ctx, `UPDATE power_actions SET status = 'missed', completed_at = $2 WHERE id = $1`, id, now); err != nil {
				return err
			}
			return systemAudit(ctx, tx, a, "power.missed", map[string]any{"runAt": iso(runAt)})
		}); err != nil {
			log.Printf("power action %s could not start: %v", id, err)
		}
	}
	return nil
}

type waveTarget struct{ device, site, node, domain string }

type wave struct {
	action  string
	lesson  *string
	kind    string
	targets []waveTarget
}

func (p *Power) dispatch(ctx context.Context, now time.Time, snap *snapshots) error {
	// To‘lqin jadvali eskirgan amal (hub o‘chiq bo‘lgan yoki MeshCentral uzoq uzilgan): qolganlari kech yuborilmaydi —
	// darsda kutilmagan o‘chirish/qayta yuklash bo‘lmaydi. Ikkinchi so‘rov: snapshot’i uzoq olinmagan site targetlari.
	const failed = `UPDATE power_action_targets SET status = 'failed', reason = 'upstream_unavailable', finished_at = $1, updated_at = $1
		WHERE status = 'pending' AND `
	cut := now.Add(-power.SendGiveUp)
	if _, err := p.DB.ExecContext(ctx, failed+`action_id IN (SELECT id FROM power_actions WHERE status = 'running' AND next_wave_at < $2)`, now, cut); err != nil {
		return err
	}
	if _, err := p.DB.ExecContext(ctx, failed+`deferred_since < $2`, now, cut); err != nil {
		return err
	}
	if !p.sends() {
		return nil
	}
	skipped := []string{}
	for range actionsPerTick {
		w, err := p.claimWave(ctx, now, &skipped, snap)
		if err != nil || w == nil {
			return err
		}
		if err := p.send(ctx, *w, now); err != nil {
			return err
		}
	}
	return nil
}

// claimWave bitta amalning navbatdagi to‘lqini: holat tekshiruvi, `sent` belgilanadi va commit. Keyin yuboriladi.
// To‘lqin (site, device) tartibida — odatda bitta site, ya’ni bitta snapshot.
func (p *Power) claimWave(ctx context.Context, now time.Time, skipped *[]string, snap *snapshots) (*wave, error) {
	var out *wave
	err := p.inTx(ctx, func(tx *sql.Tx) error {
		w := &wave{}
		err := tx.QueryRowContext(ctx, `SELECT id, type, lesson_id FROM power_actions WHERE status = 'running' AND next_wave_at <= $1
			AND NOT (id = ANY($2::uuid[])) ORDER BY next_wave_at LIMIT 1 FOR UPDATE SKIP LOCKED`, now, pq.Array(*skipped)).Scan(&w.action, &w.kind, &w.lesson)
		if err == sql.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		*skipped = append(*skipped, w.action)
		rows, err := tx.QueryContext(ctx, `SELECT t.device_id, t.site_id, b.mesh_node_id, b.mesh_domain_id FROM power_action_targets t
			LEFT JOIN mesh_bindings b ON b.device_id = t.device_id
			WHERE t.action_id = $1 AND t.status = 'pending' AND (t.retry_at IS NULL OR t.retry_at <= $2)
			ORDER BY t.retry_at ASC NULLS FIRST, t.site_id, t.device_id LIMIT $3 FOR UPDATE OF t SKIP LOCKED`, w.action, now, power.WaveSize)
		if err != nil {
			return err
		}
		type row struct {
			device, site string
			node, domain *string
		}
		var all []row
		var sites []string
		seen := map[string]bool{}
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.device, &r.site, &r.node, &r.domain); err != nil {
				rows.Close()
				return err
			}
			all = append(all, r)
			if !seen[r.site] {
				seen[r.site] = true
				sites = append(sites, r.site)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE power_actions SET next_wave_at = $2 WHERE id = $1`, w.action, now.Add(power.WaveInterval)); err != nil {
			return err
		}
		set := func(devices []string, assignments string, args ...any) error {
			if len(devices) == 0 {
				return nil
			}
			_, err := tx.ExecContext(ctx, `UPDATE power_action_targets SET updated_at = $3, `+assignments+` WHERE action_id = $1 AND device_id = ANY($2::uuid[])`,
				append([]any{w.action, pq.Array(devices), now}, args...)...)
			return err
		}
		for _, site := range sites {
			nodes := snap.get(ctx, site)
			var here, unbound, offline, awake, sent []string
			for _, r := range all {
				if r.site != site {
					continue
				}
				here = append(here, r.device)
				if nodes == nil {
					continue
				}
				switch {
				case r.node == nil || r.domain == nil: // amal boshlangandan keyin bog‘lanish olib tashlangan
					unbound = append(unbound, r.device)
				case w.kind == "wake" && nodes[*r.node].AgentOnline:
					awake = append(awake, r.device)
				case w.kind != "wake" && !nodes[*r.node].AgentOnline:
					offline = append(offline, r.device)
				default:
					sent = append(sent, r.device)
					w.targets = append(w.targets, waveTarget{device: r.device, site: site, node: *r.node, domain: *r.domain})
				}
			}
			if nodes == nil {
				// Shu site kuzatilmadi: faqat uning targetlari kechiktiriladi, boshqa site’lar davom etadi.
				if err := set(here, `retry_at = $4, deferred_since = coalesce(deferred_since, $3)`, now.Add(power.WaveInterval)); err != nil {
					return err
				}
				continue
			}
			for _, step := range []struct {
				devices     []string
				assignments string
			}{
				{unbound, `status = 'failed', reason = 'unbound', finished_at = $3`},
				{offline, `status = 'failed', reason = 'device_offline', finished_at = $3`},
				{awake, `status = 'succeeded', finished_at = $3`},
			} {
				if err := set(step.devices, step.assignments); err != nil {
					return err
				}
			}
			// Tekshiruv boshi emas, ro‘yxatdan keyingi vaqt: ro‘yxat sekin kelsa oradagi ulanish buyruqdan keyingi bo‘lib ko‘rinardi.
			if err := set(sent, `status = 'sent', sent_at = $4, retry_at = NULL, deferred_since = NULL`, p.nowAfter(now)); err != nil {
				return err
			}
		}
		out = w
		return nil
	})
	return out, err
}

// port requirePort: binding domeni bo‘yicha.
func (p *Power) port(siteID, domain string) (meshcentral.Port, meshcentral.SiteScope, error) {
	return p.Mesh.Port(siteID, &domain)
}

func (p *Power) send(ctx context.Context, w wave, now time.Time) error {
	lanes := make(chan struct{}, sendConcurrency)
	var wg sync.WaitGroup
	for _, t := range w.targets {
		lanes <- struct{}{}
		wg.Go(func() {
			defer func() { <-lanes }()
			if err := p.sendOne(ctx, w, t, now); err != nil {
				// Yuborilgan bo‘lishi mumkin: target `sent` qoladi, natijani kuzatuv hal qiladi.
				log.Printf("power request failed: %v", err)
			}
		})
	}
	wg.Wait()
	return nil
}

func (p *Power) sendOne(ctx context.Context, w wave, t waveTarget, now time.Time) error {
	port, scope, err := p.port(t.site, t.domain)
	if err != nil {
		return err
	}
	var result meshcentral.PowerResult
	attempted, err := p.sendIfLessonFree(ctx, w.lesson, w.action, t.device, now, func(*sql.Tx) error {
		var err error
		result, err = port.RequestPowerAction(ctx, meshcentral.PowerRequest{SiteID: t.site, Type: w.kind,
			Upstream: meshcentral.UpstreamRef{InstanceID: scope.InstanceID, DomainID: scope.DomainID, NodeID: t.node}})
		return err
	})
	if err != nil || !attempted || result.Accepted {
		return err
	}
	_, err = p.DB.ExecContext(ctx, `UPDATE power_action_targets SET status = 'failed', reason = $3, finished_at = $4, updated_at = $4
		WHERE action_id = $1 AND device_id = $2 AND status = 'sent'`, w.action, t.device, result.Reason, p.nowAfter(now))
	return err
}

// sendIfLessonFree claim avval commit qilingan. Dars amali adapterga ketayotganda `cancelRestarts` shu target qulfida
// kutadi; xonada yoki qurilmada faol dars, yoki qurilmada imtihon yozuvi bo‘lsa target bekor qilinadi. attempted=false — yuborilmadi.
func (p *Power) sendIfLessonFree(ctx context.Context, lesson *string, actionID, deviceID string, now time.Time,
	send func(*sql.Tx) error) (attempted bool, err error) {
	if lesson == nil {
		return true, send(nil)
	}
	err = p.inTx(ctx, func(tx *sql.Tx) error {
		var status string
		err := tx.QueryRowContext(ctx, `SELECT status FROM power_action_targets WHERE action_id = $1 AND device_id = $2 FOR UPDATE`, actionID, deviceID).Scan(&status)
		if err == sql.ErrNoRows || err == nil && status != "sent" {
			return nil
		}
		if err != nil {
			return err
		}
		var busy bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM lessons WHERE status = 'active' AND (
			room_id IN (SELECT room_id FROM lessons WHERE id = $1)
			OR id IN (SELECT lesson_id FROM lesson_devices WHERE device_id = $2 AND released_at IS NULL)))
			OR EXISTS (SELECT 1 FROM device_recordings WHERE device_id = $2 AND disabled_at IS NULL)`, *lesson, deviceID).Scan(&busy); err != nil {
			return err
		}
		if busy {
			_, err := tx.ExecContext(ctx, `UPDATE power_action_targets SET status = 'cancelled', finished_at = $3, updated_at = $3
				WHERE action_id = $1 AND device_id = $2`, actionID, deviceID, p.nowAfter(now))
			return err
		}
		attempted = true
		return send(tx)
	})
	return attempted, err
}

type sentTarget struct {
	action, device, site, kind string
	sentAt                     *time.Time
	offlineSeenAt, forcedAt    *time.Time
	lesson, node               *string
}

func (p *Power) reconcile(ctx context.Context, now time.Time, snap *snapshots) error {
	if !p.hasMesh() {
		return nil
	}
	rows, err := p.DB.QueryContext(ctx, `SELECT t.action_id, t.device_id, t.site_id, t.sent_at, t.offline_seen_at, t.forced_at, a.type, a.lesson_id, b.mesh_node_id
		FROM power_action_targets t JOIN power_actions a ON a.id = t.action_id LEFT JOIN mesh_bindings b ON b.device_id = t.device_id
		WHERE t.status = 'sent'`)
	if err != nil {
		return err
	}
	var all []sentTarget
	for rows.Next() {
		var r sentTarget
		if err := rows.Scan(&r.action, &r.device, &r.site, &r.sentAt, &r.offlineSeenAt, &r.forcedAt, &r.kind, &r.lesson, &r.node); err != nil {
			rows.Close()
			return err
		}
		all = append(all, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, r := range all {
		// Kuzatib bo‘lmasa (snapshot yo‘q) ham muddat hisoblanadi: observation nil.
		var node *meshcentral.DeviceSnapshot
		if nodes := snap.get(ctx, r.site); nodes != nil && r.node != nil {
			if found, ok := nodes[*r.node]; ok {
				node = &found
			}
		}
		var observation *power.Observation
		if node != nil {
			observation = &power.Observation{AgentOnline: node.AgentOnline, AgentConnectedAt: node.AgentConnectedAt, PowerState: node.PowerState}
		}
		sentAt := now
		if r.sentAt != nil {
			sentAt = *r.sentAt
		}
		status, offline := power.Judge(r.kind, sentAt, r.offlineSeenAt, observation, now)
		if status == "sent" && node != nil && power.ShouldForce(r.kind, sentAt, offline, r.forcedAt, observation, now) {
			if err := p.force(ctx, r, *node, now); err != nil {
				return err
			}
		}
		if status == "sent" && sameTime(offline, r.offlineSeenAt) {
			continue
		}
		var finished *time.Time
		if status != "sent" {
			finished = &now
		}
		if _, err := p.DB.ExecContext(ctx, `UPDATE power_action_targets SET status = $3, offline_seen_at = $4, finished_at = $5, updated_at = $6
			WHERE action_id = $1 AND device_id = $2 AND status = 'sent'`, r.action, r.device, status, offline, finished, now); err != nil {
			return err
		}
	}
	return nil
}

func sameTime(a, b *time.Time) bool {
	return a == b || a != nil && b != nil && a.UnixMilli() == b.UnixMilli()
}

// force yumshoq amal to‘sildi: bir marta majburiy buyruq. forced_at avval commit qilinadi (ko‘pi bilan bir marta, javob
// kelmasa ham qayta yuborilmaydi), keyin MeshCentral’ga ketadi. OS noma’lum bo‘lsa majburiy bosqich yo‘q.
func (p *Power) force(ctx context.Context, r sentTarget, node meshcentral.DeviceSnapshot, now time.Time) error {
	platform := power.Platform(node.OSDescription)
	if platform == "" || r.kind != "shutdown" && r.kind != "reboot" {
		return nil
	}
	auditForce := func(tx *sql.Tx) error {
		a := actionRow{id: r.action}
		if err := tx.QueryRowContext(ctx, `SELECT organization_id, type, site_ids FROM power_actions WHERE id = $1`, r.action).
			Scan(&a.organizationID, &a.kind, pq.Array(&a.sites)); err != nil {
			return err
		}
		return systemAudit(ctx, tx, a, "power.forced", map[string]any{"deviceId": r.device, "platform": platform})
	}
	claimed := false
	if err := p.inTx(ctx, func(tx *sql.Tx) error {
		query := `UPDATE power_action_targets SET forced_at = $3, updated_at = $3 WHERE action_id = $1 AND device_id = $2 AND status = 'sent' AND forced_at IS NULL`
		if r.kind == "reboot" {
			query += ` AND offline_seen_at IS NULL`
		}
		res, err := tx.ExecContext(ctx, query, r.action, r.device, now)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n == 0 {
			return err
		}
		claimed = true
		if r.lesson == nil {
			return auditForce(tx)
		}
		return nil
	}); err != nil || !claimed {
		return err
	}
	attempted, err := p.sendIfLessonFree(ctx, r.lesson, r.action, r.device, now, func(tx *sql.Tx) error {
		if r.lesson != nil {
			if err := auditForce(tx); err != nil {
				return err
			}
		}
		port, scope, err := p.port(r.site, node.Upstream.DomainID)
		if err == nil {
			err = port.ForcePowerAction(ctx, meshcentral.ForcedPowerRequest{SiteID: r.site, Type: r.kind, Platform: platform,
				Upstream: meshcentral.UpstreamRef{InstanceID: scope.InstanceID, DomainID: scope.DomainID, NodeID: *r.node}})
		}
		if err != nil {
			log.Printf("forced power request failed: %v", err)
		}
		return nil
	})
	if err != nil || attempted {
		return err
	}
	_, err = p.DB.ExecContext(ctx, `UPDATE power_action_targets SET forced_at = NULL WHERE action_id = $1 AND device_id = $2`, r.action, r.device)
	return err
}

// finish ochiq targeti qolmagan ishlayotgan amallar `completed` (summary audit’i bilan).
func (p *Power) finish(ctx context.Context, now time.Time) error {
	return p.inTx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `SELECT id, organization_id, type, site_ids FROM power_actions a WHERE status = 'running'
			AND NOT EXISTS (SELECT 1 FROM power_action_targets t WHERE t.action_id = a.id AND t.status IN ('pending', 'sent'))
			LIMIT $1 FOR UPDATE SKIP LOCKED`, actionsPerTick)
		if err != nil {
			return err
		}
		var done []actionRow
		for rows.Next() {
			var a actionRow
			if err := rows.Scan(&a.id, &a.organizationID, &a.kind, pq.Array(&a.sites)); err != nil {
				rows.Close()
				return err
			}
			done = append(done, a)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, a := range done {
			if _, err := tx.ExecContext(ctx, `UPDATE power_actions SET status = 'completed', completed_at = $2 WHERE id = $1`, a.id, now); err != nil {
				return err
			}
			summary := map[string]any{}
			for _, s := range power.TargetStatuses {
				summary[s] = 0
			}
			counts, err := tx.QueryContext(ctx, `SELECT status, count(*) FROM power_action_targets WHERE action_id = $1 GROUP BY status`, a.id)
			if err != nil {
				return err
			}
			for counts.Next() {
				var status string
				var n int
				if err := counts.Scan(&status, &n); err != nil {
					counts.Close()
					return err
				}
				summary[status] = n
			}
			counts.Close()
			if err := counts.Err(); err != nil {
				return err
			}
			if err := systemAudit(ctx, tx, a, "power.completed", summary); err != nil {
				return err
			}
		}
		return nil
	})
}
