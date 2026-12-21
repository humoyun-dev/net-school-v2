package enrollments

import (
	"database/sql"
	"net/http"
	"regexp"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

// Deps enrollments yo‘llari uchun bog‘liqliklar. Now nil bo‘lsa soat vaqti.
type Deps struct {
	DB  *sql.DB
	Now func() time.Time
	// TrustedProxies TRUSTED_PROXY_ADDRESSES: claim cheklovi kaliti (httpx.PeerIP).
	TrustedProxies map[string]bool
}

// Routes enrollments.controller.ts.
func Routes(d Deps) []httpx.Route {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	s := &Service{DB: d.DB, Now: d.Now, Throttle: identity.NewThrottle(now)}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/enrollments/batch", Handle: createBatch(s)},
		{Method: "POST", Pattern: "/api/v1/enrollments", Handle: create(s)},
		{Method: "POST", Pattern: "/api/v1/enrollments/chromeos", Handle: createChromeos(s)},
		{Method: "POST", Pattern: "/api/v1/enrollments/chromeos/{tokenId}/revoke", Handle: revokeChromeos(s)},
		{Method: "GET", Pattern: "/api/v1/sites/{siteId}/enrollments/chromeos", Handle: listChromeos(s)},
		{Method: "POST", Pattern: "/api/v1/enrollments/claim", Device: true, Handle: claim(s, d.TrustedProxies)},
		{Method: "DELETE", Pattern: "/api/v1/enrollments/{enrollmentId}", Handle: revoke(s)},
		{Method: "GET", Pattern: "/api/v1/sites/{siteId}/enrollments", Handle: list(s)},
	}
}

// parseCreate `createEnrollmentRequestSchema` (batch: `count` bilan) va `createChromeosTokenRequestSchema` (chromeos).
func parseCreate(c *httpx.Ctx, kind string) (CreateInput, bool) {
	var b httpx.Body
	var in CreateInput
	keys := map[string][]string{
		"one":      {"siteId", "roomId", "expiresInMinutes"},
		"batch":    {"siteId", "roomId", "expiresInMinutes", "count"},
		"chromeos": {"siteId", "roomId", "expiresInDays", "maxDevices", "platform"},
	}[kind]
	if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) != nil || !b.Within(keys...) {
		return in, false
	}
	var ok bool
	if in.SiteID, ok = b.Str("siteId"); !ok || !httpx.StrictUUID(in.SiteID) {
		return in, false
	}
	if _, present := b["roomId"]; present {
		room, ok := b.Str("roomId")
		if !ok || !httpx.StrictUUID(room) {
			return in, false
		}
		in.RoomID = &room
	}
	intOf := func(key string, min, max int64, required bool) (int64, bool, bool) {
		raw, present := b[key]
		if !present {
			return 0, false, !required
		}
		n, ok := httpx.Int(raw)
		return n, true, ok && n >= min && n <= max
	}
	switch kind {
	case "one", "batch":
		minutes, present, ok := intOf("expiresInMinutes", 5, 1440, false)
		if !ok {
			return in, false
		}
		if present {
			in.TTL = time.Duration(minutes) * time.Minute
		}
		if kind == "batch" {
			count, _, ok := intOf("count", 1, 60, true)
			if !ok {
				return in, false
			}
			in.Count = int(count)
		}
	case "chromeos":
		days, _, ok := intOf("expiresInDays", 1, 365, true)
		if !ok {
			return in, false
		}
		in.TTL = time.Duration(days) * day
		maxDevices, present, ok := intOf("maxDevices", 1, 5000, false)
		if !ok {
			return in, false
		}
		if present {
			in.MaxDevices = &maxDevices
		}
		in.Platform = "chromeos"
		if _, present := b["platform"]; present {
			p, ok := b.Str("platform")
			if !ok || p != "chromeos" && p != "windows" {
				return in, false
			}
			in.Platform = p
		}
	}
	return in, true
}

var (
	tokenPattern     = regexp.MustCompile(`^ns[ek]_[A-Za-z0-9_-]{43}$`)
	base64URLPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	asciiPattern     = regexp.MustCompile(`^[\x21-\x7e]+$`)
)

// parseClaim `claimRequestSchema`: qat’iy obyekt, capability hisoboti va to‘rtta refine.
func parseClaim(c *httpx.Ctx) (ClaimInput, bool) {
	var b httpx.Body
	var in ClaimInput
	if httpx.DecodeBody(c.R, httpx.BodyLimit, &b) != nil || !b.Within("token", "publicKey", "proof", "hostname", "capabilities",
		"helperPublicKey", "helperProof", "platform", "machineId") {
		return in, false
	}
	key := func(name string) (string, bool) {
		s, ok := b.Str(name)
		return s, ok && len(s) <= 128 && base64URLPattern.MatchString(s)
	}
	optional := func(name string, check func(string) (string, bool)) (*string, bool) {
		if _, present := b[name]; !present {
			return nil, true
		}
		s, ok := check(name)
		return &s, ok
	}
	var ok, ok1, ok2, ok3, ok4, ok5, ok6, ok7 bool
	in.Token, ok = b.Str("token")
	in.PublicKey, ok1 = key("publicKey")
	in.Proof, ok2 = key("proof")
	in.Hostname, ok3 = b.Str("hostname")
	in.Report, ok4 = devices.ParseReport(b["capabilities"])
	in.HelperPublicKey, ok5 = optional("helperPublicKey", key)
	in.HelperProof, ok6 = optional("helperProof", key)
	in.Platform, ok7 = optional("platform", func(name string) (string, bool) {
		p, ok := b.Str(name)
		return p, ok && (p == "chromeos" || p == "windows")
	})
	machine, ok8 := optional("machineId", func(name string) (string, bool) {
		s, ok := b.Str(name)
		return s, ok && len(s) <= 128 && asciiPattern.MatchString(s)
	})
	in.MachineID = machine
	if !ok || !tokenPattern.MatchString(in.Token) || !ok1 || !ok2 || !ok3 || len(in.Hostname) > 253 || !asciiPattern.MatchString(in.Hostname) ||
		!ok4 || !ok5 || !ok6 || !ok7 || !ok8 {
		return in, false
	}
	switch {
	case (in.Platform == nil) != (in.MachineID == nil):
		return in, false
	case in.Platform != nil && in.Report.Get("os") != *in.Platform:
		return in, false
	case in.Platform != nil && *in.Platform == "chromeos" && in.HelperPublicKey != nil:
		return in, false
	case (in.HelperPublicKey == nil) != (in.HelperProof == nil):
		return in, false
	}
	return in, true
}

func sendCreated(c *httpx.Ctx, v any, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	httpx.SendJSON(c.W, c.R, http.StatusCreated, v)
}

func noContent(c *httpx.Ctx, err error) {
	if err != nil {
		httpx.Respond(c, err)
		return
	}
	c.W.WriteHeader(http.StatusNoContent)
}

// Nest @Header('Cache-Control', 'no-store') guard’dan keyin, handler’dan oldin qo‘yiladi: tekshiruv va rad etish javobida ham qoladi.
func noStore(c *httpx.Ctx) { c.W.Header().Set("Cache-Control", "no-store") }

func create(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		noStore(c)
		in, ok := parseCreate(c, "one")
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		made, err := s.Create(ctx, c.Actor, c.CorrelationID, in)
		sendCreated(c, made, err)
	}
}

func createBatch(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		noStore(c)
		in, ok := parseCreate(c, "batch")
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		made, err := s.CreateBatch(ctx, c.Actor, c.CorrelationID, in)
		sendCreated(c, struct {
			Enrollments []CreatedEnrollment `json:"enrollments"`
		}{made}, err)
	}
}

func createChromeos(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		noStore(c)
		in, ok := parseCreate(c, "chromeos")
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		made, err := s.CreateChromeos(ctx, c.Actor, c.CorrelationID, in)
		sendCreated(c, made, err)
	}
}

func revokeChromeos(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		noContent(c, s.RevokeChromeos(ctx, c.Actor, c.CorrelationID, c.R.PathValue("tokenId")))
	}
}

func revoke(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		noContent(c, s.Revoke(ctx, c.Actor, c.CorrelationID, c.R.PathValue("enrollmentId")))
	}
}

func listChromeos(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		tokens, err := s.ListChromeos(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Tokens []Token `json:"tokens"`
		}{tokens})
	}
}

func list(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		rows, err := s.List(ctx, c.Actor, c.CorrelationID, c.R.PathValue("siteId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Enrollments []Enrollment `json:"enrollments"`
		}{rows})
	}
}

func claim(s *Service, trusted map[string]bool) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		in, ok := parseClaim(c)
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		claimed, err := s.Claim(ctx, in, httpx.PeerIP(c.R, trusted), c.CorrelationID)
		sendCreated(c, claimed, err)
	}
}
