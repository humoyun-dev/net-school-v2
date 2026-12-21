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
type Assignment struct {
	Role   string
	SiteID *string
}
