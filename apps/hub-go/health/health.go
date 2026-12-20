// Package health v1 hub holatini HTTP orqali qaytaradi.
package health

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

type rowReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type report struct {
	Status  string `json:"status"`
	DB      string `json:"db"`
	Mesh    string `json:"mesh"`
	Central string `json:"central"`
}

// Handler GET /api/v1/healthz uchun. meshConnected nil bo'lsa MeshCentral sozlanmagan.
func Handler(db rowReader, meshConnected func() bool, campus bool, now func() time.Time) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		result := report{Status: "ok", DB: "ok", Mesh: "disabled", Central: "disabled"}
		if meshConnected != nil {
			result.Mesh = "down"
			if meshConnected() {
				result.Mesh = "ok"
			}
		}
		code := http.StatusOK
		var one int
		err := db.QueryRowContext(r.Context(), "select 1").Scan(&one)
		if campus {
			result.Central = "stale"
			if err == nil {
				var last sql.NullTime
				err = db.QueryRowContext(r.Context(), "select last_sync_at from central_link limit 1").Scan(&last)
				if errors.Is(err, sql.ErrNoRows) {
					err = nil
				}
				if err == nil && last.Valid && now().UnixMilli()-last.Time.UnixMilli() <= 180_000 {
					result.Central = "ok"
				}
			}
		}
		if err != nil {
			result.Status, result.DB = "degraded", "down"
			code = http.StatusServiceUnavailable
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(result)
	}
}
