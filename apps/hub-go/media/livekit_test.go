package media

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// DeleteRoom Nest `roomService('DeleteRoom')`: Twirp, tana `{"room":...}`, roomCreate huquqi; yo‘q xona (404) muvaffaqiyat.
func TestHTTPRoomsDeleteRoom(t *testing.T) {
	var status = http.StatusOK
	var path, body, auth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		path, body, auth = r.URL.Path, string(raw), r.Header.Get("Authorization")
		w.WriteHeader(status)
	}))
	defer server.Close()
	rooms := &HTTPRooms{Config: Config{URL: server.URL, APIKey: "APItest", APISecret: strings.Repeat("s", 40)}}
	if err := rooms.DeleteRoom(t.Context(), "show-1", clock); err != nil {
		t.Fatal(err)
	}
	if path != "/twirp/livekit.RoomService/DeleteRoom" || body != `{"room":"show-1"}` {
		t.Fatalf("%s %s", path, body)
	}
	payload := strings.Split(strings.TrimPrefix(auth, "Bearer "), ".")[1]
	raw, _ := base64.RawURLEncoding.DecodeString(payload)
	var c struct {
		Iss, Sub string
		Video    map[string]any
	}
	if err := json.Unmarshal(raw, &c); err != nil || c.Iss != "APItest" || c.Sub != "netschool-hub" || c.Video["roomCreate"] != true {
		t.Fatalf("token: %s %v", raw, err)
	}
	status = http.StatusNotFound
	if err := rooms.DeleteRoom(t.Context(), "gone", clock); err != nil {
		t.Fatalf("404 muvaffaqiyat: %v", err)
	}
	status = http.StatusInternalServerError
	if err := rooms.DeleteRoom(t.Context(), "x", clock); err == nil || err.Error() != "media server answered 500" {
		t.Fatalf("500: %v", err)
	}
	// CreateRoom’da 404 xato bo‘lib qoladi (faqat o‘chirishda “allaqachon yo‘q” maqsad).
	status = http.StatusNotFound
	if err := rooms.CreateRoom(t.Context(), "x", 600, time.Now()); err == nil {
		t.Fatal("CreateRoom 404")
	}
}
