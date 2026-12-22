// Package power markaziy quvvat boshqaruvi (apps/api/src/modules/power) va boshqa ommaviy amallar (dastur, hisob, taqiq
// istisnosi) ishlatadigan ko‘lam qoidalari. Bu faylda domen qoidalari: packages/domain/src/power.ts ning aynan nusxasi.
package power

import (
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // konteyner obrazida /usr/share/zoneinfo bo‘lmasa ham vaqt zonalari ishlaydi
)

const (
	WaveSize     = 50
	WaveInterval = 5 * time.Second
	// SendGiveUp MeshCentral uzilgan bo‘lsa yuborilmagan target shuncha kutadi, keyin `failed: upstream_unavailable`.
	SendGiveUp = 600 * time.Second
	// MissedGrace vaqtidan shuncha kechikkan amal yoki jadval bajarilmaydi (`missed`).
	MissedGrace = 600 * time.Second
	maxLead     = 30 * 24 * time.Hour
	// ForceAfter yumshoq o‘chirish/qayta yuklash natija bermasa majburiy buyruq.
	ForceAfter = 60 * time.Second
)

var outcomeDeadline = map[string]time.Duration{
	"shutdown": 180 * time.Second, "sleep": 180 * time.Second, "reboot": 600 * time.Second, "wake": 300 * time.Second,
}

var (
	types          = []string{"shutdown", "reboot", "sleep", "wake"}
	TargetStatuses = []string{"pending", "sent", "succeeded", "failed", "unknown", "cancelled"}
)

// ValidType contracts `powerActionTypeSchema`.
func ValidType(t string) bool { return slices.Contains(types, t) }

// Observation MeshCentral kuzatuvi; nil — node ro‘yxatda yo‘q (ma’lumot yo‘q).
type Observation struct {
	AgentOnline bool   `json:"agentOnline"`
	PowerState  string `json:"powerState"`
}

// Judge `judgePowerTarget`: kuzatuvdan natija ("sent", "succeeded" yoki "unknown") va offline ko‘ringan vaqt.
func Judge(kind string, sentAt time.Time, offlineSeenAt *time.Time, o *Observation, now time.Time) (string, *time.Time) {
	if o != nil {
		switch {
		case kind == "shutdown" && (!o.AgentOnline || o.PowerState == "off"),
			kind == "sleep" && (!o.AgentOnline || o.PowerState == "sleep"),
			kind == "wake" && o.AgentOnline:
			return "succeeded", offlineSeenAt
		case kind == "reboot" && !o.AgentOnline:
			if offlineSeenAt == nil {
				offlineSeenAt = &now
			}
		case kind == "reboot" && offlineSeenAt != nil:
			return "succeeded", offlineSeenAt
		}
	}
	if now.Sub(sentAt) >= outcomeDeadline[kind] {
		return "unknown", offlineSeenAt
	}
	return "sent", offlineSeenAt
}

// ShouldForce `shouldForcePowerTarget`: 60 s dan keyin ham onlayn bo‘lsa bir marta majburiy buyruq.
func ShouldForce(kind string, sentAt time.Time, offlineSeenAt, forcedAt *time.Time, o *Observation, now time.Time) bool {
	if kind != "shutdown" && kind != "reboot" {
		return false
	}
	if forcedAt != nil || now.Sub(sentAt) < ForceAfter || o == nil || !o.AgentOnline || o.PowerState == "off" {
		return false
	}
	return kind == "shutdown" || offlineSeenAt == nil
}

var windowsRE = regexp.MustCompile(`(?i)windows`)

// Platform `powerPlatform`: majburiy buyruq oilasi ("windows" yoki "posix"); OS noma’lum bo‘lsa "" (majburiy bosqich yo‘q).
func Platform(os *string) string {
	switch {
	case os == nil || strings.TrimSpace(*os) == "":
		return ""
	case windowsRE.MatchString(*os):
		return "windows"
	}
	return "posix"
}

var offsetRE = regexp.MustCompile(`^([+-])([01]\d|2[0-3])(?::?([0-5]\d))?$`)

// LoadZone `new Intl.DateTimeFormat('en-US', { timeZone })` qabul qiladigan nom: IANA nomi (registrga qaramay) yoki
// `+HH`, `+HHMM`, `+HH:MM`.
// shortcut: ICU’ning eski taxalluslari (PST, IST, ACT, SystemV/…) tzdata’da yo‘q va rad etiladi; "of"/"au"/"es" kabi kichik
// bo‘lakli nomlar (America/Port_of_Spain) faqat to‘g‘ri registrda o‘tadi. Panel kanonik IANA nomini yuboradi.
func LoadZone(name string) (*time.Location, bool) {
	if m := offsetRE.FindStringSubmatch(name); m != nil {
		hours, _ := strconv.Atoi(m[2])
		minutes, _ := strconv.Atoi(m[3])
		seconds := hours*3600 + minutes*60
		if m[1] == "-" {
			seconds = -seconds
		}
		return time.FixedZone(name, seconds), true
	}
	for _, candidate := range []string{name, strings.ToUpper(name), titleCase(name)} {
		switch lower := strings.ToLower(candidate); {
		// Go qabul qiladigan, ICU rad etadigan nomlar.
		case lower == "" || lower == "local" || lower == "localtime" || lower == "factory" || lower == "posixrules" ||
			strings.HasPrefix(lower, "posix/") || strings.HasPrefix(lower, "right/"):
			return nil, false
		}
		if loc, err := time.LoadLocation(candidate); err == nil {
			return loc, true
		}
	}
	return nil, false
}

// titleCase "america/new_york" → "America/New_York".
func titleCase(name string) string {
	out := []byte(strings.ToLower(name))
	start := true
	for i, c := range out {
		if start && c >= 'a' && c <= 'z' {
			out[i] = c - 'a' + 'A'
		}
		start = c == '/' || c == '_' || c == '-'
	}
	return string(out)
}

// Rule haftalik jadval: DaysOfWeek 1 = dushanba … 7 = yakshanba, TimeOfDay "HH:MM".
type Rule struct {
	DaysOfWeek []int  `json:"daysOfWeek"`
	TimeOfDay  string `json:"timeOfDay"`
	Timezone   string `json:"timezone"`
}

// offsetAt mintaqaning shu lahzadagi UTC offseti.
func offsetAt(loc *time.Location, t time.Time) time.Duration {
	_, seconds := t.In(loc).Zone()
	return time.Duration(seconds) * time.Second
}

// wallToUTC mahalliy devor vaqtini (UTC deb yozilgan) lahzaga aylantiradi; DST oralig‘ida (mavjud bo‘lmagan vaqt) oldinga
// suriladi. time.Date ishlatilmaydi: uning DST tanlovi JS algoritmidan farq qiladi.
func wallToUTC(loc *time.Location, wall time.Time) time.Time {
	o1 := offsetAt(loc, wall)
	t1 := wall.Add(-o1)
	o2 := offsetAt(loc, t1)
	if o1 == o2 {
		return t1
	}
	t2 := wall.Add(-o2)
	back := t2.In(loc)
	if back.Hour() == wall.Hour() && back.Minute() == wall.Minute() {
		return t2
	}
	if t1.After(t2) {
		return t1
	}
	return t2
}

// NextOccurrence `nextOccurrence`: after dan qat’iy keyingi, mahalliy hafta kuni rule’da va mahalliy vaqti TimeOfDay bo‘lgan lahza.
func NextOccurrence(rule Rule, after time.Time) (time.Time, error) {
	loc, ok := LoadZone(rule.Timezone)
	if !ok {
		return time.Time{}, errors.New("power: unknown timezone")
	}
	hh, mm, _ := strings.Cut(rule.TimeOfDay, ":")
	hour, err := strconv.Atoi(hh)
	if err != nil {
		return time.Time{}, err
	}
	minute, err := strconv.Atoi(mm)
	if err != nil {
		return time.Time{}, err
	}
	start := after.In(loc)
	for i := range 9 {
		day := time.Date(start.Year(), start.Month(), start.Day()+i, 0, 0, 0, 0, time.UTC)
		weekday := (int(start.Weekday())+6+i)%7 + 1 // dushanba = 1
		if !slices.Contains(rule.DaysOfWeek, weekday) {
			continue
		}
		at := wallToUTC(loc, day.Add(time.Duration(hour)*time.Hour+time.Duration(minute)*time.Minute))
		if at.After(after) {
			return at.UTC(), nil
		}
	}
	return time.Time{}, errors.New("power: no occurrence within 8 days")
}
