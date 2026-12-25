package devices

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/remotesessions"
)

// MeshBinding mesh-binding.service.ts: Companion qurilma ↔ MeshAgent node faqat admin tasdig‘i (yoki Setup PC’ning
// avto-bog‘lashi) bilan, node adapter orqali tekshiriladi (spec §6).
type MeshBinding struct {
	DB    *sql.DB
	Now   func() time.Time
	Mesh  *remotesessions.Mesh
	admin *Admin
}

func (m *MeshBinding) now() time.Time { return m.admin.now() }

type siteRow struct {
	id, org, name string
	domain        *string
}

func conflict(message, reason string) error {
	return &httpx.APIError{Code: "conflict", Message: message, Reason: reason}
}

func (m *MeshBinding) site(ctx context.Context, a *access.Actor, corr, siteID, action string) (*siteRow, error) {
	if a == nil {
		return nil, access.ErrUnauthenticated
	}
	var s siteRow
	err := sql.ErrNoRows
	if httpx.IsUUID(siteID) {
		err = m.DB.QueryRowContext(ctx, `SELECT id, organization_id, name, mesh_domain_id FROM sites WHERE id = $1 AND organization_id = $2`,
			siteID, a.OrganizationID).Scan(&s.id, &s.org, &s.name, &s.domain)
	}
	if err == sql.ErrNoRows {
		return nil, access.Deny(ctx, m.DB, a, corr, action, audit.Target{TargetType: "site", TargetID: siteID}, nil)
	}
	if err != nil {
		return nil, err
	}
	return &s, access.Require(ctx, m.DB, a, corr, action, access.Target{OrganizationID: s.org, SiteID: &s.id},
		audit.Target{TargetType: "site", TargetID: s.id})
}

// SiteMesh PUT /sites/:siteId/mesh-domain javobi.
type SiteMesh struct {
	ID           string `json:"id"`
	MeshDomainID string `json:"meshDomainId"`
}

func (m *MeshBinding) ConfigureDomain(ctx context.Context, a *access.Actor, corr, siteID, domain string) (*SiteMesh, error) {
	s, err := m.site(ctx, a, corr, siteID, "site.configure_mesh")
	if err != nil {
		return nil, err
	}
	err = m.admin.tx(ctx, func(tx *sql.Tx) error {
		var previous *string
		if err := tx.QueryRowContext(ctx, `SELECT mesh_domain_id FROM sites WHERE id = $1 FOR UPDATE`, s.id).Scan(&previous); err != nil {
			return err
		}
		if previous == nil || *previous != domain {
			var bound string
			err := tx.QueryRowContext(ctx, `SELECT device_id FROM mesh_bindings WHERE site_id = $1 LIMIT 1`, s.id).Scan(&bound)
			if err == nil {
				return conflict("Site has bound devices", "site_has_bound_devices")
			}
			if err != sql.ErrNoRows {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sites SET mesh_domain_id = $2 WHERE id = $1`, s.id, domain); err != nil {
			return err
		}
		return audit.Write(ctx, tx, audit.Entry{OrganizationID: &s.org, SiteID: &s.id, ActorUserID: &a.UserID, Action: "site.configure_mesh",
			TargetType: "site", TargetID: s.id, Result: "succeeded", Details: map[string]any{"meshDomainId": domain, "previous": previous}}, corr)
	})
	switch {
	case pgerr.IsUnique(err):
		return nil, conflict("Mesh domain is used by another site", "mesh_domain_taken")
	case pgerr.IsForeignKey(err):
		// Parallel bog‘lash commit bo‘lgan: FK (site_id, mesh_domain_id) domain almashtirishni to‘xtatdi.
		return nil, conflict("Site has bound devices", "site_has_bound_devices")
	case err != nil:
		return nil, err
	}
	return &SiteMesh{ID: s.id, MeshDomainID: domain}, nil
}

// MeshNode contracts meshNodeSchema.
type MeshNode struct {
	MeshNodeID    string  `json:"meshNodeId"`
	Name          string  `json:"name"`
	Hostname      *string `json:"hostname"`
	OSDescription *string `json:"osDescription"`
	AgentOnline   bool    `json:"agentOnline"`
	BoundDeviceID *string `json:"boundDeviceId"`
}

func (m *MeshBinding) Nodes(ctx context.Context, a *access.Actor, corr, siteID string) ([]MeshNode, error) {
	s, err := m.site(ctx, a, corr, siteID, "device.manage")
	if err != nil {
		return nil, err
	}
	snapshots, bound, err := m.snapshots(ctx, s)
	if err != nil {
		return nil, err
	}
	out := make([]MeshNode, len(snapshots))
	for i, n := range snapshots {
		out[i] = MeshNode{MeshNodeID: n.Upstream.NodeID, Name: n.Name, Hostname: n.Hostname, OSDescription: n.OSDescription,
			AgentOnline: n.AgentOnline, BoundDeviceID: bound[i]}
	}
	return out, nil
}

func (m *MeshBinding) snapshots(ctx context.Context, s *siteRow) ([]meshcentral.DeviceSnapshot, []*string, error) {
	port, scope, err := m.Mesh.Port(s.id, s.domain)
	if err != nil {
		return nil, nil, err
	}
	snapshots, err := port.ListDevices(ctx, s.id)
	if err != nil {
		return nil, nil, remotesessions.Upstream(err)
	}
	groups, err := m.groups(ctx, s)
	if err != nil {
		return nil, nil, err
	}
	if groups != nil {
		snapshots = slices.DeleteFunc(snapshots, func(n meshcentral.DeviceSnapshot) bool { return !groups[n.MeshGroupID] })
	}
	rows, err := m.DB.QueryContext(ctx, `SELECT device_id, mesh_node_id FROM mesh_bindings WHERE mesh_instance_id = $1 AND mesh_domain_id = $2`,
		scope.InstanceID, scope.DomainID)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	byNode := map[string]string{}
	for rows.Next() {
		var device, node string
		if err := rows.Scan(&device, &node); err != nil {
			return nil, nil, err
		}
		byNode[node] = device
	}
	bound := make([]*string, len(snapshots))
	for i, n := range snapshots {
		if d, ok := byNode[n.Upstream.NodeID]; ok {
			bound[i] = &d
		}
	}
	return snapshots, bound, rows.Err()
}

// groups bino ko‘ra oladigan MeshCentral guruhlari. nil — cheklov yo‘q: domain’da shu binodan boshqasi yo‘q. Default domain’ni
// bir nechta bino bo‘lishsa har biri faqat o‘rnatuvchisi berilgan guruhlardagi node’larni ko‘radi va bog‘laydi (ADR 0005).
func (m *MeshBinding) groups(ctx context.Context, s *siteRow) (map[string]bool, error) {
	var shared bool
	err := m.DB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sites WHERE mesh_domain_id = $1 AND id <> $2)`, s.domain, s.id).Scan(&shared)
	if err != nil || !shared {
		return nil, err
	}
	rows, err := m.DB.QueryContext(ctx, `SELECT DISTINCT details->>'meshid' FROM audit_events
		WHERE organization_id = $1 AND site_id = $2 AND action = 'mesh.agent_installer' AND jsonb_typeof(details->'meshid') = 'string'`, s.org, s.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	groups := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		groups[id] = true
	}
	if err := rows.Err(); err != nil || len(groups) > 0 {
		return groups, err
	}
	id, err := m.siteGroupID(ctx, s)
	if err != nil {
		return nil, err
	}
	if id != "" {
		groups[id] = true
	}
	return groups, nil
}

// Bind PUT /devices/:deviceId/mesh-binding.
func (m *MeshBinding) Bind(ctx context.Context, a *access.Actor, corr, deviceID, nodeID string) (*Device, error) {
	d, err := m.admin.manageable(ctx, a, corr, deviceID)
	if err != nil {
		return nil, err
	}
	s, err := m.siteOf(ctx, d.siteID)
	if err != nil {
		return nil, err
	}
	agent, err := m.link(ctx, d, s, nodeID, &a.UserID, corr, nil, "")
	if err != nil {
		return nil, err
	}
	return presentOne(ctx, m.DB, d.id, agent, m.now())
}

func (m *MeshBinding) siteOf(ctx context.Context, id string) (*siteRow, error) {
	var s siteRow
	err := m.DB.QueryRowContext(ctx, `SELECT id, organization_id, name, mesh_domain_id FROM sites WHERE id = $1`, id).
		Scan(&s.id, &s.org, &s.name, &s.domain)
	return &s, err
}

// presentOne bitta qurilmaning Nest `present()` ko‘rinishi.
func presentOne(ctx context.Context, q queryer, deviceID, agent string, now time.Time) (*Device, error) {
	var x rawDevice
	if err := q.QueryRowContext(ctx, `SELECT d.id, d.site_id, d.room_id, d.hostname, d.enrolled_at, d.last_heartbeat_at, d.helper_status::text,
			d.helper_status_at, c.report::text FROM devices d LEFT JOIN device_capabilities c ON c.device_id = d.id WHERE d.id = $1`, deviceID).
		Scan(&x.d.ID, &x.d.SiteID, &x.d.RoomID, &x.d.Hostname, &x.enrolled, &x.heartbeat, &x.helper, &x.helperAt, &x.report); err != nil {
		return nil, err
	}
	locked, err := lockedDevices(ctx, q, []string{deviceID})
	if err != nil {
		return nil, err
	}
	d, err := x.present(agent, locked[deviceID], now)
	return &d, err
}

// link qo‘lda va avtomatik yo‘l uchun umumiy: node’ni adapter orqali tekshirib, `mesh_bindings` qatorini yozadi. Qurilma shu
// node’ga allaqachon bog‘langan bo‘lsa qator qayta yozilmaydi. `replaces` — o‘rniga bog‘lanadigan eski node (bo‘sh: almashtirilmaydi).
// Natija: node’dagi agent holati.
func (m *MeshBinding) link(ctx context.Context, d *deviceRow, s *siteRow, nodeID string, boundBy *string, corr string, extra map[string]any, replaces string) (string, error) {
	port, scope, err := m.Mesh.Port(s.id, s.domain)
	if err != nil {
		return "", err
	}
	var existing string
	err = m.DB.QueryRowContext(ctx, `SELECT mesh_node_id FROM mesh_bindings WHERE device_id = $1`, d.id).Scan(&existing)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	has := err == nil
	has = has && existing != replaces
	if has && existing != nodeID {
		return "", conflict("Device is bound to another node", "device_bound_elsewhere")
	}
	result, err := port.ReconcileEnrollment(ctx, meshcentral.DeviceBinding{SiteID: s.id, DeviceID: d.id,
		Upstream: meshcentral.UpstreamRef{InstanceID: scope.InstanceID, DomainID: scope.DomainID, NodeID: nodeID}})
	if err != nil {
		return "", remotesessions.Upstream(err)
	}
	if result.Status == "node_not_found" {
		return "", conflict("Mesh node not found in this site", "mesh_node_not_found")
	}
	agent := "offline"
	if result.Snapshot.AgentOnline {
		agent = "online"
	}
	if has {
		return agent, nil
	}
	groups, err := m.groups(ctx, s)
	if err != nil {
		return "", err
	}
	if groups != nil && !groups[result.Snapshot.MeshGroupID] {
		return "", conflict("Mesh node not found in this site", "mesh_node_not_found")
	}
	details := map[string]any{"meshNodeId": nodeID}
	for k, v := range extra {
		details[k] = v
	}
	err = m.admin.tx(ctx, func(tx *sql.Tx) error {
		// MeshCentral so‘rovi davomida qurilma retire qilingan bo‘lishi mumkin: qayta tekshirib, retire’ni commit’gacha ushlab
		// turamiz. Site domain’i esa FK (site_id, mesh_domain_id) bilan himoyalangan.
		var live string
		err := tx.QueryRowContext(ctx, `SELECT id FROM devices WHERE id = $1 AND retired_at IS NULL FOR SHARE`, d.id).Scan(&live)
		if err == sql.ErrNoRows {
			return &httpx.APIError{Code: "conflict", Message: "Device was retired"}
		}
		if err != nil {
			return err
		}
		if replaces != "" {
			// Unbind kabi: eski node’ga ochilgan sessiyalar ham yopiladi.
			gone, err := tx.ExecContext(ctx, `DELETE FROM mesh_bindings WHERE device_id = $1 AND mesh_node_id = $2`, d.id, replaces)
			if err != nil {
				return err
			}
			if n, err := gone.RowsAffected(); err != nil {
				return err
			} else if n > 0 {
				if err := remotesessions.CloseByDevice(ctx, tx, d.id, "device_left", m.now(), boundBy, corr); err != nil {
					return err
				}
				if err := audit.Write(ctx, tx, audit.Entry{OrganizationID: &d.organizationID, SiteID: &d.siteID, ActorUserID: boundBy, Action: "device.unbind",
					TargetType: "device", TargetID: d.id, Result: "succeeded", Details: map[string]any{"meshNodeId": replaces, "via": "auto"}}, corr); err != nil {
					return err
				}
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO mesh_bindings (device_id, organization_id, site_id, mesh_instance_id, mesh_domain_id,
				mesh_node_id, bound_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			d.id, d.organizationID, d.siteID, scope.InstanceID, scope.DomainID, nodeID, boundBy); err != nil {
			return err
		}
		return audit.Write(ctx, tx, audit.Entry{OrganizationID: &d.organizationID, SiteID: &d.siteID, ActorUserID: boundBy, Action: "device.bind",
			TargetType: "device", TargetID: d.id, Result: "succeeded", Details: details}, corr)
	})
	switch {
	case pgerr.IsUnique(err):
		return "", conflict("Mesh node or device is already bound", "device_bound_elsewhere")
	case pgerr.IsForeignKey(err):
		return "", &httpx.APIError{Code: "conflict", Message: "Site mesh domain changed"}
	}
	return agent, err
}

func firstLabel(name *string) string {
	if name == nil {
		return ""
	}
	return strings.ToLower(httpx.JSTrim(strings.Split(*name, ".")[0]))
}

var noNode = conflict("No matching mesh node for this device", "mesh_node_not_found")

// AutoBind POST /device/mesh-binding/auto: Setup PC faqat o‘zini, o‘z binosidagi onlayn va bog‘lanmagan, hostname’i mos node’ga
// bog‘laydi.
func (m *MeshBinding) AutoBind(ctx context.Context, device deviceauth.Device, corr string) (string, error) {
	var d deviceRow
	var hostname *string
	err := m.DB.QueryRowContext(ctx, `SELECT id, organization_id, site_id, room_id, hostname FROM devices WHERE id = $1 AND retired_at IS NULL`,
		device.ID).Scan(&d.id, &d.organizationID, &d.siteID, &d.roomID, &hostname)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	missing := err == sql.ErrNoRows
	s, err := m.siteOf(ctx, device.SiteID)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if missing || err == sql.ErrNoRows {
		return "", httpx.Unauthenticated
	}
	port, _, err := m.Mesh.Port(s.id, s.domain)
	if err != nil {
		return "", err
	}
	var existing string
	err = m.DB.QueryRowContext(ctx, `SELECT mesh_node_id FROM mesh_bindings WHERE device_id = $1`, d.id).Scan(&existing)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if err == nil {
		// O‘chirilib qayta o‘rnatilgan MeshAgent yangi node bo‘ladi: bog‘langani onlayn bo‘lmasa pastda o‘rniga mosi qidiriladi.
		// MeshCentral javob bermasa bog‘lanishga tegilmaydi.
		nodes, err := port.ListDevices(ctx, s.id)
		if err != nil || slices.ContainsFunc(nodes, func(n meshcentral.DeviceSnapshot) bool { return n.Upstream.NodeID == existing && n.AgentOnline }) {
			return existing, nil
		}
	}
	// MeshCentral `host` agent IP’si bo‘lishi mumkin: OS kompyuter nomi (`rname`, yo‘q bo‘lsa `name`) bilan solishtiriladi, ikki
	// tomonda ham faqat birinchi DNS yorlig‘i (`PC-01.lan` == `pc-01`).
	label := firstLabel(hostname)
	if label == "" {
		return "", noNode
	}
	// Faqat shu binoning NetSchool guruhi: domenning boshqa guruhidagi mos nom nomzod emas (ADR 0031).
	group, err := m.siteGroupID(ctx, s)
	if err != nil {
		return "", err
	}
	if group == "" {
		return "", noNode
	}
	snapshots, bound, err := m.snapshots(ctx, s)
	if err != nil {
		return "", err
	}
	// Inventar kelguncha boshqa so‘rov shu qurilmani bog‘lab bo‘lishi mumkin.
	var candidates []string
	for i, n := range snapshots {
		if bound[i] != nil && *bound[i] == d.id && n.Upstream.NodeID != existing {
			return n.Upstream.NodeID, nil
		}
	}
	for i, n := range snapshots {
		name := n.ComputerName
		if name == nil {
			name = &n.Name
		}
		if n.MeshGroupID == group && bound[i] == nil && n.AgentOnline && firstLabel(name) == label {
			candidates = append(candidates, n.Upstream.NodeID)
		}
	}
	if len(candidates) == 0 {
		return "", noNode
	}
	// Bir binoda bir xil nomli faol qurilma bir nechta bo‘lsa (masalan nomi o‘zgartirilgan soxta), tanlab bo‘lmaydi.
	rows, err := m.DB.QueryContext(ctx, `SELECT hostname FROM devices WHERE site_id = $1 AND retired_at IS NULL`, s.id)
	if err != nil {
		return "", err
	}
	peers := 0
	for rows.Next() {
		var h *string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return "", err
		}
		if firstLabel(h) == label {
			peers++
		}
	}
	rows.Close()
	if len(candidates) > 1 || peers > 1 {
		return "", conflict("Several candidates match this device", "mesh_node_ambiguous")
	}
	node := candidates[0]
	if _, err := m.link(ctx, &d, s, node, nil, corr, map[string]any{"via": "auto"}, existing); err != nil {
		// Bir qurilmaning parallel chaqiruvi: yutgan so‘rov shu node’ga bog‘lagan bo‘lsa bu ham muvaffaqiyat.
		if api, ok := err.(*httpx.APIError); ok && api.Reason == "device_bound_elsewhere" {
			var now string
			if m.DB.QueryRowContext(ctx, `SELECT mesh_node_id FROM mesh_bindings WHERE device_id = $1`, d.id).Scan(&now) == nil && now == node {
				return node, nil
			}
		}
		return "", err
	}
	return node, nil
}

// siteGroupID bino guruhining mesh id’si: o‘rnatuvchi oxirgi marta shu guruhdan berilgan (audit); audit yo‘q bo‘lsa
// `NetSchool — <bino>` guruhi nomi bo‘yicha (faqat o‘qish, guruh yaratilmaydi).
func (m *MeshBinding) siteGroupID(ctx context.Context, s *siteRow) (string, error) {
	var meshid *string
	var isString bool
	err := m.DB.QueryRowContext(ctx, `SELECT details->>'meshid', jsonb_typeof(details->'meshid') = 'string' FROM audit_events
		WHERE organization_id = $1 AND site_id = $2 AND action = 'mesh.agent_installer' ORDER BY at DESC LIMIT 1`, s.org, s.id).Scan(&meshid, &isString)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if err == nil && isString && meshid != nil {
		return *meshid, nil
	}
	port, _, err := m.Mesh.Port(s.id, s.domain)
	if err != nil {
		return "", err
	}
	group, err := port.FindDeviceGroup(ctx, SiteGroupName(s.name))
	return group, remotesessions.Upstream(err)
}

// Unbind DELETE /devices/:deviceId/mesh-binding: qurilmaning masofaviy sessiyalari ham yopiladi (principal eski node’ga huquqini
// saqlamaydi va node boshqa qurilmaga bog‘lansa begona xona qurilmasiga kirib qolmaydi).
func (m *MeshBinding) Unbind(ctx context.Context, a *access.Actor, corr, deviceID string) error {
	d, err := m.admin.manageable(ctx, a, corr, deviceID)
	if err != nil {
		return err
	}
	return m.admin.tx(ctx, func(tx *sql.Tx) error {
		var node string
		err := tx.QueryRowContext(ctx, `DELETE FROM mesh_bindings WHERE device_id = $1 RETURNING mesh_node_id`, d.id).Scan(&node)
		if err == sql.ErrNoRows {
			return &httpx.APIError{Code: "conflict", Message: "Device is not bound"}
		}
		if err != nil {
			return err
		}
		if err := remotesessions.CloseByDevice(ctx, tx, d.id, "device_left", m.now(), &a.UserID, corr); err != nil {
			return err
		}
		return m.admin.ok(ctx, tx, a, corr, "device.unbind", d, map[string]any{"meshNodeId": node})
	})
}

const (
	agentRefresh = 30 * time.Second
	// agentStale shuncha vaqt yangilanmagan ro‘yxatga ishonilmaydi (MeshCentral javob bermayapti).
	agentStale = 90 * time.Second
)

type agentSite struct {
	nodes           map[string]bool
	loaded, refresh time.Time
}

// AgentStatus agent-status.ts: helper’lar har necha soniyada so‘raydi, shuning uchun MeshAgent holati sayt bo‘yicha keshlanadi
// va fonda yangilanadi: lock-state MeshCentral’ni hech qachon kutmaydi.
type AgentStatus struct {
	DB    *sql.DB
	Now   func() time.Time
	Mesh  *remotesessions.Mesh
	mu    sync.Mutex
	sites map[string]*agentSite
}

// Online nil — hub aniq bilmaydi (bog‘lanmagan, MeshCentral yo‘q yoki javob bermayapti).
func (s *AgentStatus) Online(ctx context.Context, deviceID string) *bool {
	if s.Mesh == nil || s.Mesh.Factory == nil {
		return nil
	}
	var siteID, node string
	if s.DB.QueryRowContext(ctx, `SELECT site_id, mesh_node_id FROM mesh_bindings WHERE device_id = $1`, deviceID).Scan(&siteID, &node) != nil {
		return nil
	}
	now := s.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sites == nil {
		s.sites = map[string]*agentSite{}
	}
	site := s.sites[siteID]
	if site == nil {
		site = &agentSite{}
		s.sites[siteID] = site
	}
	if site.refresh.IsZero() || now.Sub(site.refresh) >= agentRefresh {
		site.refresh = now
		go s.reload(siteID, site)
	}
	if site.loaded.IsZero() || now.Sub(site.loaded) >= agentStale {
		return nil
	}
	if online, ok := site.nodes[node]; ok {
		return &online
	}
	return nil
}

func (s *AgentStatus) reload(siteID string, site *agentSite) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	nodes, err := Agents(ctx, s.DB, s.Mesh, siteID)
	if err != nil {
		return // eski ro‘yxat agentStale’dan keyin «noma’lum» bo‘ladi
	}
	s.mu.Lock()
	site.nodes, site.loaded = nodes, s.Now()
	s.mu.Unlock()
}

// Agents sayt bo‘yicha MeshAgent holati: mesh node ID → ulangan (Roster.Agents).
func Agents(ctx context.Context, db *sql.DB, mesh *remotesessions.Mesh, siteID string) (map[string]bool, error) {
	var domain *string
	if err := db.QueryRowContext(ctx, `SELECT mesh_domain_id FROM sites WHERE id = $1`, siteID).Scan(&domain); err != nil {
		return nil, err
	}
	port, _, err := mesh.Port(siteID, domain)
	if err != nil {
		return nil, err
	}
	snapshots, err := port.ListDevices(ctx, siteID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(snapshots))
	for _, n := range snapshots {
		out[n.Upstream.NodeID] = n.AgentOnline
	}
	return out, nil
}
