package httpx

import (
	"log"
	"net/http"
)

// apps/api/src/common/errors.ts dagi ERROR_STATUS va DEFAULT_MESSAGE.
var errorStatus = map[string]int{
	"validation_failed":        400,
	"unauthenticated":          401,
	"scope_denied":             403,
	"password_change_required": 403,
	"not_found":                404,
	"conflict":                 409,
	"control_busy":             409,
	"capability_unavailable":   409,
	"confirmation_required":    409,
	"rate_limited":             429,
	"upstream_unavailable":     503,
	"device_offline":           503,
	"internal":                 500,
}

var defaultMessage = map[string]string{
	"validation_failed":        "Request is invalid",
	"unauthenticated":          "Authentication required",
	"scope_denied":             "Not allowed",
	"password_change_required": "Password change required",
	"not_found":                "Not found",
	"conflict":                 "Conflict",
	"control_busy":             "Device is controlled by another session",
	"capability_unavailable":   "Capability unavailable",
	"confirmation_required":    "Device count confirmation required",
	"rate_limited":             "Too many requests",
	"upstream_unavailable":     "Upstream service unavailable",
	"device_offline":           "Device is offline",
	"internal":                 "Internal error",
}

type errorBody struct {
	Code          string `json:"code"`
	Message       string `json:"message"`
	Reason        string `json:"reason,omitempty"`
	CorrelationID string `json:"correlationId"`
}

// Fail Nest ErrorFilter konvertini yozadi. Holat koddan olinadi, bo‘sh message standart matnga almashadi.
// Noma’lum kod dasturlash xatosi: 500 internal (holat 0 bilan WriteHeader qulardi).
func Fail(w http.ResponseWriter, r *http.Request, code, message, reason string) {
	status, ok := errorStatus[code]
	if !ok {
		log.Printf("[%s] noma’lum xato kodi %q", w.Header().Get(CorrelationHeader), code)
		code, message, reason, status = "internal", "", "", http.StatusInternalServerError
	}
	FailStatus(w, r, status, code, message, reason)
}

// FailStatus holati koddan farq qiladigan javoblar uchun: 413 validation_failed va prototip kodlari.
func FailStatus(w http.ResponseWriter, r *http.Request, status int, code, message, reason string) {
	if message == "" {
		message = defaultMessage[code]
	}
	SendJSON(w, r, status, struct {
		Error errorBody `json:"error"`
	}{errorBody{code, message, reason, w.Header().Get(CorrelationHeader)}})
}

// Refuse Nest `refuse` (upgrade-router.ts): WS yo‘llarida bo‘sh tanali xom rad etish, ulanish yopiladi (JSON konvertsiz).
// 1xx holat WriteHeader’da oraliq javob bo‘lib qolardi, shuning uchun 502.
func Refuse(w http.ResponseWriter, status int) {
	if status < 200 || status > 599 {
		status = http.StatusBadGateway
	}
	w.Header().Set("Connection", "close")
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(status)
}
