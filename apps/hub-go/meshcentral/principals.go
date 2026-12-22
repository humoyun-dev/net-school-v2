package meshcentral

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// MeshCentral device rights bitlari (upstream meshuser.js:40-64).
const (
	rightRemoteControl  = 0x00000008
	rightRemoteViewOnly = 0x00000100
	rightNoTerminal     = 0x00000200
	rightNoFiles        = 0x00000400
	rightNoAMT          = 0x00000800
	rightNoRegistry     = 0x00400000
	rightNoSoftware     = 0x00800000
)

// Sessiya principal’i faqat desktop oladi: terminal, fayllar, AMT, registry va software tunnellari yopiq.
const (
	ControlRights = rightRemoteControl | rightNoTerminal | rightNoFiles | rightNoAMT | rightNoRegistry | rightNoSoftware
	ViewRights    = ControlRights | rightRemoteViewOnly
)

// Site huquqlari (meshuser.js SITERIGHT_*): principal guruh yarata olmaydi, sozlamalarni o‘zgartira olmaydi, qurilma qo‘sha
// olmaydi. siteadmin: 0 bularni ochiq qoldirardi (createmesh faqat NONEWGROUPS’ni tekshiradi).
const principalSiteRights = 0x00000040 | 0x00000400 | 0x00001000

func rightsFor(mode string) int {
	if mode == "view" {
		return ViewRights
	}
	return ControlRights
}

// GeneratePassword password.ts: 256 bit entropiya; "-Aa1" qat’iy passwordRequirements uchun har sinfdan belgi kafolatlaydi.
func GeneratePassword() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:]) + "-Aa1"
}

// SessionPrincipalPrefix per-sessiya principal username’i shu prefiks + NetSchool sessiya id’si.
const SessionPrincipalPrefix = "ns-sess-"

// MeshCentral username’iga mos, '/' va bo‘shliqsiz sessiya id’si (API doim UUID beradi).
var sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// Principal spec §5.2: har masofaviy sessiya uchun qisqa umrli, faqat bitta node’ga ruxsatli MeshCentral hisobi.
type Principal struct {
	UserID, Username, Password, NodeID string
	Rights                             int
}

// ListedPrincipal ro‘yxatdagi sessiya principal’i.
type ListedPrincipal struct{ UserID, SessionID string }

// Principals principals.ts MeshCentralPrincipals.
type Principals struct{ Client Requester }

func (p Principals) Create(ctx context.Context, device UpstreamRef, mode, sessionID string) (Principal, error) {
	if !sessionIDPattern.MatchString(sessionID) {
		return Principal{}, errors.New("Invalid session id for a MeshCentral principal")
	}
	username := SessionPrincipalPrefix + sessionID
	// MeshCentral user id’dagi nomni kichik harfga o‘tkazadi (name esa asl holida qoladi).
	pr := Principal{UserID: "user/" + device.DomainID + "/" + strings.ToLower(username), Username: username,
		Password: GeneratePassword(), NodeID: FormatNodeID(device), Rights: rightsFor(mode)}
	// randomPassword yuborilmaydi: server unda parolni o‘zinikiga almashtiradi (meshuser.js serverCommandAddUser).
	if _, err := p.Client.Request(ctx, "adduser", map[string]any{"username": username, "pass": pr.Password, "siteadmin": principalSiteRights}, false); err != nil {
		return Principal{}, err
	}
	if _, err := p.Client.Request(ctx, "adddeviceuser", map[string]any{"userids": []string{pr.UserID}, "nodeid": pr.NodeID, "rights": pr.Rights}, false); err != nil {
		p.Revoke(context.WithoutCancel(ctx), pr.UserID)
		return Principal{}, err
	}
	return pr, nil
}

// ListSessionPrincipals qayta ishga tushganda yetim principal’larni topish uchun: faqat prefiksli user’lar.
// `users` muvaffaqiyatda tag bilan, huquq yetmasa responseid bilan rad javobi keladi.
func (p Principals) ListSessionPrincipals(ctx context.Context) ([]ListedPrincipal, error) {
	msg, err := p.Client.Request(ctx, "users", nil, true)
	if err != nil {
		return nil, err
	}
	var reply struct {
		Users []map[string]any `json:"users"`
	}
	json.Unmarshal(msg, &reply)
	found := []ListedPrincipal{}
	for _, user := range reply.Users {
		id, ok1 := user["_id"].(string)
		name, ok2 := user["name"].(string)
		if !ok1 || !ok2 || !strings.HasPrefix(name, SessionPrincipalPrefix) {
			continue
		}
		if sessionID := strings.TrimPrefix(name, SessionPrincipalPrefix); sessionIDPattern.MatchString(sessionID) {
			found = append(found, ListedPrincipal{UserID: id, SessionID: sessionID})
		}
	}
	return found, nil
}

// Revoke yo‘q user muvaffaqiyat hisoblanadi.
func (p Principals) Revoke(ctx context.Context, userID string) error {
	_, err := p.Client.Request(ctx, "deleteuser", map[string]any{"userid": userID}, false)
	if rejected(err, "User does not exists") {
		return nil
	}
	return err
}

// MeshCentral qurilma guruhi (mesh): agentlar shu guruhga o‘rnatiladi. meshtype 2 — agent guruhi.
const agentGroup = 2

func findDeviceGroup(ctx context.Context, client Requester, name string) (string, error) {
	msg, err := client.Request(ctx, "meshes", nil, true)
	if err != nil {
		return "", err
	}
	var reply struct {
		Meshes []struct {
			ID    string  `json:"_id"`
			Name  string  `json:"name"`
			MType float64 `json:"mtype"`
		} `json:"meshes"`
	}
	json.Unmarshal(msg, &reply)
	for _, m := range reply.Meshes {
		if m.Name == name && m.MType == agentGroup {
			return m.ID, nil
		}
	}
	return "", nil
}

// EnsureDeviceGroup shu nomdagi agent guruhi bo‘lsa o‘sha, bo‘lmasa yangisi (service account huquqi bilan).
func EnsureDeviceGroup(ctx context.Context, client Requester, name string) (string, error) {
	if found, err := findDeviceGroup(ctx, client, name); err != nil || found != "" {
		return found, err
	}
	msg, err := client.Request(ctx, "createmesh", map[string]any{"meshname": name, "meshtype": agentGroup}, false)
	if err != nil {
		return "", err
	}
	var created struct {
		MeshID *string `json:"meshid"`
	}
	if json.Unmarshal(msg, &created) != nil || created.MeshID == nil {
		return "", newError(CodeInvalidMessage, "createmesh without meshid")
	}
	return *created.MeshID, nil
}

// MeshCentral agenttypes.js: 4 — Windows x86-64, 43 — Windows ARM-64. O‘rnatuvchiga guruhning .msh’i joylanadi.
var windowsAgentID = map[string]string{"x64": "4", "arm64": "43"}

// AgentDownloadPath device-groups.ts agentDownloadPath: faqat default domain guruhlari.
func AgentDownloadPath(meshid, arch string) (string, error) {
	rest, ok := strings.CutPrefix(meshid, "mesh//")
	if !ok || rest == "" {
		return "", newError(CodeScopeDenied, "Only device groups of the default domain are supported")
	}
	return "/meshagents?id=" + windowsAgentID[arch] + "&meshid=" + encodeURIComponent(rest) + "&installflags=0", nil
}

// encodeURIComponent JS `encodeURIComponent`: harf, raqam va `-_.!~*'()` dan boshqasi kodlanadi.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}
