// Package meshcentral MeshCentral bilan gaplashadigan yagona paket (packages/meshcentral-adapter): control.ashx ulanishi,
// inventar, hodisalar, sessiya principal’lari, quvvat amallari, viewer siyosati va MeshAgent o‘rnatuvchisi.
// Boshqa paketlar MeshCentral protokolini bilmaydi: ular Port, Viewer va Error kodlari bilan ishlaydi.
package meshcentral

import "errors"

// Adapter tashqarisiga faqat shu barqaror kodlar chiqadi (errors.ts AdapterErrorCode); upstream xato matni Detail’da.
const (
	CodeUnavailable    = "upstream_unavailable"
	CodeTimeout        = "upstream_timeout"
	CodeRejected       = "upstream_rejected"
	CodeAuthFailed     = "upstream_auth_failed"
	CodeTLSFailed      = "upstream_tls_failed"
	CodeInvalidMessage = "invalid_upstream_message"
	CodeScopeDenied    = "scope_denied"
)

// Error errors.ts AdapterError.
type Error struct {
	Code, Message string
	Detail        any
}

func (e *Error) Error() string { return e.Message }

func newError(code, message string, detail ...any) *Error {
	e := &Error{Code: code, Message: message}
	if len(detail) > 0 {
		e.Detail = detail[0]
	}
	return e
}

// CodeOf xato adapter xatosi bo‘lsa uning kodi, aks holda "".
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// rejected upstream shu matn bilan rad etganmi (`err.code === 'upstream_rejected' && err.detail === text`).
func rejected(err error, text string) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == CodeRejected && e.Detail == text
}
