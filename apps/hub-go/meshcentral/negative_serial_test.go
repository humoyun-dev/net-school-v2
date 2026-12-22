package meshcentral

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// issue ECDSA sertifikat beradi. Go manfiy seriya yaratmaydi: `negative` bo‘lsa musbat seriyaning yuqori bayti TBS da 0xFF ga
// almashtiriladi va sertifikat qayta imzolanadi (repoda maxfiy kalit yo‘q, hammasi sinov paytida yaratiladi).
func issue(t *testing.T, tmpl, parent *x509.Certificate, pub *ecdsa.PublicKey, signer *ecdsa.PrivateKey, negative bool) []byte {
	t.Helper()
	tmpl.SerialNumber = big.NewInt(0x7f010203)
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, pub, signer)
	if err != nil {
		t.Fatal(err)
	}
	if !negative {
		return der
	}
	var cert struct {
		TBS       asn1.RawValue
		Algorithm pkix.AlgorithmIdentifier
		Signature asn1.BitString
	}
	if _, err := asn1.Unmarshal(der, &cert); err != nil {
		t.Fatal(err)
	}
	at := bytes.Index(cert.TBS.FullBytes, []byte{0x02, 0x04, 0x7f, 0x01, 0x02, 0x03})
	if at < 0 {
		t.Fatal("seriya baytlari topilmadi")
	}
	cert.TBS.FullBytes[at+2] = 0xff
	digest := sha256.Sum256(cert.TBS.FullBytes)
	signature, err := ecdsa.SignASN1(rand.Reader, signer, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	cert.Signature = asn1.BitString{Bytes: signature, BitLength: 8 * len(signature)}
	if der, err = asn1.Marshal(cert); err != nil {
		t.Fatal(err)
	}
	return der
}

// MeshCentral sertifikatining seriyasi manfiy bo‘lishi mumkin (go.mod dagi `godebug` izohi). Klient ulanadi, lekin begona CA va
// boshqa host nomi avvalgidek rad etiladi.
func TestClientNegativeSerialCertificates(t *testing.T) {
	for _, c := range []struct {
		name                 string
		caNegative, negative bool
	}{{"manfiy CA", true, false}, {"manfiy server sertifikati", false, true}, {"ikkalasi manfiy", true, true}} {
		t.Run(c.name, func(t *testing.T) {
			caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			caTemplate := &x509.Certificate{Subject: pkix.Name{CommonName: "MeshCentral root"}, NotBefore: time.Now().Add(-time.Hour),
				NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
			ca := issue(t, caTemplate, caTemplate, &caKey.PublicKey, caKey, c.caNegative)
			leaf := issue(t, &x509.Certificate{Subject: pkix.Name{CommonName: "127.0.0.1"}, NotBefore: time.Now().Add(-time.Hour),
				NotAfter: time.Now().Add(time.Hour), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
				ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}, caTemplate, &leafKey.PublicKey, caKey, c.negative)

			listener, err := tls.Listen("tcp", "127.0.0.1:0",
				&tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{leaf, ca}, PrivateKey: leafKey}}})
			if err != nil {
				t.Fatal(err)
			}
			server := &http.Server{ErrorLog: log.New(io.Discard, "", 0), Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				conn.WriteJSON(map[string]any{"action": "serverinfo", "serverinfo": map[string]any{}})
				for {
					if _, _, err := conn.ReadMessage(); err != nil {
						return
					}
				}
			})}
			go server.Serve(listener)
			t.Cleanup(func() { server.Close() })

			trusted := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca})
			connect := func(root []byte, serverName string) error {
				client, err := NewClient(Options{URL: "wss://" + listener.Addr().String() + "/control.ashx", ServerName: serverName,
					CA: root, ConnectTimeout: 2 * time.Second})
				if err != nil {
					return err
				}
				defer client.Close()
				return client.Connect()
			}
			if err := connect(trusted, ""); err != nil {
				t.Fatalf("to‘g‘ri CA: %v", err)
			}
			if err := connect(foreignCA(t), ""); CodeOf(err) != CodeTLSFailed {
				t.Fatalf("begona CA: %v", err)
			}
			if err := connect(trusted, "boshqa.example"); CodeOf(err) != CodeTLSFailed {
				t.Fatalf("boshqa host: %v", err)
			}
		})
	}
}
