// netschool-admin — hub’ning oflayn boshqaruv buyruqlari (apps/api/src/cli): buyruqlar, chiqish kodlari va matnlar
// NestJS’niki. Sozlama API bilan bir xil muhit o‘zgaruvchilaridan (`_FILE` — Docker secret), farqi: migratsiyalar papkasi
// HUB_MIGRATIONS_DIR. Parol faqat stdout’ga bir marta chiqadi; DSN, parol va token xato matniga tushmaydi.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/humoyun-dev/net-school/apps/hub-go/campus"
	"github.com/humoyun-dev/net-school/apps/hub-go/devices"
	"github.com/humoyun-dev/net-school/apps/hub-go/internal/env"
	"github.com/humoyun-dev/net-school/apps/hub-go/meshcentral"
	"github.com/humoyun-dev/net-school/apps/hub-go/migrate"
	"github.com/lib/pq"
)

const usage = `usage: netschool-admin <command>
  migrate
  bootstrap --org <name> --site <name> --admin <username> [--display-name <name>]
  reset-password <username>
  mesh-agent-installer --site <name> --arch x64|arm64 --out <file>
  campus-join --token <token>
`

type cliEnv struct {
	db         *sql.DB
	migrations string
	stdout     io.Writer
	// meshAgents nil — MeshCentral sozlanmagan.
	meshAgents devices.MeshAgentSource
	// campus nil — standalone hub.
	campus *campus.Config
}

func main() {
	os.Exit(run(context.Background(), os.Args[1:], os.Getenv, os.Stdout, os.Stderr))
}

// run main.ts: muhitni o‘qiydi, bazaga ulanadi va buyruqni bajaradi. Chiqish kodi: 0 muvaffaqiyat, 1 noto‘g‘ri
// foydalanish, topilmadi yoki xato; 2 holat ruxsat bermaydi.
func run(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	fail := func(err error) int {
		fmt.Fprintf(stderr, "netschool-admin: %v\n", err)
		return 1
	}
	dsn, err := env.Read(getenv, "DATABASE_URL")
	if err != nil {
		return fail(err)
	}
	if dsn == "" {
		fmt.Fprint(stderr, "DATABASE_URL or DATABASE_URL_FILE is required\n")
		return 1
	}
	agents, err := meshAgents(getenv)
	if err != nil {
		return fail(err)
	}
	config, problems, err := campus.LoadConfig(getenv)
	if err != nil {
		return fail(err)
	}
	if len(problems) > 0 {
		fmt.Fprintf(stderr, "Invalid configuration: %s\n", strings.Join(problems, "; "))
		return 1
	}
	connector, err := pq.NewConnector(dsn)
	if err != nil {
		// Parser xatosi butun DSN’ni (parol bilan) qaytarishi mumkin.
		return fail(errors.New("DATABASE_URL is not a valid PostgreSQL connection string"))
	}
	db := sql.OpenDB(connector)
	defer db.Close()
	code, err := execute(ctx, args, cliEnv{db: db, migrations: getenv("HUB_MIGRATIONS_DIR"), stdout: stdout,
		meshAgents: agents, campus: config})
	if err != nil {
		return fail(err)
	}
	return code
}

// meshAgents faqat mesh-agent-installer uchun; to‘rtala qiymat bo‘lmasa sozlanmagan (xato emas).
func meshAgents(getenv func(string) string) (devices.MeshAgentSource, error) {
	options := meshcentral.Options{URL: getenv("MESHCENTRAL_URL")}
	if options.URL == "" {
		return nil, nil
	}
	var ca string
	for name, value := range map[string]*string{"MESHCENTRAL_USERNAME": &options.Username,
		"MESHCENTRAL_PASSWORD": &options.Password, "MESHCENTRAL_CA": &ca} {
		var err error
		if *value, err = env.Read(getenv, name); err != nil || *value == "" {
			return nil, err
		}
	}
	options.CA = []byte(ca)
	return meshcentral.AgentSource{Options: options}, nil
}

// execute run.ts: har buyruqdan (noma’lumidan ham) oldin migratsiya.
func execute(ctx context.Context, args []string, e cliEnv) (int, error) {
	if e.migrations == "" {
		return 1, errors.New("HUB_MIGRATIONS_DIR is required")
	}
	if err := migrate.Up(ctx, e.db, e.migrations); err != nil {
		return 1, err
	}
	var command string
	if len(args) > 0 {
		command, args = args[0], args[1:]
	}
	switch command {
	case "migrate":
		fmt.Fprint(e.stdout, "migrations applied\n")
		return 0, nil
	case "bootstrap":
		return bootstrap(ctx, args, e)
	case "reset-password":
		return resetPassword(ctx, args, e)
	case "mesh-agent-installer":
		return meshAgentInstaller(ctx, args, e)
	case "campus-join":
		return campusJoin(ctx, args, e)
	}
	fmt.Fprint(e.stdout, usage)
	return 1, nil
}
