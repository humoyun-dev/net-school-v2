package service

// Process guard va Ctrl+Alt+Del vektorlari (.NET `ProcDecision`, `CadGuard`): qiymatlarni Go `procguard` va `cad`
// hisoblaydi. Nomli holatlar `decide_test.go` va `cad_test.go` dagi senariylarni takrorlaydi.

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/humoyun-dev/net-school/native/helper/internal/cad"
	"github.com/humoyun-dev/net-school/native/helper/internal/procguard"
)

type vProc struct {
	PID     uint32 `json:"pid"`
	Parent  uint32 `json:"parent"`
	Session uint32 `json:"session"`
	Image   string `json:"image"`
	// Created FILETIME o'rnida butun son; 0 — noma'lum.
	Created int64 `json:"created"`
	Stale   bool  `json:"stale,omitempty"`
}

func (p vProc) proc() procguard.Proc {
	out := procguard.Proc{PID: p.PID, ParentPID: p.Parent, Session: p.Session, Image: p.Image, Stale: p.Stale}
	if p.Created != 0 {
		out.Created = time.Unix(p.Created, 0)
	}
	return out
}

func vMap(list []vProc) map[uint32]procguard.Proc {
	out := map[uint32]procguard.Proc{}
	for _, p := range list {
		out[p.PID] = p.proc()
	}
	return out
}

type vDecision struct {
	Name     string   `json:"name"`
	Trusted  []uint32 `json:"trusted"`
	Baseline []uint32 `json:"baseline"`
	Procs    []vProc  `json:"procs"`
	// Natija: o'quvchi sessiyasida Decide true degan PID'lar.
	Kill []uint32 `json:"kill"`
}

func (d *vDecision) decide() {
	procs, baseline := vMap(d.Procs), map[uint32]bool{}
	for _, pid := range d.Baseline {
		baseline[pid] = true
	}
	allow := procguard.DefaultAllow(vProgramFiles, vSystemRoot, d.Trusted...)
	d.Kill = []uint32{}
	for _, p := range d.Procs {
		if procguard.Decide(procs[p.PID], vStudent, baseline, procs, allow) {
			d.Kill = append(d.Kill, p.PID)
		}
	}
}

const (
	vStudent      = uint32(2)
	vService      = uint32(400)
	vProgramFiles = `C:\Program Files`
	vSystemRoot   = `C:\Windows`
	vSys32        = `c:\windows\system32\`
	vChrome       = `c:\program files\google\chrome\application\chrome.exe`
	vCompanion    = `C:\Program Files\NetSchool\companion\NetSchool Companion.exe`
	vMesh         = `C:\Program Files\Mesh Agent\MeshAgent.exe`
)

func namedDecisions() []vDecision {
	p := func(pid, parent, session uint32, image string, created int64) vProc {
		return vProc{PID: pid, Parent: parent, Session: session, Image: image, Created: created}
	}
	student := func(pid, parent uint32, image string, created int64) vProc {
		return p(pid, parent, vStudent, image, created)
	}
	world := []vProc{
		p(4, 0, 0, "", 1), p(vService, 380, 0, `c:\program files\netschool\helper\netschool-helper.exe`, 3),
		student(600, 500, vSys32+"winlogon.exe", 10), student(700, 650, `c:\windows\explorer.exe`, 20),
		student(800, 700, vChrome, 30), student(801, 800, vChrome, 31),
	}
	base := []uint32{600, 700, 800, 801}
	with := func(name string, baseline []uint32, extra ...vProc) vDecision {
		return vDecision{Name: name, Trusted: []uint32{vService}, Baseline: append(slices.Clone(base), baseline...), Procs: append(slices.Clone(world), extra...)}
	}
	stale := student(1300, 700, `c:\users\student\evil.exe`, 100)
	stale.Stale = true
	staleParent := student(1310, 800, vChrome, 100)
	staleParent.Stale = true
	long := make([]vProc, 0, 70)
	parent := uint32(800)
	for i := range uint32(69) {
		long = append(long, student(3000+i, parent, vChrome, int64(100+i)))
		parent = 3000 + i
	}
	noTrust := with("netschool without a trusted pid", nil, student(1500, vService, vCompanion, 50))
	noTrust.Trusted = []uint32{}
	out := []vDecision{
		with("baseline descendants survive", nil, student(900, 800, vChrome, 100), student(901, 900, vChrome, 101)),
		with("task manager is killed", nil, student(910, 600, vSys32+"taskmgr.exe", 100), student(911, 800, vSys32+"taskmgr.exe", 100),
			student(912, 600, `C:\Windows\System32\TaskMgr.EXE`, 100), student(913, 910, vSys32+"cmd.exe", 101)),
		with("baseline task manager is killed", []uint32{1200}, student(1200, 600, `C:\Windows\System32\Taskmgr.exe`, 40)),
		with("child of explorer is killed", nil, student(920, 700, vSys32+"notepad.exe", 100), student(921, 920, vSys32+"cmd.exe", 101),
			student(940, 600, `c:\windows\explorer.exe`, 100), student(950, 12345, `c:\program files\app\app.exe`, 100),
			p(300, 4, 0, vSys32+"svchost.exe", 5), student(951, 300, `c:\program files\app\app.exe`, 100)),
		with("system images are allowed", nil, student(1000, 700, vSys32+"conhost.exe", 100), student(1001, 700, vSys32+"dwm.exe", 100),
			student(1002, 700, vSys32+"csrss.exe", 100), student(1003, 700, vSys32+"fontdrvhost.exe", 100), student(1004, 700, vSys32+"ctfmon.exe", 100),
			student(1005, 700, vSys32+"logonui.exe", 100), student(1006, 700, vSys32+"consent.exe", 100), student(1007, 700, vSys32+"werfault.exe", 100),
			student(1008, 700, vSys32+"systemsettingsbroker.exe", 100),
			student(1009, 700, `c:\windows\systemapps\microsoftwindows.client.cbs_cw5n1h2txyewy\textinputhost.exe`, 100),
			student(2000, 700, `C:\Program Files\NetSchoolEvil\x.exe`, 100), student(2001, 700, `C:\Program Files\Mesh AgentX\MeshAgent.exe`, 100),
			student(2002, 700, `C:\Users\student\Downloads\conhost.exe`, 100), student(2003, 700, vSys32+"conhost.exe.evil.exe", 100),
			student(2004, 700, `c:\windows\syswow64\dwm.exe`, 100), student(2005, 700, `C:\NetSchool\helper\netschool-helper.exe`, 100)),
		with("netschool images need a helper parent", []uint32{1520}, student(1500, vService, vCompanion, 50), student(1501, 1500, vCompanion, 51),
			student(1503, 1500, vCompanion, 100), student(1510, 700, vCompanion, 100), student(1520, 700, vCompanion, 40),
			student(1521, 1520, vCompanion, 100), student(1530, 1501, vCompanion, 100), student(1540, vService, vSys32+"cmd.exe", 60),
			student(1541, 1540, vCompanion, 100), student(1542, vService, vCompanion, 1)),
		noTrust,
		with("mesh images need a session zero mesh parent", []uint32{1620}, p(300, 4, 0, vSys32+"svchost.exe", 2), p(350, 300, 0, vMesh, 4),
			student(1600, 350, vMesh, 100), student(1601, 1600, vMesh, 101), student(1610, 700, vMesh, 100), student(1615, 300, vMesh, 100),
			student(1620, 700, vMesh, 40), student(1621, 1620, vMesh, 101)),
		with("shell hosts after the baseline are killed", nil, p(300, 4, 0, vSys32+"svchost.exe", 5), student(610, 600, vSys32+"userinit.exe", 100),
			student(1700, 300, vSys32+"dllhost.exe", 101), student(1701, 300, vSys32+"taskhostw.exe", 101),
			student(1702, 300, vSys32+"RuntimeBroker.exe", 101), student(1703, 600, vSys32+"userinit.exe", 101),
			student(1704, 610, `c:\windows\explorer.exe`, 101)),
		with("other sessions are ignored", nil, p(960, 700, 0, vSys32+"taskmgr.exe", 100), p(961, 700, 1, vSys32+"taskmgr.exe", 100),
			p(963, 700, 3, vSys32+"taskmgr.exe", 100)),
		with("pid reuse is not trusted", nil, student(970, 800, vChrome, 25), student(971, 800, vChrome, 0)),
		with("cycles terminate", nil, student(980, 981, `c:\program files\a.exe`, 100), student(981, 980, `c:\program files\b.exe`, 100),
			student(982, 982, `c:\program files\c.exe`, 100)),
		with("unknown image", []uint32{602}, student(990, 800, "", 100), student(602, 500, "", 10)),
		with("system pids are never killed", nil, student(0, 0, `c:\program files\x.exe`, 100), student(4, 0, `c:\program files\x.exe`, 100)),
		with("long chain is killed", nil, long...),
		with("baseline shell child is killed", []uint32{1100}, student(1100, 700, vSys32+"cmd.exe", 40), student(1101, 1100, vSys32+"notepad.exe", 100)),
		with("spoofed baseline parent is killed", nil, student(1110, 800, `c:\users\student\downloads\evil.exe`, 100)),
		with("same image chain", nil, student(1120, 800, vChrome, 100), student(1121, 1120, `C:\Program Files\Google\Chrome\Application\chrome.exe`, 101),
			student(1130, 800, vSys32+"cmd.exe", 100), student(1131, 1130, vChrome, 101), student(1140, 700, vSys32+"werfault.exe", 100),
			student(1141, 1140, vSys32+"cmd.exe", 101)),
		with("stale is skipped and not trusted", nil, stale, staleParent, student(1311, 1310, vChrome, 101)),
	}
	for i := range out {
		out[i].decide()
	}
	return out
}

// randomDecisions tasodifiy jarayon daraxtlari: Decide bilan .NET porti har qoidada bir xil javob berishi kerak.
func randomDecisions() []vDecision {
	images := []string{
		vCompanion, `c:\program files\netschool\helper\netschool-helper.exe`, `C:\Program Files\NetSchoolEvil\x.exe`, vMesh,
		vSys32 + "cmd.exe", vSys32 + "conhost.exe", `C:\Windows\System32\Taskmgr.exe`, `\\?\C:\Windows\explorer.exe`, vChrome,
		`C:/Program Files/Google/Chrome/Application/chrome.exe`, "",
	}
	r := rand.New(rand.NewPCG(13, 2026))
	out := make([]vDecision, 100)
	for i := range out {
		d := vDecision{Trusted: []uint32{vService}, Baseline: []uint32{}}
		d.Procs = []vProc{{PID: vService, Parent: 4, Image: images[1], Created: int64(1 + r.IntN(3))}, {PID: 4, Created: 1}}
		count := 6 + r.IntN(10)
		for j := range count {
			proc := vProc{PID: uint32(100 + j), Session: vStudent, Image: images[r.IntN(len(images))], Created: int64(r.IntN(20))}
			switch {
			case r.IntN(10) == 0:
				proc.Parent = 9999
			case r.IntN(4) == 0:
				proc.Parent = vService
			default:
				parent := d.Procs[r.IntN(len(d.Procs))]
				proc.Parent = parent.PID
				if r.IntN(2) == 0 {
					proc.Image = parent.Image
				}
			}
			if r.IntN(8) == 0 {
				proc.Session = 0
			}
			proc.Stale = r.IntN(12) == 0
			if r.IntN(3) == 0 {
				d.Baseline = append(d.Baseline, proc.PID)
			}
			d.Procs = append(d.Procs, proc)
		}
		d.decide()
		out[i] = d
	}
	return out
}

type vBaseline struct {
	Before []vProc  `json:"before"`
	After  []vProc  `json:"after"`
	Live   []uint32 `json:"live"`
}

func baselineVectors() []vBaseline {
	r := rand.New(rand.NewPCG(14, 2026))
	out := make([]vBaseline, 100)
	for i := range out {
		var v vBaseline
		for j := range 8 {
			p := vProc{PID: uint32(100 + j), Session: vStudent, Image: []string{vChrome, vCompanion, ""}[r.IntN(3)], Created: int64(r.IntN(5)), Stale: r.IntN(8) == 0}
			if r.IntN(6) == 0 {
				p.Session = 0
			}
			v.Before = append(v.Before, p)
			q := p
			q.Stale = false
			switch r.IntN(8) {
			case 0:
				continue
			case 1:
				q.Created++
			case 2:
				q.Image = vMesh
			case 3:
				q.Session = 3
			}
			v.After = append(v.After, q)
		}
		live := procguard.NewBaseline(vMap(v.Before), vStudent).Live(vMap(v.After))
		v.Live = []uint32{}
		for _, p := range v.Before {
			if live[p.PID] {
				v.Live = append(v.Live, p.PID)
			}
		}
		out[i] = v
	}
	return out
}

type vAllow struct {
	ProgramFiles string   `json:"programFiles"`
	SystemRoot   string   `json:"systemRoot"`
	NetSchoolDir string   `json:"netSchoolDir"`
	MeshDir      string   `json:"meshDir"`
	Images       []string `json:"images"`
	Kill         []string `json:"kill"`
}

func allowVectors() []vAllow {
	out := []vAllow{}
	for _, in := range [][2]string{{vProgramFiles + `\`, `\\?\C:\Windows`}, {vProgramFiles, vSystemRoot}, {"", ""}, {`D:\PF`, ""}} {
		a := procguard.DefaultAllow(in[0], in[1])
		out = append(out, vAllow{ProgramFiles: in[0], SystemRoot: in[1], NetSchoolDir: a.NetSchoolDir, MeshDir: a.MeshDir,
			Images: append([]string{}, a.Images...), Kill: append([]string{}, a.Kill...)})
	}
	return out
}

func normalizeVectors() [][2]string {
	out := [][2]string{}
	for _, in := range []string{`C:\Windows\System32\X.exe`, `\\?\C:\Windows\X.exe`, `\\?\UNC\server\share\x.exe`, `\\?\unc\S\x.exe`,
		`C:/Program Files/NetSchool/a`, "", `\\server\share\Y.EXE`, `C:\Users\O'quvchi\ФАЙЛ.exe`} {
		out = append(out, [2]string{in, procguard.Normalize(in)})
	}
	return out
}

// --- Ctrl+Alt+Del guard'i ---

type vBackend struct {
	available            bool
	reason               string
	blockErr, unblockErr error
	calls                []string
}

func (b *vBackend) Available() (bool, string) {
	b.calls = append(b.calls, "available")
	return b.available, b.reason
}
func (b *vBackend) Block(context.Context) error {
	b.calls = append(b.calls, "block")
	return b.blockErr
}
func (b *vBackend) Unblock(context.Context) error {
	b.calls = append(b.calls, "unblock")
	return b.unblockErr
}

type vCadStep struct {
	// lock | unlock | start | probe | retry | restart (yangi jarayon, jurnal qoladi).
	Op           string `json:"op"`
	Available    bool   `json:"available"`
	Why          string `json:"why,omitempty"`
	BlockFails   bool   `json:"blockFails,omitempty"`
	UnblockFails bool   `json:"unblockFails,omitempty"`
	// Write amaldan oldin jurnal faylining mazmuni almashtiriladi (buzilgan jurnal).
	Write *string `json:"write,omitempty"`
	// Natija.
	State   string   `json:"state"`
	Reason  string   `json:"reason"`
	Calls   []string `json:"calls"`
	Journal *string  `json:"journal"`
}

type vCad struct {
	Name  string     `json:"name"`
	Steps []vCadStep `json:"steps"`
}

func cadVectors(t *testing.T) []vCad {
	ready := func(op string) vCadStep { return vCadStep{Op: op, Available: true} }
	edition := func(op string) vCadStep { return vCadStep{Op: op, Why: cad.ReasonEdition} }
	probeError := func(op string) vCadStep { return vCadStep{Op: op, Why: "WMI tayyor emas"} }
	failing := func(s vCadStep) vCadStep { s.UnblockFails = true; return s }
	blockFails := ready("lock")
	blockFails.BlockFails = true
	corrupt := func(text string) vCadStep { s := ready("start"); s.Write = &text; return s }
	noReason := vCadStep{Op: "lock"}
	scenarios := []vCad{
		{Name: "edition without keyboard filter", Steps: []vCadStep{edition("lock"), edition("lock"), edition("unlock"), edition("probe")}},
		{Name: "block then unblock", Steps: []vCadStep{ready("lock"), ready("lock"), ready("unlock"), ready("unlock"), ready("lock")}},
		{Name: "start disables a leftover filter", Steps: []vCadStep{ready("lock"), ready("restart"), ready("start"), ready("start")}},
		{Name: "start without a journal does nothing", Steps: []vCadStep{ready("start"), ready("retry")}},
		{Name: "start keeps the block of this process", Steps: []vCadStep{ready("lock"), ready("start"), ready("retry"), ready("probe")}},
		{Name: "failed start is retried", Steps: []vCadStep{ready("lock"), ready("restart"), failing(ready("start")), failing(ready("retry")), ready("retry"), ready("retry")}},
		{Name: "leftover journal is dropped on a definitive edition", Steps: []vCadStep{ready("lock"), edition("restart"), failing(edition("start")), edition("retry"), edition("lock"), edition("unlock")}},
		{Name: "leftover journal survives a probe error", Steps: []vCadStep{ready("lock"), probeError("restart"), probeError("start")}},
		{Name: "corrupt journal counts as blocked", Steps: []vCadStep{corrupt("bu json emas"), corrupt(`{"state":"maybe"}`), corrupt(`{"state":"blocked"} {}`), corrupt("")}},
		{Name: "failed block is retried", Steps: []vCadStep{blockFails, ready("lock"), ready("unlock")}},
		{Name: "failed block is cleaned up on unlock", Steps: []vCadStep{blockFails, ready("unlock")}},
		{Name: "failed unblock is reapplied by the next lock", Steps: []vCadStep{ready("lock"), failing(ready("unlock")), ready("lock"), ready("unlock")}},
		{Name: "probe error is retried", Steps: []vCadStep{probeError("lock"), ready("lock")}},
		{Name: "probe without a reason is a failure", Steps: []vCadStep{noReason}},
		{Name: "unlock after a probe failure is off", Steps: []vCadStep{probeError("lock"), probeError("unlock")}},
		{Name: "probe keeps off on error", Steps: []vCadStep{probeError("probe"), ready("probe"), edition("probe")}},
		{Name: "lock over a leftover journal does not unblock first", Steps: []vCadStep{ready("lock"), ready("restart"), ready("lock")}},
	}
	r := rand.New(rand.NewPCG(15, 2026))
	for range 60 {
		var sc vCad
		sc.Name = "random"
		for range 8 {
			op := []string{"lock", "lock", "unlock", "unlock", "start", "probe", "retry", "restart"}[r.IntN(8)]
			s := vCadStep{Op: op, Available: r.IntN(3) > 0, BlockFails: r.IntN(4) == 0, UnblockFails: r.IntN(4) == 0}
			if !s.Available {
				s.Why = []string{cad.ReasonEdition, "WMI tayyor emas"}[r.IntN(2)]
			}
			sc.Steps = append(sc.Steps, s)
		}
		scenarios = append(scenarios, sc)
	}
	for i := range scenarios {
		path := filepath.Join(t.TempDir(), "cad-journal.json")
		backend := &vBackend{}
		guard := cad.NewGuard(backend, path)
		for j := range scenarios[i].Steps {
			s := &scenarios[i].Steps[j]
			backend.available, backend.reason, backend.blockErr, backend.unblockErr, backend.calls = s.Available, s.Why, nil, nil, []string{}
			if s.BlockFails {
				backend.blockErr = errors.New("boom")
			}
			if s.UnblockFails {
				backend.unblockErr = errors.New("boom")
			}
			if s.Write != nil {
				if err := os.WriteFile(path, []byte(*s.Write), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			switch s.Op {
			case "lock", "unlock":
				guard.Set(context.Background(), s.Op == "lock")
			case "start":
				guard.Start(context.Background())
			case "probe":
				guard.Probe()
			case "retry":
				guard.Retry(context.Background())
			case "restart":
				guard = cad.NewGuard(backend, path)
			}
			s.State, s.Reason, s.Calls = guard.State(), guard.Reason(), backend.calls
			if raw, err := os.ReadFile(path); err == nil {
				text := string(raw)
				s.Journal = &text
			}
		}
	}
	return scenarios
}

// cadJournal haqiqiy Guard yozgan cad-journal.json.
func cadJournal(t *testing.T, dir string) []byte {
	path := filepath.Join(dir, "cad-journal.json")
	cad.NewGuard(&vBackend{available: true}, path).Set(context.Background(), true)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var probe map[string]string
	if err := json.Unmarshal(raw, &probe); err != nil {
		t.Fatal(err)
	}
	return raw
}
