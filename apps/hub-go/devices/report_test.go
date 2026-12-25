package devices

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/humoyun-dev/net-school/apps/hub-go/internal/jsonord"
)

func TestParseReportStripsAndRejects(t *testing.T) {
	ok := `{"protocolVersion":1.0,"os":"windows","architecture":"x64","desktopSession":null,"extra":1,
		"capabilities":{"classroom.sas_block":{"state":"available","enforcement":"hard","reason":"r","provider":"p"}}}`
	report, valid := ParseReport(json.RawMessage(ok))
	if !valid {
		t.Fatal("yaroqli hisobot rad etildi")
	}
	out, _ := jsonord.Marshal(report)
	want := `{"protocolVersion":1,"os":"windows","architecture":"x64","desktopSession":null,"capabilities":{"classroom.sas_block":{"state":"available","provider":"p","reason":"r","enforcement":"hard"}}}`
	if string(out) != want {
		t.Fatalf("zod chiqishi:\n%s\n%s", out, want)
	}
	for _, bad := range []string{
		`null`, `[]`, `{}`,
		`{"protocolVersion":"1","os":"windows","architecture":"x","desktopSession":null,"capabilities":{}}`,
		`{"protocolVersion":1,"os":"windows","architecture":"","desktopSession":null,"capabilities":{}}`,
		`{"protocolVersion":1,"os":"windows","architecture":"x","capabilities":{}}`,
		`{"protocolVersion":1,"os":"bsd","architecture":"x","desktopSession":null,"capabilities":{}}`,
		`{"protocolVersion":1,"os":"windows","architecture":"x","desktopSession":null,"capabilities":null}`,
		`{"protocolVersion":1,"os":"windows","architecture":"x","desktopSession":null,"capabilities":{"_a.b":{"state":"available"}}}`,
		`{"protocolVersion":1,"os":"windows","architecture":"x","desktopSession":null,"capabilities":{"a.b":{"state":"available","x":1}}}`,
		`{"protocolVersion":1,"os":"windows","architecture":"x","desktopSession":null,"capabilities":{"a.b":{"state":"available","provider":null}}}`,
	} {
		if _, valid := ParseReport(json.RawMessage(bad)); valid {
			t.Errorf("qabul qilinmasligi kerak: %s", bad)
		}
	}
}

func TestParseHelperStatusDropsInvalidOptionals(t *testing.T) {
	base := `"version":"😀","hook":"active","policy":"off","processGuard":"failed","cad":"off","companion":"running","meshAgent":"stopped"`
	for _, tc := range []struct{ in, want string }{
		{`{` + base + `,"features":["a",1],"x":1}`, `{"version":"😀","hook":"active","policy":"off","processGuard":"failed","cad":"off","companion":"running","meshAgent":"stopped"}`},
		{`{` + base + `,"features":["software"],"inventory":{"admins":[{"sid":"uid:1","name":"a","kind":"local","enabled":true,"builtin":false,"x":1}],"consoleUser":null,"domainJoined":false,"edition":"","build":1e3}}`,
			`{"version":"😀","features":["software"],"hook":"active","policy":"off","processGuard":"failed","cad":"off","companion":"running","meshAgent":"stopped","inventory":{"admins":[{"sid":"uid:1","name":"a","kind":"local","enabled":true,"builtin":false}],"consoleUser":null,"domainJoined":false,"edition":"","build":1000}}`},
		{`{` + base + `,"ip":"180.181.0.43"}`, `{` + base + `,"ip":"180.181.0.43"}`},
		{`{` + base + `,"ip":"<b>"}`, `{` + base + `}`},
		{`{` + base + `,"inventory":{"admins":[{"sid":"S-2-1","name":"a","kind":"local","enabled":true,"builtin":false}],"consoleUser":null,"domainJoined":false,"edition":"","build":1}}`,
			`{"version":"😀","hook":"active","policy":"off","processGuard":"failed","cad":"off","companion":"running","meshAgent":"stopped"}`},
	} {
		status, ok := ParseHelperStatus(json.RawMessage(tc.in))
		out, _ := jsonord.Marshal(status)
		if !ok || string(out) != tc.want {
			t.Errorf("%s\n => %s (%v)\n kutilgan %s", tc.in, out, ok, tc.want)
		}
	}
	if _, ok := ParseHelperStatus(json.RawMessage(`{` + base[:len(base)-len(`,"meshAgent":"stopped"`)] + `}`)); ok {
		t.Fatal("majburiy maydonsiz holat qabul qilindi")
	}
}

func TestChangedKeysTreatsMissingAsNull(t *testing.T) {
	parse := func(s string) *jsonord.Obj {
		v, err := jsonord.Parse([]byte(s))
		if err != nil {
			t.Fatal(err)
		}
		return v.(*jsonord.Obj)
	}
	after := parse(`{"protocolVersion":1,"os":"linux","architecture":"x64","desktopSession":null,"capabilities":{"b.c":{"state":"available"}}}`)
	// Oldingi hisobot yo‘q: canonical(undefined) "null", shuning uchun null desktopSession o‘zgarish emas.
	got, err := changedKeys(nil, after)
	if err != nil || !slices.Equal(got, []string{"architecture", "b.c", "os", "protocolVersion"}) {
		t.Fatalf("%v %v", got, err)
	}
	before := parse(`{"capabilities":{"a.b":{"state":"available"},"b.c":{"state":"available"}},"os":"linux","architecture":"x64","protocolVersion":1}`)
	if got, _ := changedKeys(before, after); !slices.Equal(got, []string{"a.b"}) {
		t.Fatalf("o‘chgan capability: %v", got)
	}
}
