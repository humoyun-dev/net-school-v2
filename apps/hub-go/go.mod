module github.com/humoyun-dev/net-school/apps/hub-go

go 1.26.0

// MeshCentral (certoperations.js) seriya raqamini o‘nlik satr qilib beradi, forge uni hex deb o‘qiydi: har sertifikatning ~0,47 % ida
// INTEGER manfiy chiqadi va Go 1.23+ uni o‘qimaydi. Faqat o‘qishga ruxsat: zanjir va host tekshiruvi o‘zgarmaydi.
// shortcut: keyingi Go versiyalari bu GODEBUG ni olib tashlashi mumkin, o‘shanda MeshCentral sertifikati qayta yaratiladi.
godebug x509negativeserial=1

require (
	github.com/gorilla/websocket v1.5.4-0.20250319132907-e064f32e3674
	github.com/lib/pq v1.12.3
	golang.org/x/crypto v0.61.0
	golang.org/x/net v0.65.0
	golang.org/x/text v0.45.0
)
