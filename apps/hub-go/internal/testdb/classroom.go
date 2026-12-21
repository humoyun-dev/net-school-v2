package testdb

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"testing"
	"time"
)

// Classroom bitta tashkilot, bino va ikki xona; foydalanuvchilar faqat identifikator (access paketiga bog‘lanmaydi).
// Teacher va Peer Room’ga, OtherRoomTeacher OtherRoom’ga a’zo; SiteAdmin, Admin va Student hech bir xonaga a’zo emas.
type Classroom struct {
	DB                                                         *sql.DB
	Org, Site, OtherSite, Room, OtherRoom                      string
	Teacher, Peer, OtherRoomTeacher, SiteAdmin, Admin, Student string
}

func scan(t *testing.T, db *sql.DB, q string, args ...any) string {
	t.Helper()
	var id string
	if err := db.QueryRow(q, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func exec(t *testing.T, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

// NewClassroom migratsiyalangan bo‘sh bazada sinf muhitini yaratadi.
func NewClassroom(t *testing.T) *Classroom {
	t.Helper()
	db := New(t)
	c := &Classroom{DB: db}
	c.Org = scan(t, db, `INSERT INTO organizations (name) VALUES ('Maktab') RETURNING id`)
	c.Site = scan(t, db, `INSERT INTO sites (organization_id, name) VALUES ($1, 'A bino') RETURNING id`, c.Org)
	c.OtherSite = scan(t, db, `INSERT INTO sites (organization_id, name) VALUES ($1, 'B bino') RETURNING id`, c.Org)
	c.Room = scan(t, db, `INSERT INTO rooms (organization_id, site_id, name) VALUES ($1, $2, '101') RETURNING id`, c.Org, c.Site)
	c.OtherRoom = scan(t, db, `INSERT INTO rooms (organization_id, site_id, name) VALUES ($1, $2, '102') RETURNING id`, c.Org, c.Site)
	user := func(name, role string, site *string, rooms ...string) string {
		id := scan(t, db, `INSERT INTO users (organization_id, username, display_name, password_hash) VALUES ($1, $2, $2, 'x') RETURNING id`, c.Org, name)
		exec(t, db, `INSERT INTO role_assignments (organization_id, user_id, role, site_id) VALUES ($1, $2, $3, $4)`, c.Org, id, role, site)
		for _, room := range rooms {
			exec(t, db, `INSERT INTO room_memberships (organization_id, room_id, user_id) VALUES ($1, $2, $3)`, c.Org, room, id)
		}
		return id
	}
	c.Teacher = user("teacher", "teacher", &c.Site, c.Room)
	c.Peer = user("peer", "teacher", &c.Site, c.Room)
	c.OtherRoomTeacher = user("other", "teacher", &c.Site, c.OtherRoom)
	c.SiteAdmin = user("site-admin", "school_admin", &c.Site)
	c.Admin = user("admin", "school_admin", nil)
	c.Student = user("student", "student", &c.Site)
	return c
}

// Device xonadagi (bo‘sh bo‘lsa xonasiz) faol qurilma qo‘shadi. heartbeat nil bo‘lmasa online hisoblash uchun yoziladi.
func (c *Classroom) Device(t *testing.T, room string, heartbeat *time.Time) string {
	t.Helper()
	raw := make([]byte, 32)
	rand.Read(raw)
	sum := sha256.Sum256(raw)
	var roomID any
	if room != "" {
		roomID = room
	}
	return scan(t, c.DB, `INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint, last_heartbeat_at)
		VALUES ($1, $2, $3, 'pc', $4, $5, $6) RETURNING id`, c.Org, c.Site, roomID, raw, hex.EncodeToString(sum[:]), heartbeat)
}

// Lesson faol dars qo‘shadi va xonadagi faol qurilmalarni unga biriktiradi.
func (c *Classroom) Lesson(t *testing.T, room, teacher string, at time.Time) string {
	t.Helper()
	id := scan(t, c.DB, `INSERT INTO lessons (organization_id, site_id, room_id, teacher_user_id, started_at, scheduled_end_at)
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, c.Org, c.Site, room, teacher, at, at.Add(90*time.Minute))
	exec(t, c.DB, `INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id, joined_at)
		SELECT $1, id, organization_id, site_id, $3 FROM devices WHERE room_id = $2 AND retired_at IS NULL`, id, room, at)
	return id
}

// NewRoom Site’da yangi xona qo‘shadi va berilgan foydalanuvchilarni unga a’zo qiladi (poyga sinovlari har yurishda yangi xona oladi).
func (c *Classroom) NewRoom(t *testing.T, name string, members ...string) string {
	t.Helper()
	room := scan(t, c.DB, `INSERT INTO rooms (organization_id, site_id, name) VALUES ($1, $2, $3) RETURNING id`, c.Org, c.Site, name)
	for _, user := range members {
		exec(t, c.DB, `INSERT INTO room_memberships (organization_id, room_id, user_id) VALUES ($1, $2, $3)`, c.Org, room, user)
	}
	return room
}
