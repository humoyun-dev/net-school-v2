// Package pgerr PostgreSQL xato kodlarini aniqlaydi (apps/api/src/common/db-errors.ts).
package pgerr

import (
	"errors"

	"github.com/lib/pq"
)

// IsUnique 23505: unique cheklov buzildi (Nest isUniqueViolation).
func IsUnique(err error) bool {
	var e *pq.Error
	return errors.As(err, &e) && e.Code == "23505"
}
