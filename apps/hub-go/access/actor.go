// Package access foydalanuvchi ruxsatlarini tekshiradi (packages/domain/src/access ning Go ko‘rinishi).
package access

// Actor AuthGuard sessiyadan yig‘gan foydalanuvchi: tashkiloti, rollari va xonalari.
type Actor struct {
	UserID         string
	OrganizationID string
	Assignments    []Assignment
	RoomIDs        []string
	// Central P3c: markaz amali. Faqat kampus executor’i qo‘yadi; sessiyadan yig‘ilgan aktorda doim nil.
	Central *CentralActor
	// Automatic hubning o‘zi boshlagan amal (ADR 0034): bazada administrator nomida, auditda alohida belgi bilan.
	Automatic bool
}

// CentralActor amalni so‘ragan markaz foydalanuvchisi (audit details `centralActor`).
type CentralActor struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Stamp markaz amali bo‘lsa audit details’ga `centralActor` qo‘shadi (Nest `ctx.centralActor`).
func (a Actor) Stamp(details map[string]any) map[string]any {
	if a.Central != nil {
		details["centralActor"] = a.Central
	}
	if a.Automatic {
		details["automatic"] = true
	}
	return details
}

// Assignment bitta rol. SiteID nil bo‘lsa, rol butun tashkilotga tegishli.
// OrganizationID: aktorda foydalanuvchining tashkiloti (DB tashqi kaliti shuni kafolatlaydi), Target.Role da berilayotgan rolning tashkiloti.
type Assignment struct {
	Role           string
	OrganizationID string
	SiteID         *string
}
