// A04 sinovi: HTTPS orqali kuzatilgan v1 javoblarini o'zgarishsiz taqqoslashga beradi.
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type scenario struct {
	CorrelationID string
	Origin        string
	CA            string
	Requests      []struct {
		Path, Cookie string
		Lifecycle    *lessonMutation
		Help         string
	}
}

type lessonMutation struct {
	Action          string
	RequestID       string
	Title           *string
	DurationMinutes *int
}

var clearHelpPath = regexp.MustCompile("^/api/v1/help-requests/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

func requestFor(origin, path string, mutation *lessonMutation, help string) (*http.Request, error) {
	if help != "" {
		if help != "clear" || mutation != nil || !clearHelpPath.MatchString(path) {
			return nil, fmt.Errorf("yordam so‘rovi manzili yoki amali yaroqsiz")
		}
		req, err := http.NewRequest(http.MethodDelete, origin+path, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Origin", origin)
		return req, nil
	}
	if mutation == nil {
		return http.NewRequest(http.MethodGet, origin+path, nil)
	}
	parts := strings.Split(path, "/")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "api" || parts[2] != "v1" || parts[4] == "" {
		return nil, fmt.Errorf("dars manzili yaroqsiz")
	}
	body := make(map[string]any)
	switch {
	case mutation.Action == "start" && parts[3] == "rooms" && parts[5] == "lessons":
		if mutation.Title != nil {
			body["title"] = *mutation.Title
		}
		if mutation.DurationMinutes != nil {
			body["durationMinutes"] = *mutation.DurationMinutes
		}
	case mutation.Action == "end" && parts[3] == "lessons" && parts[5] == "end":
		// Oddiy yakunlashda qayta yuklash so'ralmaydi.
	default:
		return nil, fmt.Errorf("dars amali va manzili mos emas")
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, origin+path, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", mutation.RequestID)
	return req, nil
}

type result struct {
	HTTP int             `json:"http"`
	Body json.RawMessage `json:"body"`
}

func run() error {
	var input scenario
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(input.CA)) {
		return fmt.Errorf("sinov CA sertifikati yaroqsiz")
	}
	client := &http.Client{
		Transport:     &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       10 * time.Second,
	}
	defer client.CloseIdleConnections()
	var results []result
	for _, item := range input.Requests {
		req, err := requestFor(input.Origin, item.Path, item.Lifecycle, item.Help)
		if err != nil {
			return err
		}
		if req.URL.Scheme != "https" {
			return fmt.Errorf("sinov hubi HTTPS talab qiladi")
		}
		if item.Cookie != "" {
			req.Header.Set("Cookie", item.Cookie)
		}
		req.Header.Set("x-correlation-id", input.CorrelationID)
		res, err := client.Do(req)
		if err != nil {
			return err
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			return err
		}
		if res.Header.Get("x-correlation-id") != input.CorrelationID {
			return fmt.Errorf("v1 javob sarlavhalari mos kelmadi: %s", item.Path)
		}
		if item.Help == "clear" && res.StatusCode == http.StatusNoContent {
			if len(body) != 0 {
				return fmt.Errorf("204 javobi bo‘sh bo‘lishi kerak")
			}
			results = append(results, result{HTTP: res.StatusCode})
			continue
		}
		media, _, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
		if err != nil || media != "application/json" {
			return fmt.Errorf("v1 javobi JSON bo‘lishi kerak: %s", item.Path)
		}
		results = append(results, result{HTTP: res.StatusCode, Body: body})
	}
	return json.NewEncoder(os.Stdout).Encode(results)
}

func main() {
	run := run
	if len(os.Args) > 1 && os.Args[1] == "fanout" {
		run = fanout
	}
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

// F01 `fanout`: N o'qituvchi kiradi, darslar ochiladi, har to'siqdan keyin hamma bir vaqtda xabar yuboradi.
// stdin: {origin, ca, messages, intervalMs, endLessons, text, rooms:[{roomId, lessonId?, username, password}]}.
// stdout CSV: command_id, room_id, sent_at_ms (so'rov yuborilishidan oldin, mikrosekund aniqligida), http202_ms. Parollar faqat stdin orqali.
// gate (reconnect_watch.py watch): kirishdan keyin stdout'ga `ready` yoziladi, stdin'dan `go` qatori kutiladi; hub qabul
// qilmagan xabar (masalan, xona hali oflayn: 503 device_offline) retrySeconds gacha har 250 ms qayta yuboriladi.
type fanoutRoom struct{ RoomID, LessonID, Username, Password string }
type fanoutInput struct {
	Origin, CA, Text string
	Messages         int
	IntervalMs       int
	EndLessons       bool
	Gate             bool
	RetrySeconds     int
	Rooms            []fanoutRoom
}
type fanoutRow struct {
	command, room string
	sentAtMs      float64
	http202Ms     float64
}

func nonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		log.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func post(client *http.Client, origin, path, cookie string, body any) (*http.Response, []byte, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, nil, err
	}
	req, err := http.NewRequest(http.MethodPost, origin+path, bytes.NewReader(payload))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", "fanout-"+nonce())
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	return res, data, err
}

// settled: buyruqning hamma nishoni yakuniy holatda.
func settled(client *http.Client, origin, commandID, cookie string) bool {
	req, err := http.NewRequest(http.MethodGet, origin+"/api/v1/commands/"+commandID, nil)
	if err != nil {
		return false
	}
	req.Header.Set("Cookie", cookie)
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var command struct {
		Summary *struct{ Pending, Sent, Acknowledged int }
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&command) != nil || command.Summary == nil {
		return false
	}
	return command.Summary.Pending+command.Summary.Sent+command.Summary.Acknowledged == 0
}

// waitForGo: hamma xonada dars berilganini tekshiradi (drayver o'zi dars ochmasin), `ready` yozadi va `go` ni kutadi.
func waitForGo(stdin io.Reader, rooms []fanoutRoom) error {
	for i, room := range rooms {
		if room.LessonID == "" {
			return fmt.Errorf("gate: xona %d uchun lessonId kerak", i+1)
		}
	}
	fmt.Println("ready")
	lines := bufio.NewScanner(stdin)
	for lines.Scan() {
		if lines.Text() == "go" {
			return nil
		}
	}
	return fmt.Errorf("gate: `go` kelmadi")
}

func fanout() error {
	var in fanoutInput
	decoder := json.NewDecoder(os.Stdin)
	if err := decoder.Decode(&in); err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(in.CA)) {
		return fmt.Errorf("sinov CA sertifikati yaroqsiz")
	}
	if !strings.HasPrefix(in.Origin, "https://") || in.Messages < 1 || len(in.Rooms) < 1 {
		return fmt.Errorf("fanout: HTTPS manzil, kamida bitta xona va bitta xabar kerak")
	}
	clients := make([]*http.Client, len(in.Rooms))
	cookies := make([]string, len(in.Rooms))
	lessons := make([]string, len(in.Rooms))
	started := make([]bool, len(in.Rooms))
	last := make([]string, len(in.Rooms))
	for i, room := range in.Rooms {
		clients[i] = &http.Client{
			Transport:     &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Timeout:       30 * time.Second,
		}
		defer clients[i].CloseIdleConnections()
		// Hub bitta IP dan daqiqasiga 30 login qabul qiladi: 429 bo'lsa oyna tugashini kutamiz. Kirish xabarlardan oldin, o'lchovga tegmaydi.
		var res *http.Response
		var err error
		for attempt := 0; attempt < 4; attempt++ {
			res, _, err = post(clients[i], in.Origin, "/api/v1/auth/login", "", map[string]string{"username": room.Username, "password": room.Password})
			if err != nil || res.StatusCode != http.StatusTooManyRequests {
				break
			}
			log.Printf("o'qituvchi %d: login 429, 61 s kutiladi", i+1)
			time.Sleep(61 * time.Second)
		}
		if err != nil || res.StatusCode != http.StatusOK || len(res.Cookies()) == 0 {
			if err == nil && res.StatusCode == http.StatusTooManyRequests {
				return fmt.Errorf("o'qituvchi %d kira olmadi: login 429 (hub IP bo'yicha daqiqasiga 30 login), 4 urinishdan keyin ham", i+1)
			}
			return fmt.Errorf("o'qituvchi %d kira olmadi", i+1)
		}
		cookies[i] = res.Cookies()[0].Name + "=" + res.Cookies()[0].Value
		lessons[i] = room.LessonID
		if lessons[i] == "" {
			res, data, err := post(clients[i], in.Origin, "/api/v1/rooms/"+room.RoomID+"/lessons", cookies[i], map[string]any{})
			var lesson struct{ ID string }
			if err != nil || res.StatusCode != http.StatusCreated || json.Unmarshal(data, &lesson) != nil || lesson.ID == "" {
				return fmt.Errorf("xona %d da dars ochilmadi", i+1)
			}
			lessons[i], started[i] = lesson.ID, true
		}
	}
	if in.Gate {
		if err := waitForGo(io.MultiReader(decoder.Buffered(), os.Stdin), in.Rooms); err != nil {
			return err
		}
	}
	var (
		mu   sync.Mutex
		rows []fanoutRow
		errs []error
	)
	// Profil va CPU o'lchovi shu qatordan boshlanadi (runbook F03, 7-qadam): undan oldin kirishlar, 429 kutishlari ham.
	log.Printf("yuborish boshlandi: %d xona, %d xabar", len(in.Rooms), in.Messages)
	for round := 0; round < in.Messages; round++ {
		var ready, done sync.WaitGroup
		gate := make(chan struct{})
		for i := range in.Rooms {
			ready.Add(1)
			done.Add(1)
			go func(i int) {
				defer done.Done()
				body := map[string]any{"type": "message.show", "payload": map[string]string{"text": fmt.Sprintf("%s %d", in.Text, round+1)}}
				ready.Done()
				<-gate
				var command struct{ ID string }
				var sent time.Time
				var elapsed time.Duration
				accepted, status := false, 0
				for retryUntil := time.Now().Add(time.Duration(in.RetrySeconds) * time.Second); ; time.Sleep(250 * time.Millisecond) {
					sent = time.Now()
					res, data, err := post(clients[i], in.Origin, "/api/v1/lessons/"+lessons[i]+"/commands", cookies[i], body)
					elapsed = time.Since(sent)
					if err == nil {
						status = res.StatusCode
						accepted = status == http.StatusAccepted && json.Unmarshal(data, &command) == nil && command.ID != ""
					}
					if accepted || !time.Now().Before(retryUntil) {
						break
					}
				}
				mu.Lock()
				defer mu.Unlock()
				if !accepted {
					errs = append(errs, fmt.Errorf("xona %d, xabar %d yuborilmadi (oxirgi HTTP holati %d)", i+1, round+1, status))
					return
				}
				last[i] = command.ID
				rows = append(rows, fanoutRow{command.ID, in.Rooms[i].RoomID, float64(sent.UnixMicro()) / 1000, float64(elapsed.Microseconds()) / 1000})
			}(i)
		}
		ready.Wait()
		close(gate)
		done.Wait()
		if len(errs) > 0 {
			break
		}
		time.Sleep(time.Duration(in.IntervalMs) * time.Millisecond)
	}
	if in.EndLessons {
		// Dars tugashi yakunlanmagan nishonlarni bekor qiladi: avval har xonaning oxirgi buyrug'i yakunlanishi kutiladi.
		// Nishonlar qurilmaga navbat bilan boradi, TTL (60 s) o'tganlari `expired` bo'ladi.
		deadline := time.Now().Add(90 * time.Second)
		for i := range in.Rooms {
			for started[i] && last[i] != "" && time.Now().Before(deadline) && !settled(clients[i], in.Origin, last[i], cookies[i]) {
				time.Sleep(time.Second)
			}
		}
		for i := range in.Rooms {
			if started[i] {
				if res, _, err := post(clients[i], in.Origin, "/api/v1/lessons/"+lessons[i]+"/end", cookies[i], map[string]any{}); err != nil || res.StatusCode != http.StatusOK {
					errs = append(errs, fmt.Errorf("xona %d da dars tugamadi", i+1))
				}
			}
		}
	}
	if len(errs) > 0 { // yarim jurnal yozilmaydi: undan to'liqdek ko'rinadigan dalil chiqmasin
		return errs[0]
	}
	out := csv.NewWriter(os.Stdout)
	_ = out.Write([]string{"command_id", "room_id", "sent_at_ms", "http202_ms"})
	for _, r := range rows {
		_ = out.Write([]string{r.command, r.room, strconv.FormatFloat(r.sentAtMs, 'f', 3, 64), strconv.FormatFloat(r.http202Ms, 'f', 3, 64)})
	}
	out.Flush()
	return out.Error()
}
