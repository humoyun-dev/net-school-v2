package commands

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"net/http"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/httpx"
	"github.com/humoyun-dev/net-school/apps/hub-go/idempotency"
	"github.com/humoyun-dev/net-school/apps/hub-go/receipts"
)

// maxWaitSeconds Nest MAX_WAIT_SECONDS: long-poll kutishining yuqori chegarasi.
const maxWaitSeconds = 25

// Deps commands yo‘llari uchun bog‘liqliklar. Channels nil bo‘lsa long-poll faqat vaqt tugashini kutadi va WSS 503 beradi.
type Deps struct {
	DB       *sql.DB
	Now      func() time.Time
	Channels *Channels
}

// Routes commands.controller.ts va device-commands.controller.ts, hamda WSS kanali.
func Routes(d Deps) []httpx.Route {
	s := &Service{DB: d.DB, Now: d.Now}
	channels := d.Channels
	if channels == nil {
		channels = &Channels{}
	}
	return []httpx.Route{
		{Method: "POST", Pattern: "/api/v1/lessons/{lessonId}/commands", Handle: issue(s)},
		{Method: "GET", Pattern: "/api/v1/commands/{commandId}", Handle: get(s)},
		{Method: "GET", Pattern: "/api/v1/device/commands", Device: true, Handle: pull(s, channels)},
		{Method: "POST", Pattern: "/api/v1/device/commands/{commandId}/receipt", Device: true, Handle: receipt(s)},
		{Method: "GET", Pattern: "/api/v1/device/messages/ws", Device: true, Handle: func(c *httpx.Ctx) { channels.stream(d.DB)(c.W, c.R) }},
	}
}

func issue(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		// Nest tartibi: kalit, so‘ng tana, so‘ng xizmat.
		key, ok := idempotency.KeyOf(c.R.Header)
		if !ok {
			httpx.Respond(c, &httpx.APIError{Code: "validation_failed", Message: "Idempotency-Key header is required"})
			return
		}
		var b httpx.Body
		in, ok := IssueInput{}, httpx.DecodeBody(c.R, httpx.BodyLimit, &b) == nil
		if ok {
			in, ok = parseIssue(b)
		}
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		status, body, err := s.Issue(ctx, c.Actor, c.CorrelationID, c.R.PathValue("lessonId"), key, in)
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, status, body)
	}
}

// parseIssue `issueCommandRequestSchema`: tur bo‘yicha qat’iy payload, targetDeviceIds (1–200 ta takrorsiz UUID) va
// ttlSeconds (10–600, butun). Ro‘yxatda yo‘q tur (masalan shell) qabul qilinmaydi; `file.deliver` ni faqat hub yaratadi.
func parseIssue(b httpx.Body) (IssueInput, bool) {
	in := IssueInput{}
	var ok bool
	var payload httpx.Body
	if in.Type, ok = b.Str("type"); !ok || !b.Within("type", "payload", "targetDeviceIds", "ttlSeconds") ||
		json.Unmarshal(b["payload"], &payload) != nil || payload == nil {
		return in, false
	}
	in.Payload = map[string]any{}
	switch in.Type {
	case "message.show":
		text, ok := payload.Text("text", 1, 500)
		if !ok || !payload.Exactly([]string{"text"}) {
			return in, false
		}
		in.Payload["text"] = text
	case "overlay.lock":
		if !payload.Within("message") {
			return in, false
		}
		if _, present := payload["message"]; present {
			message, ok := payload.Text("message", 0, 200)
			if !ok {
				return in, false
			}
			in.Payload["message"] = message
		}
	case "overlay.unlock":
		if len(payload) != 0 {
			return in, false
		}
	default:
		return in, false
	}
	if raw, present := b["targetDeviceIds"]; present {
		var items []json.RawMessage
		if json.Unmarshal(raw, &items) != nil || items == nil || len(items) < 1 || len(items) > 200 {
			return in, false
		}
		seen := map[string]bool{}
		in.TargetDeviceIDs = make([]string, 0, len(items))
		for _, item := range items {
			var id string
			if len(item) == 0 || item[0] != '"' || json.Unmarshal(item, &id) != nil || !httpx.StrictUUID(id) || seen[id] {
				return in, false
			}
			seen[id] = true
			in.TargetDeviceIDs = append(in.TargetDeviceIDs, id)
		}
	}
	if raw, present := b["ttlSeconds"]; present {
		var f float64
		if len(raw) == 0 || raw[0] == '"' || raw[0] == 'n' || json.Unmarshal(raw, &f) != nil || f != math.Trunc(f) || f < 10 || f > 600 {
			return in, false
		}
		ttl := int(f)
		in.TTLSeconds = &ttl
	}
	return in, true
}

func get(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		ctx, cancel := httpx.Work(c)
		defer cancel()
		command, err := s.Get(ctx, c.Actor, c.CorrelationID, c.R.PathValue("commandId"))
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, command)
	}
}

// parseWait `z.coerce.number().int().min(0).max(25).default(0)`: takroriy kalit Express’da massiv (NaN).
func parseWait(values []string) (int, bool) {
	switch len(values) {
	case 0:
		return 0, true
	case 1:
		f, ok := httpx.JSNumber(values[0])
		return int(f), ok && f == math.Trunc(f) && f >= 0 && f <= maxWaitSeconds
	}
	return 0, false
}

// pull GET /device/commands?wait=: bo‘sh bo‘lsa `wait` soniyagacha kutib bir marta qayta o‘qiydi. Obuna navbatni
// o‘qishdan oldin ochiladi: oradagi commit ishorasi yo‘qolmaydi. Kutish paytida DB ulanishi ushlanmaydi, mijoz uzilsa
// kutish to‘xtaydi (Nest kabi navbat baribir o‘qiladi va sent bo‘ladi; javob yetmasa ack kelguncha qayta beriladi).
func pull(s *Service, channels *Channels) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		device, ok := c.AuthenticateDevice()
		if !ok {
			return
		}
		wait, ok := parseWait(httpx.ParseQuery(c.R.URL.RawQuery)["wait"])
		if !ok {
			httpx.Respond(c, httpx.Validation)
			return
		}
		if wait > 0 {
			// Hubning 10 soniyalik o‘qish/yozish muddatlari long-poll’ni kesmasin: shu so‘rov uchun kutishdan keyinga suriladi.
			rc := http.NewResponseController(c.W)
			deadline := time.Now().Add(time.Duration(wait)*time.Second + 10*time.Second)
			for _, err := range []error{rc.SetReadDeadline(deadline), rc.SetWriteDeadline(deadline)} {
				if err != nil && !errors.Is(err, http.ErrNotSupported) {
					log.Printf("[%s] long-poll muddati qo‘yilmadi: %v", c.CorrelationID, err)
				}
			}
		}
		woken := make(chan struct{}, 1)
		defer channels.subscribe(device.ID, "", woken)()
		take := func() ([]*receipts.DeviceCommand, error) {
			ctx, cancel := httpx.Work(c)
			defer cancel()
			return receipts.Take(ctx, s.DB, device.ID, s.now())
		}
		ready, err := take()
		if err == nil && len(ready) == 0 && wait > 0 {
			timer := time.NewTimer(time.Duration(wait) * time.Second)
			select {
			case <-woken:
			case <-timer.C:
			case <-c.R.Context().Done():
			}
			timer.Stop()
			ready, err = take()
		}
		if err != nil {
			httpx.Respond(c, err)
			return
		}
		httpx.SendJSON(c.W, c.R, http.StatusOK, struct {
			Commands []*receipts.DeviceCommand `json:"commands"`
		}{ready})
	}
}

// receipt POST /device/commands/:commandId/receipt: imzo (401), tana (400), so‘ng holat o‘tishi (409 yoki 204).
func receipt(s *Service) func(*httpx.Ctx) {
	return func(c *httpx.Ctx) {
		device, ok := c.AuthenticateDevice()
		if !ok {
			return
		}
		text, _ := io.ReadAll(c.R.Body)
		input, err := receipts.Parse(bytes.TrimPrefix(text, []byte("\ufeff")))
		if err != nil {
			httpx.Respond(c, httpx.Validation)
			return
		}
		ctx, cancel := httpx.Work(c)
		defer cancel()
		err = receipts.Apply(ctx, s.DB, device, c.R.PathValue("commandId"), input, s.now())
		var conflict *receipts.ConflictError
		switch {
		case errors.As(err, &conflict):
			httpx.Respond(c, &httpx.APIError{Code: "conflict", Message: conflict.Error()})
		case err != nil:
			httpx.Respond(c, err)
		default:
			c.W.WriteHeader(http.StatusNoContent)
		}
	}
}
