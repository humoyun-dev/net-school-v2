package service

// .NET `NetSchool.Device/Helper` sinovlari uchun vektorlar: qiymatlar Go helper kodining o'zidan hosil qilinadi
// (process guard va Ctrl+Alt+Del: vectors_guard_test.go).
// Yangilash: sh scripts/migration/helper-vectors.sh. NETSCHOOL_WRITE_VECTORS bo'lmasa test faqat repodagi fayllar
// Go xatti-harakatidan ortda qolmaganini tekshiradi.

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/keys"
	"github.com/humoyun-dev/net-school/native/helper/internal/lock"
	"github.com/humoyun-dev/net-school/native/helper/internal/policy"
)

const (
	vectorsFile = "../../../../tests/migration/helper-vectors.json"
	samplesDir  = "../../../dotnet/NetSchool.Device/checks/fixtures/helper"
)

type vKey struct {
	VK    uint32 `json:"vk"`
	Flags uint32 `json:"flags"`
	Down  bool   `json:"down"`
}

type vKeys struct {
	Events []vKey `json:"events"`
	Block  []bool `json:"block"`
}

func keyVectors() []vKeys {
	r := rand.New(rand.NewPCG(12, 2026))
	// Ctrl/Alt/Shift, to'siladigan tugmalar va oddiy tugmalar.
	vks := []uint32{0x09, 0x11, 0x12, 0x1b, 0x20, 0x41, 0x5b, 0x5c, 0x73, 0xa0, 0xa2, 0xa3, 0xa4, 0xa5}
	flags := []uint32{0, 0, 0, 0x01, 0x02, 0x10, 0x12, 0x20, 0x30, 0x80}
	out := make([]vKeys, 200)
	for i := range out {
		var p keys.Policy
		for range 12 {
			e := vKey{VK: vks[r.IntN(len(vks))], Flags: flags[r.IntN(len(flags))], Down: r.IntN(3) > 0}
			out[i].Events = append(out[i].Events, e)
			out[i].Block = append(out[i].Block, p.Handle(keys.Event{VK: e.VK, Flags: e.Flags, Down: e.Down}))
		}
	}
	return out
}

// vClock service.Clock va lock.Clock.
type vClock struct {
	t    time.Duration
	boot string
}

func (c *vClock) Now() time.Time        { return time.Unix(0, 0) }
func (c *vClock) Uptime() time.Duration { return c.t }
func (c *vClock) BootID() string        { return c.boot }

// --- lock ijarasi ---

type vState struct {
	Locked       bool    `json:"locked"`
	Sequence     *string `json:"sequence"`
	LeaseSeconds int     `json:"leaseSeconds"`
}

func (s vState) hub() hub.LockState {
	return hub.LockState{Locked: s.Locked, Sequence: s.Sequence, LeaseSeconds: s.LeaseSeconds}
}

type vLeaseStep struct {
	AdvanceMs int64   `json:"advanceMs,omitempty"`
	Apply     *vState `json:"apply,omitempty"`
	// Restart yangi jarayon: saqlangan holat Restore bilan o'qiladi. Boot bo'sh bo'lmasa yangi boot.
	Restart bool   `json:"restart,omitempty"`
	Boot    string `json:"boot,omitempty"`
	// Natija: Tick'dan keyingi holat va lock.json mazmuni ("" — fayl yo'q).
	Locked bool   `json:"locked"`
	File   string `json:"file"`
}

type vLease struct {
	Name  string       `json:"name"`
	Steps []vLeaseStep `json:"steps"`
}

func seq(s string) *string { return &s }

func lockedState(s string, lease int) *vState {
	return &vState{Locked: true, Sequence: seq(s), LeaseSeconds: lease}
}

func leaseVectors(t *testing.T) []vLease {
	noSeq := &vState{Locked: true, LeaseSeconds: 120}
	scenarios := []vLease{
		{Name: "expires exactly at the deadline", Steps: []vLeaseStep{
			{Apply: lockedState("7", 120)}, {AdvanceMs: 119_999}, {AdvanceMs: 1}}},
		{Name: "refresh extends the lease", Steps: []vLeaseStep{
			{Apply: lockedState("7", 120)}, {AdvanceMs: 100_000, Apply: lockedState("7", 120)}, {AdvanceMs: 119_999}, {AdvanceMs: 1}}},
		{Name: "stale sequence changes nothing", Steps: []vLeaseStep{
			{Apply: lockedState("10", 120)}, {AdvanceMs: 100_000, Apply: lockedState("9", 120)},
			{Apply: &vState{Sequence: seq("9"), LeaseSeconds: 120}}, {Apply: noSeq}, {AdvanceMs: 20_000}}},
		{Name: "newer unlock releases", Steps: []vLeaseStep{
			{Apply: lockedState("9", 120)}, {Apply: &vState{Sequence: seq("10"), LeaseSeconds: 120}}, {Apply: lockedState("9", 120)}}},
		{Name: "no lesson unlocks and forgets the sequence", Steps: []vLeaseStep{
			{Apply: lockedState("10", 120)}, {Apply: &vState{LeaseSeconds: 120}}, {Apply: lockedState("2", 120)}}},
		{Name: "invalid sequence is ignored", Steps: []vLeaseStep{
			{Apply: lockedState("x", 120)}, {Apply: lockedState("-1", 120)}, {Apply: lockedState("18446744073709551616", 120)},
			{Apply: lockedState("18446744073709551615", 120)}, {Apply: &vState{Sequence: seq("+1"), LeaseSeconds: 120}}}},
		{Name: "lease without sequence", Steps: []vLeaseStep{
			{Apply: noSeq}, {Apply: lockedState("1", 120)}, {Apply: noSeq}, {AdvanceMs: 120_000}}},
		{Name: "non positive lease falls back to the default", Steps: []vLeaseStep{
			{Apply: lockedState("1", 0)}, {AdvanceMs: 119_999}, {AdvanceMs: 1}, {Apply: lockedState("2", -5)}, {AdvanceMs: 120_000}}},
		{Name: "huge lease is clamped to an hour", Steps: []vLeaseStep{
			{Apply: lockedState("1", 2_000_000_000)}, {AdvanceMs: 3_599_999}, {AdvanceMs: 1}}},
		{Name: "expired lock is relocked by an equal sequence", Steps: []vLeaseStep{
			{Apply: lockedState("5", 10)}, {AdvanceMs: 10_000}, {Apply: lockedState("5", 10)}}},
		{Name: "restart in the same boot keeps the lock until the deadline", Steps: []vLeaseStep{
			{Apply: lockedState("5", 120)}, {AdvanceMs: 60_000, Restart: true}, {Apply: lockedState("4", 120)}, {AdvanceMs: 60_000}}},
		{Name: "restart after the deadline stays unlocked", Steps: []vLeaseStep{
			{Apply: lockedState("5", 120)}, {AdvanceMs: 120_000, Restart: true}}},
		{Name: "another boot is not restored", Steps: []vLeaseStep{
			{Apply: lockedState("5", 120)}, {AdvanceMs: 1_000, Restart: true, Boot: "reg:8"}}},
	}
	for i := range scenarios {
		path := filepath.Join(t.TempDir(), "lock.json")
		clock := &vClock{t: time.Hour, boot: "reg:7"}
		l := lock.New(clock, lock.NewFileStore(path))
		for j := range scenarios[i].Steps {
			s := &scenarios[i].Steps[j]
			clock.t += time.Duration(s.AdvanceMs) * time.Millisecond
			if s.Restart {
				if s.Boot != "" {
					clock.boot = s.Boot
				}
				l = lock.New(clock, lock.NewFileStore(path))
				l.Restore()
			}
			if s.Apply != nil {
				l.Apply(s.Apply.hub())
			}
			l.Tick()
			s.Locked = l.Locked()
			raw, _ := os.ReadFile(path)
			s.File = string(raw)
		}
	}
	return scenarios
}

// --- komponent holati (Service orkestri) ---

type vGuard struct {
	locked   bool
	override string
}

func (g *vGuard) Set(locked bool) { g.locked = locked }
func (g *vGuard) Hook() string {
	if g.override != "" {
		return g.override
	}
	if g.locked {
		return hub.ComponentActive
	}
	return hub.ComponentOff
}
func (g *vGuard) LastError() error { return nil }

type vChild struct{ running bool }

func (c *vChild) Move(Session, bool) {}
func (c *vChild) State() string {
	if c.running {
		return "running"
	}
	return "restarting"
}
func (c *vChild) LastError() error { return nil }

type vStore struct {
	saved *lock.Saved
}

func (s *vStore) Load() (lock.Saved, bool, error) {
	if s.saved == nil {
		return lock.Saved{}, false, nil
	}
	return *s.saved, true, nil
}
func (s *vStore) Save(v lock.Saved) error { s.saved = &v; return nil }
func (s *vStore) Clear() error            { s.saved = nil; return nil }

type vStatus struct {
	Hook         string `json:"hook"`
	Policy       string `json:"policy"`
	ProcessGuard string `json:"processGuard"`
	Cad          string `json:"cad"`
	Companion    string `json:"companion"`
}

type vStep struct {
	AdvanceMs int64 `json:"advanceMs"`
	// Hub nil — hub'ga ulanib bo'lmadi.
	Hub       *vState `json:"hub"`
	User      string  `json:"user"` // "" — konsolda foydalanuvchi yo'q
	Companion bool    `json:"companion"`
	// Hook "" bo'lmasa guard shu holatni beradi.
	Hook         string `json:"hook,omitempty"`
	ApplyFails   bool   `json:"applyFails,omitempty"`
	RestoreFails bool   `json:"restoreFails,omitempty"`
	ReportFails  bool   `json:"reportFails,omitempty"`
	// Stop xizmat tartibli to'xtaydi (shu qadamda Step o'rniga). Restart — yangi jarayon (avvalgisi Stop'siz o'lgan).
	Stop    bool   `json:"stop,omitempty"`
	Restart bool   `json:"restart,omitempty"`
	Boot    string `json:"boot,omitempty"`
	// Explorer sessiyada yo'q (logon grace); process guard Start yiqiladi; Keyboard Filter Block yiqiladi.
	NoShell    bool `json:"noShell,omitempty"`
	StartFails bool `json:"startFails,omitempty"`
	BlockFails bool `json:"blockFails,omitempty"`

	// Natija.
	Locked    bool     `json:"locked"`
	GuardOn   bool     `json:"guardOn"`
	Applied   []string `json:"applied,omitempty"`
	Restores  int      `json:"restores,omitempty"`
	Sent      *vStatus `json:"sent,omitempty"`
	Attempted bool     `json:"attempted,omitempty"`
	// Process guard Start chaqirilgan sessiyalar soni va explorer qayta tiklangan marta.
	Starts  int `json:"starts,omitempty"`
	Ensured int `json:"ensured,omitempty"`
}

type vScenario struct {
	Name  string  `json:"name"`
	Steps []vStep `json:"steps"`
}

func statusVectors() []vScenario {
	on := func(s string) *vState { return lockedState(s, 120) }
	off := &vState{LeaseSeconds: 120}
	// Har 5 s da bir qadam: hub poll'i va sessiya tekshiruvi bir xil ritmda.
	step := func(h *vState) vStep { return vStep{AdvanceMs: 5_000, Hub: h, User: sidA, Companion: true} }
	with := func(s vStep, f func(*vStep)) vStep { f(&s); return s }
	repeat := func(n int, s vStep) []vStep {
		out := make([]vStep, n)
		for i := range out {
			out[i] = s
		}
		return out
	}
	join := func(parts ...[]vStep) (out []vStep) {
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}
	one := func(s ...vStep) []vStep { return s }
	scenarios := []vScenario{
		{Name: "lock, drift, periodic report, unlock", Steps: join(one(step(off)), repeat(8, step(on("1"))), repeat(7, step(off)))},
		{Name: "hub lost while locked", Steps: join(one(step(on("1"))), repeat(22, step(nil)),
			// Ijara aynan 120 s da tugaydi: 115 s dan keyin 4999 ms va 1 ms.
			one(step(on("1"))), repeat(23, step(nil)), one(with(step(nil), func(s *vStep) { s.AdvanceMs = 4_999 }),
				with(step(nil), func(s *vStep) { s.AdvanceMs = 1 }), step(nil), step(nil)))},
		{Name: "user switch and logoff while locked", Steps: join(one(step(on("1"))),
			one(with(step(on("1")), func(s *vStep) { s.User = sidB })),
			repeat(2, with(step(on("1")), func(s *vStep) { s.User = ""; s.Companion = false })),
			one(step(on("1"))), one(with(step(off), func(s *vStep) { s.User = sidB })),
			repeat(2, with(step(off), func(s *vStep) { s.User = "" })))},
		{Name: "component failures", Steps: join(
			one(with(step(on("1")), func(s *vStep) { s.ApplyFails = true })),
			one(with(step(on("1")), func(s *vStep) { s.ApplyFails = true; s.Hook = "failed" })),
			// Drift 10 s da qayta qo'llaydi.
			repeat(2, with(step(on("1")), func(s *vStep) { s.Companion = false })),
			repeat(8, with(step(off), func(s *vStep) { s.RestoreFails = true })),
			// Qoldiq jurnal 30 s da qayta tiklanadi.
			repeat(8, step(off)))},
		{Name: "failed report is retried", Steps: join(one(with(step(off), func(s *vStep) { s.ReportFails = true })),
			one(with(step(off), func(s *vStep) { s.ReportFails = true; s.AdvanceMs = 1_000 })),
			one(with(step(off), func(s *vStep) { s.AdvanceMs = 3_999 })), one(with(step(off), func(s *vStep) { s.AdvanceMs = 1 })),
			repeat(8, step(off)))},
		{Name: "graceful stop while locked, restart restores the lock", Steps: join(one(step(on("1")), step(on("1"))),
			one(vStep{Stop: true, User: sidA}, vStep{Restart: true, AdvanceMs: 1_000, User: sidA, Companion: true}, step(nil)),
			repeat(24, step(nil)))},
		{Name: "crash and restart after the lease", Steps: join(one(step(on("1"))),
			one(vStep{Restart: true, AdvanceMs: 200_000, User: sidA, Companion: true}), repeat(2, step(nil)))},
		{Name: "reboot while locked restores the policy when the user logs on", Steps: join(one(step(on("1"))),
			// Boot'da foydalanuvchi hive'i yuklanmagan: tiklash yiqiladi.
			one(vStep{Restart: true, Boot: "reg:8", AdvanceMs: 1_000, RestoreFails: true}),
			repeat(2, with(step(nil), func(s *vStep) { s.User = ""; s.RestoreFails = true })),
			repeat(8, step(nil)))},
		{Name: "logon grace waits for explorer", Steps: join(one(with(step(on("1")), func(s *vStep) { s.NoShell = true })),
			repeat(4, with(step(on("1")), func(s *vStep) { s.NoShell = true })), repeat(2, step(on("1"))),
			one(with(step(on("1")), func(s *vStep) { s.User = sidB; s.NoShell = true })),
			repeat(13, with(step(on("1")), func(s *vStep) { s.User = sidB; s.NoShell = true })), one(step(off)))},
		{Name: "failed process guard start is retried", Steps: join(one(with(step(on("1")), func(s *vStep) { s.StartFails = true })),
			repeat(7, with(step(on("1")), func(s *vStep) { s.StartFails = true })), repeat(8, step(on("1"))), one(step(off)))},
		{Name: "failed keyboard filter block is retried", Steps: join(one(with(step(on("1")), func(s *vStep) { s.BlockFails = true })),
			repeat(7, with(step(on("1")), func(s *vStep) { s.BlockFails = true })), repeat(8, step(on("1"))), one(step(off)))},
		{Name: "session switch and logoff move the process guard", Steps: join(one(step(on("1"))),
			one(with(step(on("1")), func(s *vStep) { s.User = sidB })), one(with(step(on("1")), func(s *vStep) { s.User = "" })),
			one(step(on("1"))), one(step(off)), one(step(on("2")), vStep{Stop: true, User: sidA}))},
	}
	for i := range scenarios {
		runScenario(&scenarios[i])
	}
	return scenarios
}

func runScenario(sc *vScenario) {
	clock := &vClock{t: time.Hour, boot: "reg:7"}
	store := &vStore{}
	pol := &fakePolicy{}
	h := &fakeHub{}
	guard := &vGuard{}
	child := &vChild{}
	sessions := &fakeSessions{}
	procs, filter, shell := &fakeProcGuard{}, &fakeCAD{state: hub.CADOff}, &fakeShell{}
	var svc *Service
	start := func() {
		guard = &vGuard{}
		procs, filter = &fakeProcGuard{startErr: procs.startErr}, &fakeCAD{state: hub.CADOff, blockFail: filter.blockFail}
		svc = New(Deps{
			Hub: h, Lock: lock.New(clock, store), Policy: pol, Guard: guard, ProcGuard: procs,
			CAD: filter, Companion: child, GuardProc: &vChild{}, Mesh: &fakeMesh{state: hub.MeshAgentRunning},
			Sessions: sessions, Shell: shell, Clock: clock, Version: "test",
		})
		svc.Start(context.Background())
	}
	for j := range sc.Steps {
		s := &sc.Steps[j]
		clock.t += time.Duration(s.AdvanceMs) * time.Millisecond
		if s.Boot != "" {
			clock.boot = s.Boot
		}
		h.state, h.stateErr = hub.LockState{}, errors.New("offline")
		if s.Hub != nil {
			h.state, h.stateErr = s.Hub.hub(), nil
		}
		attempted := false
		h.reportFn = func() error {
			attempted = true
			if s.ReportFails {
				return errors.New("offline")
			}
			return nil
		}
		var fail error
		if s.ApplyFails {
			fail = errors.New("apply")
		}
		pol.applyErr, pol.restoreErr = fail, nil
		if s.RestoreFails {
			pol.restoreErr = errors.New("restore")
		}
		sessions.s, sessions.ok = Session{ID: 2, UserSID: s.User}, s.User != ""
		if !sessions.ok {
			sessions.s = Session{}
		}
		child.running = s.Companion
		shell.noExplorer = s.NoShell
		var startErr error
		if s.StartFails {
			startErr = errors.New("snapshot")
		}
		procs.startErr, filter.blockFail = startErr, s.BlockFails
		applied, restores, reports := len(pol.applied), pol.restores, len(h.reports)
		starts, ensured := len(procs.starts), len(shell.ensured)
		if svc == nil || s.Restart {
			start()
		}
		guard.override = s.Hook
		if s.Stop {
			svc.Stop()
		} else {
			svc.NotifySessionChange()
			svc.Step(context.Background())
		}
		s.Locked, s.GuardOn, s.Attempted = svc.locked, guard.locked, attempted
		s.Applied = append([]string(nil), pol.applied[applied:]...)
		s.Restores = pol.restores - restores
		if len(h.reports) > reports {
			r := h.reports[len(h.reports)-1]
			s.Sent = &vStatus{Hook: r.Hook, Policy: r.Policy, ProcessGuard: r.ProcessGuard, Cad: r.CAD, Companion: r.Companion}
		}
		if s.Restart {
			starts = 0
		}
		s.Starts, s.Ensured = len(procs.starts)-starts, len(shell.ensured)-ensured
	}
}

// --- Go yozgan holat fayllari namunalari ---

type vRegistry map[string]uint32

func (r vRegistry) Read(root, key, name string) (*uint32, error) {
	v, ok := r[root+`\`+key+`\`+name]
	if !ok {
		return nil, nil
	}
	return &v, nil
}
func (r vRegistry) Write(root, key, name string, v uint32) error {
	r[root+`\`+key+`\`+name] = v
	return nil
}
func (r vRegistry) Delete(root, key, name string) error {
	delete(r, root+`\`+key+`\`+name)
	return nil
}

func sampleFiles(t *testing.T) map[string][]byte {
	dir := t.TempDir()
	read := func(name string) []byte {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	number := uint64(42)
	for name, saved := range map[string]lock.Saved{
		"lock.json":             {BootID: "reg:7", Sequence: &number, DeadlineUptimeMs: 3_720_000},
		"lock-no-sequence.json": {BootID: "t:1800000000", DeadlineUptimeMs: 3_720_000},
	} {
		if err := lock.NewFileStore(filepath.Join(dir, name)).Save(saved); err != nil {
			t.Fatal(err)
		}
	}
	// Oldin mavjud qiymatlar: biri 0, biri boshqa son, qolganlari yo'q (previous: null).
	reg := vRegistry{
		`HKU\` + sidA + `\Software\Microsoft\Windows\CurrentVersion\Policies\System\DisableTaskMgr`: 0,
		`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\HideFastUserSwitching`:      4294967295,
	}
	if err := policy.NewPolicy(reg, filepath.Join(dir, "policy-journal.json")).Apply(sidA); err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, name := range []string{"lock.json", "lock-no-sequence.json", "policy-journal.json"} {
		out[name] = read(name)
	}
	out["cad-journal.json"] = cadJournal(t, dir)
	osSamples(t, dir, out)
	dutySamples(t, dir, out, read)
	return out
}

func TestVectors(t *testing.T) {
	vectors := map[string]any{"keys": keyVectors(), "lease": leaseVectors(t), "status": statusVectors(),
		"decisions": append(namedDecisions(), randomDecisions()...), "baseline": baselineVectors(), "allow": allowVectors(),
		"normalize": normalizeVectors(), "cad": cadVectors(t), "applocker": appLockerVectors(), "policy": policyVectors(t)}
	encoded, err := json.Marshal(vectors)
	if err != nil {
		t.Fatal(err)
	}
	samples := sampleFiles(t)
	if os.Getenv("NETSCHOOL_WRITE_VECTORS") != "" {
		if err := os.MkdirAll(samplesDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(vectorsFile, append(encoded, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		for name, raw := range samples {
			if err := os.WriteFile(filepath.Join(samplesDir, name), raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	const stale = "eskirgan: sh scripts/migration/helper-vectors.sh"
	committed, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatalf("%s: %v", stale, err)
	}
	var want, got any
	if err := json.Unmarshal(committed, &want); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(want, got) {
		t.Errorf("%s %s", vectorsFile, stale)
	}
	for name, raw := range samples {
		have, err := os.ReadFile(filepath.Join(samplesDir, name))
		if err != nil || string(have) != string(raw) {
			t.Errorf("%s %s", name, stale)
		}
	}
}
