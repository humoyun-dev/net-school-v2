package service

// Task 16 (.NET) uchun Go yozgan dasturlar va hisoblar jurnali namunalari.

import (
	"path/filepath"
	"testing"

	"github.com/humoyun-dev/net-school/native/helper/internal/accounts"
	"github.com/humoyun-dev/net-school/native/helper/internal/hub"
	"github.com/humoyun-dev/net-school/native/helper/internal/software"
)

// vDutySAM ikkita lokal admin: sidA (kirill nomli, Go JSON'da `<` qochiriladi) va sidB.
type vDutySAM struct{ accounts.System }

const vDutyName = "Ўқувчи <1>"

func (vDutySAM) member(sid, name string) hub.AdminMember {
	return hub.AdminMember{SID: sid, Name: name, Kind: accounts.KindLocal, Enabled: true}
}

func (v vDutySAM) Admins() ([]hub.AdminMember, error) {
	return []hub.AdminMember{v.member(sidA, vDutyName), v.member(sidB, "teacher")}, nil
}

func (v vDutySAM) Lookup(name string) (hub.AdminMember, bool, error) {
	sid := map[string]string{vDutyName: sidA, "teacher": sidB}[name]
	return v.member(sid, name), sid != "", nil
}

func (vDutySAM) AddUser(string) error     { return nil }
func (vDutySAM) RemoveAdmin(string) error { return nil }

func dutySamples(t *testing.T, dir string, out map[string][]byte, read func(string) []byte) {
	const first, second = "0b6c1f3e-5a2d-4c8b-9e1f-2a3b4c5d6e7f", "1c7d2a4f-6b3e-4d9c-8f20-3b4c5d6e7f80"
	sw, err := software.OpenJournal(filepath.Join(dir, "software-journal.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []func() error{
		func() error { return sw.Add(first, software.Result{Outcome: software.Done, RebootRequired: true}) },
		func() error { return sw.Add(second, software.Result{Outcome: software.Failed, Code: "msi_1603"}) },
		func() error { return sw.MarkReported(first) },
	} {
		if err := step(); err != nil {
			t.Fatal(err)
		}
	}
	for name, action := range map[string]hub.AccountAction{
		"accounts-journal.json": {ID: first, Type: hub.AccountDemote, Accounts: []string{vDutyName, "nobody"}},
		// Hech kim o'tkazilmagan: Go nil ro'yxatni `null` yozadi.
		"accounts-journal-empty.json": {ID: second, Type: hub.AccountDemote, Accounts: []string{"nobody"}},
	} {
		j, err := accounts.OpenJournal(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		accounts.Execute(vDutySAM{}, j, action, "")
		out[name] = read(name)
	}
	out["software-journal.json"] = read("software-journal.json")
}
