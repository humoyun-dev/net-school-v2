package web

import (
	"path"
	"strings"
)

// contentType send `type()`: mime-types `contentType(extname)`. Jadval mime_gen.go da (node scripts/migration/mime-table.mjs),
// kengaytma kichik harfga o‘tkaziladi, noma’lum kengaytma `application/octet-stream`.
func contentType(name string) string {
	if t, ok := mimeTypes[strings.ToLower(path.Ext(name))]; ok {
		return t
	}
	return "application/octet-stream"
}
