package access

import "slices"

// Target ruxsat tekshiriladigan obyekt (TS Target). SiteID nil — saytsiz; RoomID va OwnerUserID bo‘sh — berilmagan.
// Role role.assign / role.remove uchun berilayotgan yoki olinayotgan rol; uning OrganizationID Target’nikiga teng bo‘lishi shart.
type Target struct {
	OrganizationID string
	SiteID         *string
	RoomID         string
	OwnerUserID    string
	Role           *Assignment
}

// Actions packages/domain/src/access/authorize.ts dagi Action turi bilan bir xil tartibda (vektor sinovi solishtiradi).
var Actions = []string{
	"organization.read",
	"site.create",
	"site.update",
	"site.read",
	"room.create",
	"room.update",
	"room.read",
	"room.assign_teacher",
	"user.create",
	"user.read",
	"role.assign",
	"role.remove",
	"audit.read",
	"device.read",
	"device.enroll",
	"device.manage",
	"site.configure_mesh",
	"lesson.start",
	"lesson.read",
	"lesson.end",
	"command.issue",
	"command.read",
	"help.clear",
	"remote.view",
	"remote.control",
	"remote.manage",
	"power.manage",
	"software.publish",
	"software.deploy",
	"policy.read",
	"policy.manage",
	"lesson.policy",
	"lesson.restart",
	"recording.view",
}

var knownAction = set(Actions...)

func set(items ...string) map[string]bool {
	out := make(map[string]bool, len(items))
	for _, item := range items {
		out[item] = true
	}
	return out
}

var siteAdminActions = set(
	"site.read", "room.create", "room.update", "room.read", "room.assign_teacher", "user.create", "user.read",
	"audit.read", "device.read", "device.enroll", "device.manage", "lesson.start", "lesson.read", "lesson.end",
	"command.issue", "command.read", "help.clear", "remote.view", "remote.control", "remote.manage", "power.manage",
	"policy.read", "policy.manage", "lesson.policy", "lesson.restart",
	// Ekran yozuvini ko‘rish: faqat maktab admini (o‘qituvchi va it_support’da yo‘q).
	"recording.view",
	// O‘rnatish bino darajasida; katalogga yuklash (software.publish) faqat org admin.
	"software.deploy",
)

// site.configure_mesh hech qaysi to‘plamda yo‘q: sayt → MeshCentral domain bog‘lanishi faqat org adminda.
var itSupportActions = set(
	"site.read", "room.read", "user.read", "device.read", "device.enroll", "lesson.read", "command.read",
	"power.manage", "policy.read", "policy.manage", "software.deploy",
)

var teacherRoomActions = set("room.read", "device.read", "lesson.start", "lesson.read", "command.read", "policy.read")

// Faqat o‘z darsida: boshqa teacher darsini yopish, unga buyruq berish, yordam so‘rovini yopish yoki masofaviy sessiya ochish mumkin emas.
var teacherOwnerActions = set(
	"lesson.end", "command.issue", "help.clear", "remote.view", "remote.control", "lesson.policy", "lesson.restart",
)

// Authorize sof qoida: rad etish default; har ruxsat aniq rol va ko‘lamdan kelib chiqadi.
// shortcut: noma’lum action rad etiladi (TS’da bunday action turi yo‘q; u yerda org admin har qanday satrga ruxsat olardi).
func Authorize(a Actor, action string, t Target) bool {
	if !knownAction[action] || a.OrganizationID != t.OrganizationID {
		return false
	}
	var own []Assignment
	for _, x := range a.Assignments {
		if x.OrganizationID == a.OrganizationID {
			own = append(own, x)
		}
	}
	if len(own) == 0 {
		return false
	}
	if action == "organization.read" {
		return true
	}
	if t.Role != nil && t.Role.OrganizationID != t.OrganizationID {
		return false
	}
	for _, x := range own {
		if x.Role == RoleSchoolAdmin && x.SiteID == nil {
			return true
		}
	}
	if t.SiteID == nil {
		return false
	}
	for _, x := range own {
		if x.SiteID == nil || *x.SiteID != *t.SiteID {
			continue
		}
		switch x.Role {
		case RoleSchoolAdmin:
			if siteAdminActions[action] {
				return true
			}
			if (action == "role.assign" || action == "role.remove") && t.Role != nil &&
				t.Role.SiteID != nil && *t.Role.SiteID == *t.SiteID && t.Role.Role != RoleSchoolAdmin {
				return true
			}
		case RoleITSupport:
			if itSupportActions[action] {
				return true
			}
		case RoleTeacher:
			if action == "site.read" {
				return true
			}
			inRoom := t.RoomID != "" && slices.Contains(a.RoomIDs, t.RoomID)
			if inRoom && teacherRoomActions[action] {
				return true
			}
			if inRoom && teacherOwnerActions[action] && t.OwnerUserID != "" && t.OwnerUserID == a.UserID {
				return true
			}
		}
	}
	return false
}
