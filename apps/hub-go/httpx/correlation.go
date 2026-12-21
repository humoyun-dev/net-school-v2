// Package httpx v1 so‘rov quvuri: NestJS middleware, guard va ErrorFilter tartibini takrorlaydi.
package httpx

import (
	"crypto/rand"
	"fmt"
	"net/http"
	"regexp"
)

const CorrelationHeader = "X-Correlation-Id"

var validID = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)

// Bitta yaroqli sarlavha qayta ishlatiladi, aks holda yangi UUIDv4 (Nest correlationMiddleware).
func correlationID(header http.Header) string {
	if values := header.Values(CorrelationHeader); len(values) == 1 && validID.MatchString(values[0]) {
		return values[0]
	}
	var id [16]byte
	rand.Read(id[:])
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

// CorrelationID so‘rov sarlavhasidan Nest kabi ID chiqaradi: yaroqli bo‘lsa o‘zi, aks holda yangi UUIDv4.
func CorrelationID(header http.Header) string { return correlationID(header) }
