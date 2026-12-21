package access

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

type vecAssignment struct {
	Role           string  `json:"role"`
	OrganizationID string  `json:"organizationId"`
	SiteID         *string `json:"siteId"`
}

type vecActor struct {
	UserID         string          `json:"userId"`
	OrganizationID string          `json:"organizationId"`
	Assignments    []vecAssignment `json:"assignments"`
	RoomIDs        []string        `json:"roomIds"`
}

type vecTarget struct {
	OrganizationID string         `json:"organizationId"`
	SiteID         *string        `json:"siteId"`
	RoomID         string         `json:"roomId"`
	OwnerUserID    string         `json:"ownerUserId"`
	Role           *vecAssignment `json:"role"`
}

func (a vecAssignment) assignment() Assignment {
	return Assignment{Role: a.Role, OrganizationID: a.OrganizationID, SiteID: a.SiteID}
}

type vectors struct {
	Actions []string
	Roles   []string
	Actors  map[string]vecActor
	Targets []struct {
		Name   string
		Target vecTarget
	}
	Decisions map[string]map[string]string
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/migration/authorize-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TS authorize() bilan har bir action, aktor va nishon bo‘yicha bir xil qaror.
func TestAuthorizeVectors(t *testing.T) {
	v := loadVectors(t)
	if !slices.Equal(v.Actions, Actions) {
		t.Fatalf("Actions TS bilan mos emas:\n go %v\n ts %v", Actions, v.Actions)
	}
	if !slices.Equal(v.Roles, Roles) {
		t.Fatalf("Roles TS bilan mos emas: go %v ts %v", Roles, v.Roles)
	}
	checked := 0
	for _, action := range v.Actions {
		if len(v.Decisions[action]) != len(v.Actors) {
			t.Fatalf("%s: %d aktor uchun qaror bor, %d kerak", action, len(v.Decisions[action]), len(v.Actors))
		}
		for name, who := range v.Actors {
			want := v.Decisions[action][name]
			if len(want) != len(v.Targets) {
				t.Fatalf("%s/%s: %d qaror, %d nishon", action, name, len(want), len(v.Targets))
			}
			actor := Actor{UserID: who.UserID, OrganizationID: who.OrganizationID, RoomIDs: who.RoomIDs}
			for _, a := range who.Assignments {
				actor.Assignments = append(actor.Assignments, a.assignment())
			}
			for i, tc := range v.Targets {
				target := Target{OrganizationID: tc.Target.OrganizationID, SiteID: tc.Target.SiteID,
					RoomID: tc.Target.RoomID, OwnerUserID: tc.Target.OwnerUserID}
				if tc.Target.Role != nil {
					r := tc.Target.Role.assignment()
					target.Role = &r
				}
				if got := Authorize(actor, action, target); got != (want[i] == '1') {
					t.Errorf("%s / %s / %s: go %v, ts %c", action, name, tc.Name, got, want[i])
				}
				checked++
			}
		}
	}
	if checked < 1000 {
		t.Fatalf("faqat %d vektor tekshirildi", checked)
	}
}

// TS turi bunday actionni yaratib bo‘lmaydi; Go da yozuv xatosi org adminga ham ruxsat bermasligi kerak.
func TestAuthorizeUnknownAction(t *testing.T) {
	admin := Actor{UserID: "u", OrganizationID: "o", Assignments: []Assignment{{Role: "school_admin", OrganizationID: "o"}}}
	if Authorize(admin, "lessn.start", Target{OrganizationID: "o"}) {
		t.Fatal("noma’lum action ruxsat oldi")
	}
}
