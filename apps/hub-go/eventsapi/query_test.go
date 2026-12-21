package eventsapi

import "testing"

// `querySchema` (events.controller.ts): roomId matn, after 1–18 raqam (Number()), wait 0–25 butun, takroriy kalit massiv.
func TestQuery(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	for _, tc := range []struct {
		raw   string
		ok    bool
		room  string
		after *float64
		wait  int
	}{
		{"roomId=r", true, "r", nil, 0},
		{"roomId=r&after=007&wait=25", true, "r", f(7), 25},
		{"roomId=r&after=123456789012345678", true, "r", f(123456789012345678), 0},
		{"roomId=r&wait=", true, "r", nil, 0},
		{"roomId=r&wait=%205", true, "r", nil, 5},
		{"roomId=r&wait=1e1", true, "r", nil, 10},
		{"roomId=r&x=1&x=2", true, "r", nil, 0},
		{"", false, "", nil, 0},
		{"roomId=a&roomId=b", false, "", nil, 0},
		{"roomId=r&after=not-a-number", false, "", nil, 0},
		{"roomId=r&after=1234567890123456789", false, "", nil, 0},
		{"roomId=r&after=-1", false, "", nil, 0},
		{"roomId=r&after=1&after=2", false, "", nil, 0},
		{"roomId=r&wait=26", false, "", nil, 0},
		{"roomId=r&wait=-1", false, "", nil, 0},
		{"roomId=r&wait=1.5", false, "", nil, 0},
		{"roomId=r&wait=abc", false, "", nil, 0},
		{"roomId=r&wait=1&wait=2", false, "", nil, 0},
	} {
		room, after, wait, ok := query(tc.raw)
		if ok != tc.ok || ok && (room != tc.room || wait != tc.wait || (after == nil) != (tc.after == nil) || after != nil && *after != *tc.after) {
			t.Errorf("%q: %v %v %v %v", tc.raw, room, after, wait, ok)
		}
	}
}
