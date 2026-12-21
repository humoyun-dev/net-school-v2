// Package access foydalanuvchi ruxsatlarini tekshiradi (packages/domain/src/access ning Go ko‘rinishi).
package access

// Actor AuthGuard sessiyadan yig‘gan foydalanuvchi: tashkiloti, rollari va xonalari.
type Actor struct {
	UserID         string
	OrganizationID string
	Assignments    []Assignment
	RoomIDs        []string
}

// Assignment bitta rol. SiteID nil bo‘lsa, rol butun tashkilotga tegishli.
// OrganizationID: aktorda foydalanuvchining tashkiloti (DB tashqi kaliti shuni kafolatlaydi), Target.Role da berilayotgan rolning tashkiloti.
type Assignment struct {
	Role           string
	OrganizationID string
	SiteID         *string
}
