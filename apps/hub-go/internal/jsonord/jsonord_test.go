package jsonord

import (
	"strings"
	"testing"
)

func roundTrip(t *testing.T, in string) string {
	t.Helper()
	v, err := Parse([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	out, err := Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// jsonb matni (probellar bilan) JSON.parse + JSON.stringify kabi ixcham bo‘ladi, kalit tartibi saqlanadi.
func TestRoundTripLikeJS(t *testing.T) {
	cases := map[string]string{
		`{"b": 1, "a": [1, 2.50, 1e3, true, null], "c": {"z": "x", "y": "<&>\u2028é\t"}}`: "{\"b\":1,\"a\":[1,2.5,1000,true,null],\"c\":{\"z\":\"x\",\"y\":\"<&>\\u2028é\\t\"}}",
		// Butun son kalitlar JS obyektida avval, o‘sish tartibida.
		`{"b": 1, "10": 2, "2": 3, "01": 4, "a": 5}`: `{"2":3,"10":2,"b":1,"01":4,"a":5}`,
		`1e21`:                           `1e+21`,
		`1e-7`:                           `1e-7`,
		`123456789012345678901234567890`: `1.2345678901234568e+29`,
		`"\u0001\b\f"`:                   `"\u0001\b\f"`,
		`[]`:                             `[]`,
		`{}`:                             `{}`,
	}
	for in, want := range cases {
		// U+2028 bu yerda escape bo‘lib qoladi: httpx.SendJSON uni JSON.stringify kabi xom belgiga almashtiradi.
		got := roundTrip(t, in)
		if got != want {
			t.Errorf("%s:\n got  %s\n want %s", in, got, want)
		}
	}
}

func TestObjEditing(t *testing.T) {
	v, _ := Parse([]byte(`{"state":"available","reason":"x","enforcement":"soft"}`))
	o := v.(*Obj)
	o.Delete("reason")
	o.Set("enforcement", "hard") // mavjud kalit joyida qoladi
	o.Set("reason", "helper_missing")
	out, _ := Marshal(o)
	if string(out) != `{"state":"available","enforcement":"hard","reason":"helper_missing"}` {
		t.Fatal(string(out))
	}
	if o.Len() != 3 || o.Get("state") != "available" || o.Get("nope") != nil {
		t.Fatal("Len/Get")
	}
	if _, err := Parse([]byte(`{"a":1} x`)); err == nil {
		t.Fatal("ortiqcha matn rad etilishi kerak")
	}
}

// Chuqur ichma-ich kiritma stekni to‘ldirib jarayonni o‘ldirmaydi (recover ham tuta olmaydi): oddiy xato qaytadi.
func TestParseRejectsDeepNesting(t *testing.T) {
	for _, c := range []struct{ name, text string }{
		{"massiv", strings.Repeat("[", 20_000) + strings.Repeat("]", 20_000)},
		{"obyekt", strings.Repeat(`{"a":`, 20_000) + "1" + strings.Repeat("}", 20_000)},
		{"yopilmagan 8 MiB", strings.Repeat("[", 8<<20)},
	} {
		if _, err := Parse([]byte(c.text)); err == nil {
			t.Errorf("%s: xato kutilgan", c.name)
		}
	}
}
