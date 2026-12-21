package access

import "slices"

// Roles packages/domain/src/access/roles.ts dagi ROLES bilan bir xil tartibda.
var Roles = []string{RoleSchoolAdmin, RoleTeacher, RoleITSupport, RoleStudent}

const (
	RoleSchoolAdmin = "school_admin"
	RoleTeacher     = "teacher"
	RoleITSupport   = "it_support"
	RoleStudent     = "student"
)

// IsRole roleSchema (zod enum) ga kiradimi.
func IsRole(s string) bool { return slices.Contains(Roles, s) }
