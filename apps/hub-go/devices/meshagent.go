package devices

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/audit"
	"github.com/humoyun-dev/net-school/apps/hub-go/deviceauth"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/pgerr"
	"github.com/lib/pq"
)

// MeshAgentSource mesh-agent-source.ts: bino guruhini ta’minlab, MeshAgent o‘rnatuvchisini MeshCentral’dan oladi
// (meshcentral.AgentSource; sinovda soxta manba).
type MeshAgentSource interface {
	Installer(ctx context.Context, groupName, arch string) (meshid string, bytes []byte, err error)
}

const (
	installerCacheTTL = 10 * time.Minute
	// Bitta qurilma soatiga 5 martagacha yuklay oladi (keshdan berilgani ham hisoblanadi).
	downloadsPerHour = 5
	// MeshCentral’dan birinchi olish va sekin mijozga bir necha MB yozish.
	installerWindow = 10 * time.Minute
)

// SiteGroupName bino guruhining nomi (mesh-agent-source.ts `siteGroupName`).
func SiteGroupName(siteName string) string { return "NetSchool — " + siteName }

type installer struct {
	at     time.Time
	done   chan struct{}
	meshid string
	bytes  []byte
	err    error
}

// MeshAgent mesh-agent.controller.ts: Setup PC enrollment’dan keyin o‘z binosining o‘rnatuvchisini oladi.
// Bino+arch bo‘yicha 10 daqiqa xotirada; bir vaqtda kelgan so‘rovlar bitta yuklab olishni bo‘lishadi, xato keshlanmaydi.
type MeshAgent struct {
	DB       *sql.DB
	Now      func() time.Time
	Source   MeshAgentSource
	throttle *identity.Throttle
	mu       sync.Mutex
	cache    map[string]*installer
}

func NewMeshAgent(db *sql.DB, now func() time.Time, source MeshAgentSource) *MeshAgent {
	if now == nil {
		now = time.Now
	}
	// LoginThrottle qat’iy oyna (birinchi yuklashdan sanaydi); xotirada, bitta jarayon uchun.
	return &MeshAgent{DB: db, Now: now, Source: source, throttle: identity.NewThrottleOf(now, downloadsPerHour, time.Hour), cache: map[string]*installer{}}
}

func (m *MeshAgent) fetch(key, group, arch string) *installer {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.Now()
	if e := m.cache[key]; e != nil && t.Sub(e.at) < installerCacheTTL {
		return e
	}
	for k, e := range m.cache {
		if t.Sub(e.at) >= installerCacheTTL {
			delete(m.cache, k)
		}
	}
	e := &installer{at: t, done: make(chan struct{})}
	m.cache[key] = e
	go func() {
		// Umumiy yuklash so‘rovchidan mustaqil, lekin chegaralangan (Nest: 10 s so‘rov, 60 s yuklash).
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		e.meshid, e.bytes, e.err = m.Source.Installer(ctx, group, arch)
		cancel()
		if e.err != nil {
			m.mu.Lock()
			if m.cache[key] == e {
				delete(m.cache, key)
			}
			m.mu.Unlock()
		}
		close(e.done)
	}()
	return e
}

// Download GET /device/mesh-agent?arch=x64|arm64. arch tekshiruvi chaqiruvchida (imzodan keyin).
func (m *MeshAgent) Download(c *httpx.Ctx, device deviceauth.Device, arch string) {
	if m.Source == nil {
		httpx.Respond(c, &httpx.APIError{Code: "capability_unavailable"})
		return
	}
	if !m.throttle.Hit(device.ID) {
		httpx.Respond(c, httpx.RateLimited)
		return
	}
	// Serverning 10 s yozish muddati: usiz mijoz bo‘sh yoki kesilgan fayl oladi, audit esa «succeeded» yozadi.
	httpx.Stretch(c.W, installerWindow)
	ctx, cancel := httpx.Work(c)
	defer cancel()
	var site struct {
		id, org, name string
		domain        sql.NullString
	}
	err := m.DB.QueryRowContext(ctx, `SELECT id, organization_id, name, mesh_domain_id FROM sites WHERE id = $1`, device.SiteID).
		Scan(&site.id, &site.org, &site.name, &site.domain)
	if err == sql.ErrNoRows {
		httpx.Respond(c, &httpx.APIError{Code: "not_found"})
		return
	}
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	// Service account default domain’da: boshqa domain’li bino uchun yuklash ham, audit ham yo‘q.
	if site.domain.Valid && site.domain.String != "" {
		httpx.Respond(c, &httpx.APIError{Code: "conflict", Message: "Installer is served for the default MeshCentral domain only", Reason: "mesh_domain_unsupported"})
		return
	}
	if !site.domain.Valid {
		if err := m.linkDefaultDomain(ctx, site.id, site.org, device.ID, c.CorrelationID); err != nil {
			httpx.Respond(c, err)
			return
		}
	}
	// Kalitda site nomi bor: bino nomi o‘zgarsa guruh ham o‘zgaradi, eski o‘rnatuvchi berilmaydi.
	e := m.fetch(site.id+":"+site.name+":"+arch, SiteGroupName(site.name), arch)
	select {
	case <-e.done:
	case <-ctx.Done():
		httpx.Respond(c, ctx.Err())
		return
	}
	if e.err != nil {
		httpx.Respond(c, &httpx.APIError{Code: "upstream_unavailable"})
		return
	}
	if err := audit.Write(ctx, m.DB, audit.Entry{OrganizationID: &site.org, SiteID: &site.id, Action: "mesh.agent_installer", TargetType: "site",
		TargetID: site.id, Result: "succeeded", Details: map[string]any{"via": "device", "arch": arch, "meshid": e.meshid, "deviceId": device.ID}},
		c.CorrelationID); err != nil {
		httpx.Respond(c, err)
		return
	}
	h := c.W.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Disposition", `attachment; filename="meshagent.exe"`)
	h.Set("Content-Length", strconv.Itoa(len(e.bytes)))
	c.W.WriteHeader(http.StatusOK)
	c.W.Write(e.bytes)
}

// linkDefaultDomain bog‘lanmagan sayt default domain’ga bog‘lanadi (yuklashdan oldin); faqat yutgan so‘rov audit yozadi.
// Default domain boshqa binoga berilgan bo‘lsa 409, yuklash ham, audit ham yo‘q.
func (m *MeshAgent) linkDefaultDomain(ctx context.Context, siteID, org, deviceID, corr string) error {
	tx, err := m.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var linked string
	err = tx.QueryRowContext(ctx, `UPDATE sites SET mesh_domain_id = '' WHERE id = $1 AND mesh_domain_id IS NULL RETURNING id`, siteID).Scan(&linked)
	if err == nil {
		err = audit.Write(ctx, tx, audit.Entry{OrganizationID: &org, SiteID: &siteID, Action: "site.configure_mesh", TargetType: "site",
			TargetID: siteID, Result: "succeeded", Details: map[string]any{"meshDomainId": "", "previous": nil, "via": "device", "deviceId": deviceID}}, corr)
	} else if err == sql.ErrNoRows {
		err = nil
	}
	if err == nil {
		err = tx.Commit()
	}
	var pqErr *pq.Error
	if pgerr.IsUnique(err) && errors.As(err, &pqErr) && pqErr.Constraint == "sites_mesh_domain" {
		return &httpx.APIError{Code: "conflict", Message: "Building has no MeshCentral domain", Reason: "mesh_domain_required"}
	}
	return err
}
