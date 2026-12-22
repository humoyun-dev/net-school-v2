package remotesessions

import (
	"log"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
)

// Mesh modules/devices/mesh.ts: site → MeshCentral Port. Factory nil — MeshCentral sozlanmagan.
type Mesh struct {
	Factory    meshcentral.Factory
	InstanceID string
}

// Port mesh.ts requirePort: MeshCentral sozlanmagan yoki binoning domeni yo‘q bo‘lsa 409 capability_unavailable.
func (m *Mesh) Port(siteID string, domain *string) (meshcentral.Port, meshcentral.SiteScope, error) {
	if m == nil || m.Factory == nil || domain == nil {
		return nil, meshcentral.SiteScope{}, &httpx.APIError{Code: "capability_unavailable", Message: "MeshCentral is not configured for this site"}
	}
	scope := meshcentral.SiteScope{InstanceID: m.InstanceID, DomainID: *domain}
	return m.Factory(map[string]meshcentral.SiteScope{siteID: scope}), scope, nil
}

// Upstream mesh.ts upstream: adapter xatosi mijozga barqaror 503 bo‘lib chiqadi; sababi (kod) faqat log’da.
func Upstream(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := err.(*httpx.APIError); ok {
		return err
	}
	code := meshcentral.CodeOf(err)
	if code != "" {
		code = ": " + code
	}
	log.Printf("MeshCentral call failed%s", code)
	return &httpx.APIError{Code: "upstream_unavailable"}
}
