package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/humoyun-dev/net-school/apps/hub-go/identity"
)

// Nest birinchi nomdosh cookie qiymatini oladi, qo‘shtirnoq va foiz kodlarini ochmaydi.
func sessionToken(headers http.Header) string {
	for _, line := range headers.Values("Cookie") {
		for part := range strings.SplitSeq(line, ";") {
			name, value, ok := strings.Cut(part, "=")
			if ok && strings.TrimSpace(name) == "__Host-ns_sid" {
				return strings.TrimSpace(value)
			}
		}
	}
	return ""
}

func profileHandler(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(correlationHeader, correlationID(r.Header))
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			respondError(w, r, http.StatusNotFound, "not_found", "Not found")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		profile, err := identity.LoadProfile(ctx, db, sessionToken(r.Header))
		if err != nil {
			respondError(w, r, http.StatusInternalServerError, "internal", "Internal error")
			return
		}
		if profile == nil {
			respondError(w, r, http.StatusUnauthorized, "unauthenticated", "Authentication required")
			return
		}
		var body bytes.Buffer
		encoder := json.NewEncoder(&body)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(profile); err != nil {
			respondError(w, r, http.StatusInternalServerError, "internal", "Internal error")
			return
		}
		sendJSON(w, r, http.StatusOK, bytes.TrimSuffix(body.Bytes(), []byte("\n")))
	}
}
