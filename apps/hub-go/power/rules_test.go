package power

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// Vektorlar packages/domain/src/power.ts natijasi; TS tomoni apps/api/test/migration/power-vectors.test.ts da tekshiriladi.
type vectors struct {
	Judge []struct {
		Type          string       `json:"type"`
		SentAt        int64        `json:"sentAt"`
		OfflineSeenAt *int64       `json:"offlineSeenAt"`
		Observation   *Observation `json:"observation"`
		Now           int64        `json:"now"`
		Want          struct {
			Status        string `json:"status"`
			OfflineSeenAt *int64 `json:"offlineSeenAt"`
		} `json:"want"`
	} `json:"judge"`
	Force []struct {
		Type          string       `json:"type"`
		SentAt        int64        `json:"sentAt"`
		OfflineSeenAt *int64       `json:"offlineSeenAt"`
		ForcedAt      *int64       `json:"forcedAt"`
		Observation   *Observation `json:"observation"`
		Now           int64        `json:"now"`
		Want          bool         `json:"want"`
	} `json:"force"`
	Platform []struct {
		OS   *string `json:"os"`
		Want *string `json:"want"`
	} `json:"platform"`
	Timezones []struct {
		TZ    string `json:"tz"`
		Valid bool   `json:"valid"`
	} `json:"timezones"`
	Next []struct {
		DaysOfWeek []int  `json:"daysOfWeek"`
		TimeOfDay  string `json:"timeOfDay"`
		Timezone   string `json:"timezone"`
		After      string `json:"after"`
		At         string `json:"at"`
	} `json:"next"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../../tests/migration/power-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func at(ms int64) time.Time { return time.UnixMilli(ms).UTC() }

func ptr(ms *int64) *time.Time {
	if ms == nil {
		return nil
	}
	t := at(*ms)
	return &t
}

func TestRuleVectors(t *testing.T) {
	v := loadVectors(t)
	if len(v.Judge) < 10 || len(v.Force) < 10 || len(v.Platform) < 5 || len(v.Timezones) < 20 || len(v.Next) < 10 {
		t.Fatal("vektorlar to‘liq emas")
	}
	for i, c := range v.Judge {
		status, seen := Judge(c.Type, at(c.SentAt), ptr(c.OfflineSeenAt), c.Observation, at(c.Now))
		var got *int64
		if seen != nil {
			ms := seen.UnixMilli()
			got = &ms
		}
		if status != c.Want.Status || (got == nil) != (c.Want.OfflineSeenAt == nil) || got != nil && *got != *c.Want.OfflineSeenAt {
			t.Errorf("judge[%d] %s: %s %v, kutilgan %+v", i, c.Type, status, got, c.Want)
		}
	}
	for i, c := range v.Force {
		if got := ShouldForce(c.Type, at(c.SentAt), ptr(c.OfflineSeenAt), ptr(c.ForcedAt), c.Observation, at(c.Now)); got != c.Want {
			t.Errorf("force[%d] %s: %v", i, c.Type, got)
		}
	}
	for i, c := range v.Platform {
		want := ""
		if c.Want != nil {
			want = *c.Want
		}
		if got := Platform(c.OS); got != want {
			t.Errorf("platform[%d]: %q, kutilgan %q", i, got, want)
		}
	}
	for _, c := range v.Timezones {
		if _, ok := LoadZone(c.TZ); ok != c.Valid {
			t.Errorf("timezone %q: %v, kutilgan %v", c.TZ, ok, c.Valid)
		}
	}
	for i, c := range v.Next {
		after, err := time.Parse(time.RFC3339Nano, c.After)
		if err != nil {
			t.Fatal(err)
		}
		got, err := NextOccurrence(Rule{DaysOfWeek: c.DaysOfWeek, TimeOfDay: c.TimeOfDay, Timezone: c.Timezone}, after)
		if err != nil || got.UTC().Format("2006-01-02T15:04:05.000Z") != c.At {
			t.Errorf("next[%d] %s %s after %s: %v %v, kutilgan %s", i, c.Timezone, c.TimeOfDay, c.After, got.UTC(), err, c.At)
		}
	}
}

// tests/migration/zone-offsets.json: NestJS (Node Intl) qabul qiladigan har bir nom va uning offsetlari (gen-zones.mjs).
func TestEveryNodeZoneResolvesWithNodeOffsets(t *testing.T) {
	raw, err := os.ReadFile("../../../tests/migration/zone-offsets.json")
	if err != nil {
		t.Fatal(err)
	}
	var want map[string][]int
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	if len(want) < 600 {
		t.Fatalf("nomlar kam: %d", len(want))
	}
	var instants []time.Time
	for _, day := range []string{"2025-01-15", "2025-03-20", "2025-04-28", "2025-07-15", "2025-10-29", "2025-12-15"} {
		at, err := time.Parse(time.RFC3339, day+"T12:00:00Z")
		if err != nil {
			t.Fatal(err)
		}
		instants = append(instants, at)
	}
	for name, offsets := range want {
		for _, spelled := range []string{name, strings.ToLower(name), strings.ToUpper(name)} {
			loc, ok := LoadZone(spelled)
			if !ok {
				t.Errorf("%q: yuklanmadi", spelled)
				continue
			}
			for i, at := range instants {
				if got := int(offsetAt(loc, at) / time.Minute); got != offsets[i] {
					t.Errorf("%q %s: %d, Node %d", spelled, at.Format(time.DateOnly), got, offsets[i])
					break
				}
			}
		}
	}
}
