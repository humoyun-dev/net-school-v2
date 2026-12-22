package campus

// campus-package.fetcher.ts: software amali paketini kampus katalogiga keltiradi. Markazdan imzoli GET bilan vaqtinchalik
// faylga, hajm va SHA-256 amaldagi qiymat bilan solishtiriladi, keyin faqat software.Upload (kampusning o‘z qoidalari).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"

	"github.com/humoyun-dev/net-school/apps/hub-go/access"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/receive"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/uuid"
	"github.com/humoyun-dev/net-school/apps/hub-go/software"
)

// fetched packageID yoki (status, code) natija.
type fetched struct{ packageID, status, code string }

func (s *School) fetch(ctx context.Context, actor *access.Actor, corr string, pkg packageRef) (fetched, error) {
	lock, _ := s.fetches.LoadOrStore(pkg.sha256, &sync.Mutex{})
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()
	catalogued := func() (id string, err error) {
		err = s.db.QueryRowContext(ctx, `SELECT id FROM software_packages WHERE organization_id = $1 AND sha256 = $2 AND retired_at IS NULL LIMIT 1`,
			actor.OrganizationID, pkg.sha256).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			err = nil
		}
		return id, err
	}
	if id, err := catalogued(); err != nil || id != "" {
		return fetched{packageID: id}, err
	}
	config := s.software.Config
	if config == nil {
		return fetched{status: "rejected", code: "capability_unavailable"}, nil
	}
	// Kampus chegarasidan katta paket yuklanmaydi: Upload baribir shu kod bilan rad etardi.
	if pkg.size > config.MaxBytes {
		return fetched{status: "rejected", code: "package_invalid"}, nil
	}
	l, err := s.link(ctx)
	if err != nil {
		return fetched{}, err
	}
	if l == nil {
		return fetched{}, errors.New("campus is not joined")
	}
	signer, err := s.signer(l)
	if err != nil {
		return fetched{}, err
	}
	res, err := s.client.signed(ctx, signer, http.MethodGet, "/api/v1/campus/packages/"+pkg.sha256, nil)
	if err != nil {
		return fetched{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		// 403 — markaz bu paketni shu hub’ga bermaydi: qayta urinish befoyda.
		if res.StatusCode == http.StatusForbidden {
			return fetched{status: "failed", code: "download_denied"}, nil
		}
		return fetched{}, fmt.Errorf("central hub answered %d to the package download", res.StatusCode)
	}
	if err := os.MkdirAll(config.Dir, 0o755); err != nil {
		return fetched{}, err
	}
	temp := filepath.Join(config.Dir, ".central-"+uuid.New())
	defer os.Remove(temp)
	got, err := receive.File(res.Body, temp, pkg.size, 0)
	if err != nil {
		return fetched{}, err
	}
	if got.TooLarge || got.Size != pkg.size || got.SHA256 != pkg.sha256 {
		return fetched{status: "failed", code: "hash_mismatch"}, nil
	}
	file, err := os.Open(temp)
	if err != nil {
		return fetched{}, err
	}
	defer file.Close()
	added, err := s.software.Upload(ctx, actor, corr, software.Meta{Name: pkg.name, Version: pkg.version, FileName: pkg.fileName}, file)
	code, reason, refused := refusal(err)
	// Yuklash davomida shu fayl katalogga tushgan (qulf o‘tgan boshqa nusxa yoki admin): mavjud paket bilan davom etiladi.
	if reason == "package_exists" {
		if id, err := catalogued(); err != nil || id != "" {
			return fetched{packageID: id}, err
		}
	}
	switch {
	case refused:
		// Kampus qoidasi rad etdi (fayl formati, imzo, hajm — validation_failed).
		if code == "validation_failed" {
			code = "package_invalid"
		} else if reason != "" {
			code = reason
		}
		return fetched{status: "rejected", code: code}, nil
	case err != nil:
		return fetched{}, err
	}
	return fetched{packageID: added.ID}, nil
}
