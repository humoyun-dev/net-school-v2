package gateway

import (
	"context"
	"errors"
	"sync"
)

// FakeSession apps/api/test/support/remote.ts FakeViewerSession: faqat ochish/yopish; proksi yo‘llari ishlatilmaydi.
type FakeSession struct {
	mu             sync.Mutex
	revokes        int
	RevokeFailures int           // keyingi shuncha revoke xato bilan tugaydi
	RevokeHold     chan struct{} // berilsa revoke shu yopilguncha kutadi
	AttachError    error
}

func (f *FakeSession) EntryPath() string { return "/viewer/entry" }
func (f *FakeSession) Attach(context.Context, string) error {
	return f.AttachError
}
func (f *FakeSession) RouteHTTP(string, Target) RouteVerdict { return RouteVerdict{Reason: "unused"} }
func (f *FakeSession) RouteWS(Target) WSVerdict {
	return WSVerdict{RouteVerdict: RouteVerdict{Reason: "unused"}}
}
func (f *FakeSession) RequestHeaders() (map[string]string, error) {
	return map[string]string{}, nil
}
func (f *FakeSession) AbsorbSetCookie([]string) error { return nil }
func (f *FakeSession) RewriteHTML(_ Target, html string) (string, error) {
	return html, nil
}

func (f *FakeSession) Revoke(ctx context.Context) error {
	f.mu.Lock()
	f.revokes++
	hold := f.RevokeHold
	f.mu.Unlock()
	if hold != nil {
		select {
		case <-hold:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.RevokeFailures > 0 {
		f.RevokeFailures--
		return errors.New("revoke rejected")
	}
	return nil
}

func (f *FakeSession) Revokes() int { f.mu.Lock(); defer f.mu.Unlock(); return f.revokes }

// FakeUpstream FakeRemote.upstream.viewer: ochilgan so‘rovlar va sessiyalar yozib boriladi.
type FakeUpstream struct {
	mu       sync.Mutex
	Opened   []DesktopRequest
	Sessions map[string]*FakeSession
	Failing  bool
	OnOpen   func(DesktopRequest) // sessiya yaratilishidan oldin (poyga sinovlari)
}

func (f *FakeUpstream) Open(_ context.Context, req DesktopRequest) (UpstreamSession, error) {
	f.mu.Lock()
	f.Opened = append(f.Opened, req)
	onOpen, failing := f.OnOpen, f.Failing
	f.mu.Unlock()
	if onOpen != nil {
		onOpen(req)
	}
	if failing {
		return nil, errors.New("adduser rejected")
	}
	s := &FakeSession{}
	f.mu.Lock()
	if f.Sessions == nil {
		f.Sessions = map[string]*FakeSession{}
	}
	f.Sessions[req.SessionID] = s
	f.mu.Unlock()
	return s, nil
}

func (f *FakeUpstream) Session(id string) *FakeSession {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.Sessions[id]
}

func (f *FakeUpstream) OpenedCount() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.Opened) }
