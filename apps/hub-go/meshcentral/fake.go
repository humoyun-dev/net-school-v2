package meshcentral

import (
	"context"
	"errors"
	"sync"
)

// FakeNode sinovdagi MeshCentral node’i. Bo‘sh maydonlar Nest FakeMesh standartlari bilan to‘ldiriladi.
type FakeNode struct {
	Domain, Name string
	Online       bool
	PowerState   string  // bo‘sh: Online ? on : unknown
	OS           *string // nil: "Linux"
	Host         *string // nil: Name + ".lan"
	RName        *string // nil: Name
	Group        string  // bo‘sh: mesh//g1
	ConnectedAt  *float64
	NoOS         bool // true: osDescription null
}

// Fake apps/api/test/support/mesh.ts FakeMesh: site scope bo‘yicha node’lar, soxta guruhlar va yozib olinadigan quvvat
// so‘rovlari. Sinovlar va keyingi modullar (quvvat, dasturlar) Port o‘rnida ishlatadi.
type Fake struct {
	mu            sync.Mutex
	nodes         map[string]FakeNode
	order         []string
	groups        map[string]string
	failing       bool
	powerFailing  bool
	wake          map[string]PowerResult
	power         []PowerRequest
	forced        []ForcedPowerRequest
	listCalls     int
	down          map[string]bool // domen bo‘yicha listDevices xatosi
	BeforeList    func()          // berilsa ListDevices javobidan oldin (poyga sinovlari)
	BeforeEnroll  func()          // berilsa ReconcileEnrollment boshida
	FindGroupHits int
}

func NewFake() *Fake {
	return &Fake{nodes: map[string]FakeNode{}, groups: map[string]string{}, wake: map[string]PowerResult{}}
}

func (f *Fake) SetNode(id string, n FakeNode) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.nodes[id]; !ok {
		f.order = append(f.order, id)
	}
	f.nodes[id] = n
}

// SetFailingDomain bitta domen (bino) uchun listDevices xatosi.
func (f *Fake) SetFailingDomain(domain string, v bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down == nil {
		f.down = map[string]bool{}
	}
	f.down[domain] = v
}

func (f *Fake) SetFailing(v bool)      { f.mu.Lock(); f.failing = v; f.mu.Unlock() }
func (f *Fake) SetPowerFailing(v bool) { f.mu.Lock(); f.powerFailing = v; f.mu.Unlock() }
func (f *Fake) SetGroup(name, meshid string) {
	f.mu.Lock()
	f.groups[name] = meshid
	f.mu.Unlock()
}
func (f *Fake) SetWakeResult(nodeID string, r PowerResult) {
	f.mu.Lock()
	f.wake[nodeID] = r
	f.mu.Unlock()
}

func (f *Fake) ListCalls() int { f.mu.Lock(); defer f.mu.Unlock(); return f.listCalls }

func (f *Fake) PowerRequests() []PowerRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]PowerRequest(nil), f.power...)
}

func (f *Fake) ForcedRequests() []ForcedPowerRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]ForcedPowerRequest(nil), f.forced...)
}

// Factory Port yaratuvchi.
func (f *Fake) Factory(sites map[string]SiteScope) Port { return &fakePort{f: f, sites: sites} }

type fakePort struct {
	f     *Fake
	sites map[string]SiteScope
}

var errFakeDown = errors.New("upstream down")

func (p *fakePort) ListDevices(_ context.Context, siteID string) ([]DeviceSnapshot, error) {
	if p.f.BeforeList != nil {
		p.f.BeforeList()
	}
	f := p.f
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failing {
		return nil, errFakeDown
	}
	f.listCalls++
	scope, ok := p.sites[siteID]
	if !ok {
		return nil, errors.New("no scope for " + siteID)
	}
	if f.down[scope.DomainID] {
		return nil, errFakeDown
	}
	out := []DeviceSnapshot{}
	for _, id := range f.order {
		n := f.nodes[id]
		if n.Domain != scope.DomainID {
			continue
		}
		s := DeviceSnapshot{Upstream: UpstreamRef{InstanceID: scope.InstanceID, DomainID: n.Domain, NodeID: id}, Name: n.Name,
			Hostname: n.Host, ComputerName: n.RName, MeshGroupID: n.Group, OSDescription: n.OS, AgentOnline: n.Online, AgentConnectedAt: n.ConnectedAt, PowerState: n.PowerState}
		if s.Hostname == nil {
			h := n.Name + ".lan"
			s.Hostname = &h
		}
		if s.ComputerName == nil {
			name := n.Name
			s.ComputerName = &name
		}
		if s.MeshGroupID == "" {
			s.MeshGroupID = "mesh//g1"
		}
		if s.OSDescription == nil && !n.NoOS {
			linux := "Linux"
			s.OSDescription = &linux
		}
		if s.PowerState == "" {
			s.PowerState = map[bool]string{true: "on", false: "unknown"}[n.Online]
		}
		out = append(out, s)
	}
	return out, nil
}

func (p *fakePort) ReconcileEnrollment(ctx context.Context, b DeviceBinding) (EnrollmentResult, error) {
	if p.f.BeforeEnroll != nil {
		p.f.BeforeEnroll()
	}
	if scope, ok := p.sites[b.SiteID]; !ok || scope.DomainID != b.Upstream.DomainID {
		return EnrollmentResult{}, errors.New("scope_denied")
	}
	list, err := p.ListDevices(ctx, b.SiteID)
	if err != nil {
		return EnrollmentResult{}, err
	}
	for i := range list {
		if list[i].Upstream.NodeID == b.Upstream.NodeID {
			return EnrollmentResult{Status: "bound", Snapshot: &list[i]}, nil
		}
	}
	return EnrollmentResult{Status: "node_not_found"}, nil
}

func (p *fakePort) FindDeviceGroup(_ context.Context, name string) (string, error) {
	f := p.f
	f.mu.Lock()
	defer f.mu.Unlock()
	f.FindGroupHits++
	if f.failing {
		return "", errFakeDown
	}
	return f.groups[name], nil
}

func (p *fakePort) SubscribeDeviceEvents(func(DeviceEvent)) func() { return func() {} }

func (p *fakePort) RequestPowerAction(_ context.Context, r PowerRequest) (PowerResult, error) {
	if scope, ok := p.sites[r.SiteID]; !ok || scope.DomainID != r.Upstream.DomainID {
		return PowerResult{}, errors.New("scope_denied")
	}
	f := p.f
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.powerFailing {
		return PowerResult{}, newError(CodeTimeout, "No response to poweraction")
	}
	f.power = append(f.power, r)
	if res, ok := f.wake[r.Upstream.NodeID]; ok && r.Type == "wake" {
		return res, nil
	}
	return PowerResult{Accepted: true}, nil
}

func (p *fakePort) ForcePowerAction(_ context.Context, r ForcedPowerRequest) error {
	if scope, ok := p.sites[r.SiteID]; !ok || scope.DomainID != r.Upstream.DomainID {
		return errors.New("scope_denied")
	}
	f := p.f
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.powerFailing {
		return newError(CodeTimeout, "No response to runcommands")
	}
	f.forced = append(f.forced, r)
	return nil
}
