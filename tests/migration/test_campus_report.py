import contextlib
import csv
import io
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/migration"))
import campus_report  # noqa: E402

COLUMNS = ["kind", "room_id", "lesson_id", "command_id", "type", "issued_at", "device_id", "sent_at", "acknowledged_at",
           "finished_at", "status", "r_acknowledged", "r_succeeded", "r_failed", "r_ack_after_final", "lesson_room_id",
           "device_room_id", "total", "window_from", "window_to"]
T0 = datetime(2026, 12, 20, 9, 0, 0, tzinfo=timezone.utc)
ROOM, OTHER_ROOM, LESSON, COMMAND = ("00000000-0000-4000-8000-00000000%04d" % n for n in (1, 2, 3, 4))
RELEASE = ["--hub", "1.0.0", "--student", "1.0.0", "--teacher", "1.0.0"]
PROTOCOL = "results/2026-12-20-f01-manual.md"


def iso(seconds):
    return (T0 + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S.%f") + "Z"


def device(n):
    return "10000000-0000-4000-8000-%012d" % n


def target(n, *, issued=60, ack=60.03, status="succeeded", command=COMMAND, room=ROOM, **over):
    row = dict(kind="target", room_id=room, lesson_id=LESSON, command_id=command, type="message.show",
               issued_at=iso(issued), device_id=device(n), sent_at=iso(issued + 0.01),
               acknowledged_at=iso(ack) if ack is not None else "", finished_at=iso(ack + 0.05) if ack is not None else "",
               status=status, r_acknowledged=1 if ack is not None else 0,
               r_succeeded=1 if status == "succeeded" else 0, r_failed=0, r_ack_after_final=0,
               lesson_room_id=room, device_room_id=room, total="", window_from=iso(0), window_to=iso(120))
    row.update(over)
    return row


def missing(n, *, issued=60, room=ROOM, **over):
    """Dars a'zosi, lekin buyruq nishonlari orasida yo'q (SQL `missing` qatori)."""
    row = dict(kind="missing", room_id=room, lesson_id=LESSON, command_id=COMMAND, type="message.show",
               issued_at=iso(issued), device_id=device(n), status="missing", r_acknowledged=0, r_succeeded=0,
               r_failed=0, r_ack_after_final=0, lesson_room_id=room, device_room_id=room, window_from=iso(0),
               window_to=iso(120))
    row.update(over)
    return dict.fromkeys(COLUMNS, "") | row


class ReportTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        patch = unittest.mock.patch.dict(os.environ, {"NETSCHOOL_LAB_EVIDENCE": str(self.dir / "lab")})
        patch.start()
        self.addCleanup(patch.stop)
        self.clock = self.dir / "chrony.json"
        self.clock.write_text(json.dumps({"maxOffsetMs": 0.4, "hosts": ["hub-1", "driver-1"]}))

    def report(self, rows, total=None, name="report.csv", window=(0, 120)):
        path = self.dir / name
        with path.open("w", encoding="utf-8", newline="") as out:
            writer = csv.DictWriter(out, fieldnames=COLUMNS)
            writer.writeheader()
            writer.writerows(rows)
            if total is not False:
                writer.writerow(dict.fromkeys(COLUMNS, "") | dict(kind="total", total=len(rows) if total is None else total,
                                                                   window_from=iso(window[0]), window_to=iso(window[1])))
        return path

    def beats(self, devices, *, start=-60, end=300, stop_after=None, gaps="", name="beats.csv", skip=(), rooms=None):
        """Har qurilma 10 s da heartbeat yuboradi; stop_after dan keyin o'chadi, skip dagilar umuman yubormaydi."""
        path = self.dir / name
        with path.open("w", encoding="utf-8", newline="") as out:
            writer = csv.writer(out)
            writer.writerow(["device_id", "heartbeat_at", "polled_at", "room_id"])
            writer.writerow(["#start", "", iso(start), ""])
            for n in devices:
                if n in skip:
                    continue
                t = start
                while t <= (end if stop_after is None else stop_after):
                    writer.writerow([device(n), iso(t), iso(t + 1), (rooms or {}).get(n, ROOM)])
                    t += 10
            writer.writerow(["#end", "", iso(end), ""])
            writer.writerow(["#gaps", gaps, "", ""])
        return path

    def sends(self, sent=58, name="sends.csv", command=COMMAND):
        path = self.dir / name
        path.write_text(f"command_id,room_id,sent_at_ms,http202_ms\n{command},{ROOM},"
                        f"{(T0 + timedelta(seconds=sent)).timestamp() * 1000:.0f},12.5\n", encoding="utf-8")
        return path

    def run_report(self, report, beats, *, sends=None, scope="room", expect=0, environment="lab", extra=()):
        out = self.dir / "lab" / "out.json" if environment == "lab" else self.dir / "out.json"
        argv = [str(report), "--scope", scope, "--clock", str(self.clock), "--environment", environment,
                "--protocol", PROTOCOL, "--out", str(out), *RELEASE, *extra]
        if beats is not None:
            argv += ["--heartbeats", str(beats)]
        if sends is not None:
            argv += ["--sends", str(sends)]
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            try:
                code = campus_report.run(argv)
            except SystemExit as error:  # argparse: majburiy --heartbeats yo'q
                code = error.code
        self.assertEqual(code, expect, stderr.getvalue())
        self.stderr = stderr.getvalue()
        self.stop_file = out.with_name(out.stem + "-stop.json")
        if expect == 3:  # to'xtatish: dalil yoziladi (yozib bo'lmasa -stop.json qoladi)
            self.doc = json.loads(out.read_text()) if out.exists() else None
            return {s["id"]: s for s in self.doc["steps"]} if self.doc else None
        if expect:
            self.assertFalse(out.exists())
            return None
        self.doc = json.loads(out.read_text())
        return {s["id"]: s for s in self.doc["steps"]}

    def test_missing_receipts_count_as_lost(self):
        rows = [target(1), target(2), target(3, ack=None, status="sent")]
        steps = self.run_report(self.report(rows), self.beats([1, 2, 3]))
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"], steps["K10"]["observed"]), (1, 3, 2))
        self.assertEqual(steps["K10"]["status"], "partial")  # lab hech qachon passed emas
        self.assertFalse(steps["K10"]["details"]["withinLimit"])

    def test_offline_at_issue_excluded_from_denominator(self):
        rows = [target(1), target(2), target(3, ack=None, status="pending")]
        steps = self.run_report(self.report(rows), self.beats([1, 2, 3], skip=(3,)))
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"], steps["K10"]["observed"]), (0, 2, 2))
        self.assertEqual(steps["K10"]["details"]["offlineAtIssue"], 1)
        with (self.dir / "lab" / "out-rooms.csv").open() as handle:
            room = next(csv.DictReader(handle))
        self.assertEqual((room["offlineAtIssue"], room["online"], room["lost"]), ("1", "2", "0"))

    def test_report_long_after_window_uses_heartbeat_log(self):
        rows = [target(1), target(2), target(3)]
        # Hisobot 8 soatdan keyin yurdi: PC'lar o'chib bo'lgan, jurnal esa oyna oxirigacha davom etgan.
        late = self.beats([1, 2, 3], stop_after=130, end=8 * 3600)
        steps = self.run_report(self.report(rows), late)
        self.assertEqual((steps["K10"]["expected"], steps["K10"]["observed"]), (3, 3))
        self.assertEqual(steps["K10"]["details"]["offlineAtIssue"], 0)

    def test_missing_heartbeat_log_exits_2(self):
        report = self.report([target(1)])
        self.run_report(report, None, expect=2)
        self.run_report(report, self.dir / "yoq.csv", expect=2)

    def test_heartbeat_log_must_cover_the_window(self):
        report = self.report([target(1)])
        self.run_report(report, self.beats([1], start=30), expect=2)  # Oyna boshlanganidan keyin boshlangan
        self.run_report(report, self.beats([1], end=100), expect=2)  # Oyna tugamasdan to'xtagan
        self.run_report(report, self.beats([1], gaps=f"{iso(50)}/{iso(80)}"), expect=2)  # Oyna ichida uzilish
        self.run_report(report, self.beats([1], gaps=f"{iso(-50)}/{iso(-20)}"), expect=0)  # Oynadan oldingi uzilish zarar qilmaydi

    def test_heartbeat_log_without_end_row_exits_2(self):
        beats = self.beats([1])
        with beats.open(encoding="utf-8") as handle:
            kept = [line for line in handle if not line.startswith(("#end", "#gaps"))]
        beats.write_text("".join(kept))
        self.run_report(self.report([target(1)]), beats, expect=2)

    def test_latency_starts_at_driver_send(self):
        # Drayver yuborganidan 2 s o'tib issued_at qo'yilgan (B01 da p95 ~ 2,1 s); kvitansiya issued_at dan 30 ms keyin.
        rows = [target(1, issued=60, ack=60.03)]
        steps = self.run_report(self.report(rows), self.beats([1]), sends=self.sends(sent=58))
        self.assertAlmostEqual(steps["K02"]["value"], 2030, delta=1)
        self.assertEqual((steps["K02"]["expected"], steps["K02"]["observed"]), (1, 1))
        self.assertEqual(steps["K02"]["limit"], 50)

    def test_campus_scope_writes_k03(self):
        steps = self.run_report(self.report([target(1)]), self.beats([1]), sends=self.sends(), scope="campus")
        self.assertIn("K03", steps)
        self.assertNotIn("K02", steps)
        self.assertEqual(steps["K03"]["limit"], 250)

    def frames(self, rows, name="frames.csv"):
        """(qurilma, T0 dan soniya) → yuk generatorining kadr jurnali."""
        path = self.dir / name
        path.write_text("command_id,device_id,received_at_ms\n" + "".join(
            f"{COMMAND},{device(n)},{(T0 + timedelta(seconds=at)).timestamp() * 1000:.0f}\n" for n, at in rows), encoding="utf-8")
        return path

    @staticmethod
    def gate(expected, *frames):
        return (*(part for path in frames for part in ("--frames", str(path))), "--expect-targets", str(expected))

    def test_frames_give_the_delivery_split(self):
        rows = [target(1, ack=60.03), target(2, ack=60.05)]
        # Ikki yuk mashinasi: qayta ulanishdan keyingi takroriy kadrdan eng ertasi olinadi.
        first = self.frames([(1, 58.010), (1, 58.500)])
        second = self.frames([(2, 58.020)], name="frames-2.csv")
        steps = self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(), extra=self.gate(2, first, second))
        self.assertEqual(steps["K02"]["details"]["split"], {
            "http202P95Ms": 12.5, "frameP95Ms": 20.0, "ackP95Ms": 2050.0, "frames": 2, "framesMissing": 0,
            # CPU oynasi shundan olinadi: birinchi yuborishdan oxirgi ACK gacha.
            "window": {"from": (T0 + timedelta(seconds=58)).isoformat(), "to": (T0 + timedelta(seconds=60.05)).isoformat()}})

    def test_frames_need_the_send_log_and_a_sane_clock(self):
        report, beats = self.report([target(1)]), self.beats([1])
        self.run_report(report, beats, extra=self.gate(1, self.frames([(1, 58.01)])), expect=2)
        self.run_report(report, beats, sends=self.sends(), expect=2, extra=self.gate(1, self.frames([(1, 57.0)], name="early.csv")))
        self.assertIn("soat", self.stderr)

    def test_an_incomplete_run_writes_no_evidence(self):
        sends, full = self.sends(), self.frames([(1, 58.01), (2, 58.02)])
        report, both = self.report([target(1), target(2)]), self.beats([1, 2])

        def refused(reason, *, beats=both, report=report, extra=self.gate(2, full)):
            self.run_report(report, beats, sends=sends, extra=extra, expect=2)
            self.assertIn(reason, self.stderr)

        # Qurilma yo'qolgan: oflayn nishon maxrajdan chiqib ketadi, shuning uchun alohida tekshiriladi.
        refused("offlineAtIssue 1", beats=self.beats([1], name="one.csv"))
        refused("offlineAtIssue 1", report=self.report([target(1), target(2), target(3, ack=None, status="pending")],
                                                       name="three.csv"), beats=self.beats([1, 2], name="two.csv"))
        # fanout yarim yo'lda yiqilgan yoki xona kam: nishon soni yetmaydi.
        refused("expected 2", extra=self.gate(4, full))
        refused("framesMissing 1", extra=self.gate(2, self.frames([(1, 58.01)], name="lost.csv")))
        refused("--expect-targets", extra=("--frames", str(full)))
        refused("--expect-targets", extra=("--expect-targets", "2"))

    def test_no_sends_no_k02(self):
        steps = self.run_report(self.report([target(1), target(2)]), self.beats([1, 2]))
        self.assertEqual(sorted(steps), ["K10", "K11", "K12"])
        basis = steps["K10"]["details"]["issuedAtBased"]
        self.assertAlmostEqual(basis["rooms"][ROOM]["p95Ms"], 30, delta=1)

    def test_send_for_a_command_missing_from_the_report_exits_2(self):
        other = "00000000-0000-4000-8000-00000000ffff"
        self.run_report(self.report([target(1)]), self.beats([1]), sends=self.sends(command=other), expect=2)

    def test_negative_latency_exits_2(self):
        # Drayver soati hubdan oldinda: kvitansiya yuborishdan oldin kelgandek ko'rinadi.
        self.run_report(self.report([target(1)]), self.beats([1]), sends=self.sends(sent=61), expect=2)

    def test_foreign_room_counted(self):
        rows = [target(1), target(2, device_room_id=OTHER_ROOM), target(3, lesson_room_id="")]
        steps = self.run_report(self.report(rows), self.beats([1, 2, 3], rooms={2: OTHER_ROOM}))
        self.assertEqual((steps["K12"]["value"], steps["K12"]["expected"], steps["K12"]["observed"]), (2, 3, 3))

    def test_device_moved_since_the_heartbeat_log_exits_2(self):
        # Jurnal qurilmani A xonada ko'rgan, SQL esa hozir B xonada: K12 ni hozirgi xonadan hisoblab bo'lmaydi.
        rows = [target(1, device_room_id=OTHER_ROOM)]
        self.run_report(self.report(rows), self.beats([1]), expect=2)

    def test_device_with_two_rooms_in_the_log_exits_2(self):
        log = self.beats([1])
        with log.open("a", encoding="utf-8", newline="") as handle:
            csv.writer(handle).writerow([device(1), iso(5), iso(6), OTHER_ROOM])
        self.run_report(self.report([target(1)]), log, expect=2)

    def test_member_missing_from_the_fanout_counts_as_lost(self):
        # 30 a'zodan 29 tasiga nishon yaratilgan; 30-si `missing` qatori. Onlayn bo'lsa yo'qotilgan.
        rows = [target(n) for n in range(1, 30)] + [missing(30)]
        steps = self.run_report(self.report(rows), self.beats(range(1, 31)))
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"], steps["K10"]["observed"]), (1, 30, 29))
        self.assertEqual(steps["K10"]["details"]["missingTargets"], 1)
        self.assertEqual(steps["K10"]["details"]["lostDevices"], [device(30)])

    def test_missing_rows_of_commands_outside_the_send_log_are_ignored(self):
        # O'qituvchi buyrug'i tanlangan qurilmaga yuborilgan: 2-qurilma uning `missing` qatori, lekin fanout buyrug'i emas.
        other = "00000000-0000-4000-8000-000000000009"
        rows = [target(1), target(2), target(1, command=other, issued=70, ack=70.03), missing(2, command_id=other, issued=70)]
        steps = self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends())
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"], steps["K10"]["observed"]), (0, 3, 3))
        self.assertEqual(steps["K10"]["details"]["missingTargets"], 0)

    def test_missing_row_of_a_sent_command_still_counts_as_lost_with_the_send_log(self):
        rows = [target(1), missing(2)]
        steps = self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends())
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"]), (1, 2))

    def test_offline_member_missing_from_the_fanout_is_not_counted_lost(self):
        rows = [target(1), missing(2)]
        steps = self.run_report(self.report(rows), self.beats([1, 2], skip=(2,)))
        self.assertEqual((steps["K10"]["value"], steps["K10"]["expected"]), (0, 1))

    def test_target_answered_while_offline_at_issue_is_flagged(self):
        rows = [target(1), target(2)]
        steps = self.run_report(self.report(rows), self.beats([1, 2], skip=(2,)))
        self.assertEqual(steps["K10"]["details"]["offlineButAnswered"], [device(2)])

    def test_k10_to_k12_outside_lab_need_the_driver_log(self):
        extra = ["--conditions", json.dumps({"server": {"cores": 16, "ramGiB": 32}, "devices": ["pc-01"]})]
        self.run_report(self.report([target(1)]), self.beats([1]), environment="campus", extra=extra, expect=2)

    def test_existing_rooms_csv_is_refused_before_the_json_is_written(self):
        (self.dir / "lab").mkdir()
        (self.dir / "lab" / "out-rooms.csv").write_text("eski")
        self.run_report(self.report([target(1)]), self.beats([1]), expect=2)

    def test_duplicate_terminal_counted(self):
        rows = [target(1, r_succeeded=2), target(2, r_ack_after_final=1), target(3, r_succeeded=0, r_failed=1,
                                                                             status="failed"), target(4)]
        steps = self.run_report(self.report(rows), self.beats([1, 2, 3, 4]))
        self.assertEqual((steps["K11"]["value"], steps["K11"]["expected"]), (2, 4))
        self.assertEqual(steps["K10"]["value"], 0)  # failed ham yakuniy kvitansiya

    def test_empty_window_exits_2(self):
        self.run_report(self.report([]), self.beats([1]), expect=2)

    def test_window_with_only_offline_targets_exits_2(self):
        self.run_report(self.report([target(1, ack=None, status="pending")]), self.beats([1], skip=(1,)), expect=2)

    def test_truncated_csv_exits_2(self):
        rows = [target(1), target(2), target(3)]
        self.run_report(self.report(rows, total=4), self.beats([1, 2, 3]), expect=2)
        self.run_report(self.report(rows, total=False, name="nototal.csv"), self.beats([1, 2, 3]), expect=2)
        cut = self.report(rows, name="cut.csv")
        cut.write_text(cut.read_text()[:-40])  # Oxirgi qator va yarim jami qatori yo'q
        self.run_report(cut, self.beats([1, 2, 3]), expect=2)

    def test_room_p95_uses_percentile(self):
        # 20 qurilma, kechikish 1..20 ms: ceil(0.95*20) = 19-o'rin.
        rows = [target(n, issued=60, ack=60 + n / 1000) for n in range(1, 21)]
        steps = self.run_report(self.report(rows), self.beats(range(1, 21)), sends=self.sends(sent=60))
        room = steps["K02"]["details"]["rooms"][ROOM]
        self.assertAlmostEqual(room["p95Ms"], 19, delta=0.01)
        self.assertAlmostEqual(room["p99Ms"], 20, delta=0.01)
        self.assertAlmostEqual(room["maxMs"], 20, delta=0.01)
        self.assertEqual((room["n"], room["unanswered"], room["offlineAtIssue"]), (20, 0, 0))
        self.assertAlmostEqual(steps["K02"]["value"], 19, delta=0.01)

    def test_unanswered_device_blocks_k02(self):
        rows = [target(1), target(2, ack=None, status="sent")]
        steps = self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(sent=59))
        self.assertEqual((steps["K02"]["expected"], steps["K02"]["observed"]), (2, 1))
        self.assertEqual(steps["K02"]["details"]["rooms"][ROOM]["unanswered"], 1)

    def test_clean_campus_run_passes_and_a_lost_one_fails(self):
        extra = ["--conditions", json.dumps({"server": {"cores": 16, "ramGiB": 32}, "devices": ["pc-01", "pc-02"]})]
        steps = self.run_report(self.report([target(1, ack=60.01), target(2, ack=60.02)]), self.beats([1, 2]),
                                sends=self.sends(sent=60), environment="campus", extra=extra)
        self.assertEqual({k: v["status"] for k, v in steps.items()}, {"K02": "passed", "K10": "passed",
                                                                       "K11": "passed", "K12": "passed"})
        (self.dir / "out.json").unlink()
        (self.dir / "out-rooms.csv").unlink()
        lost = self.run_report(self.report([target(1), target(2, ack=None, status="sent")], name="r2.csv"),
                               self.beats([1, 2]), sends=self.sends(sent=60), environment="campus", extra=extra)
        self.assertEqual(lost["K10"]["status"], "failed")

    # --- G to'lqini: --wave, --rooms-file, to'xtatish (kod 3) ---
    def wave(self, rooms=(ROOM,), wave="G01", name="rooms.txt"):
        path = self.dir / name
        path.write_text("# to'lqin xonalari\n" + "\n".join(rooms) + "\n", encoding="utf-8")
        return ["--wave", wave, "--rooms-file", str(path)]

    def campus_extra(self, *more):
        conditions = {"server": {"cores": 16, "ramGiB": 32}, "devices": ["pc-01", "pc-02"]}
        return ["--conditions", json.dumps(conditions), *more]

    def test_wave_flags_are_in_help(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            campus_report.run(["--help"])
        for flag in ("--wave", "--rooms-file", "--files-lost"):
            self.assertIn(flag, out.getvalue())

    def test_isolated_interpreter_can_run_the_script(self):
        # wave-day.sh `python3 -I campus_report.py` ni chaqiradi: -I skript katalogini sys.path ga qo'shmaydi.
        import subprocess
        run = subprocess.run([sys.executable, "-I", str(ROOT / "scripts/migration/campus_report.py"), "--help"],
                             capture_output=True, encoding="utf-8")
        self.assertEqual(run.returncode, 0, run.stderr)
        for flag in ("--wave", "--rooms-file", "--heartbeats", "--sends", "--scope", "--clock", "--environment",
                     "--protocol", "--conditions", "--out", "--date", "--hub", "--student", "--teacher"):
            self.assertIn(flag, run.stdout)

    def test_clean_wave_is_labelled_and_never_closes_criteria_rows(self):
        steps = self.run_report(self.report([target(1, ack=60.01), target(2, ack=60.02)]), self.beats([1, 2]),
                                sends=self.sends(sent=60), environment="campus",
                                extra=self.campus_extra(*self.wave()))
        # G01 miqyosi: qadamlar `partial`, `passed` emas (checker faqat `passed` ni indeks qatoriga qabul qiladi).
        self.assertEqual({k: v["status"] for k, v in steps.items()},
                         {k: "partial" for k in ("K02", "K10", "K11", "K12")})
        for step in steps.values():
            self.assertEqual(step["details"]["wave"], {"id": "G01", "rooms": 1, "fullCampus": False})
        self.assertNotIn("stop", self.doc)
        self.assertEqual(steps["K10"]["value"], 0)

    def test_full_campus_wave_can_close_rows_only_with_every_room(self):
        rooms = ["20000000-0000-4000-8000-%012d" % n for n in range(100)]
        rows = [target(n, room=rooms[n - 1], ack=60.01) for n in range(1, 101)]
        spread = {n: rooms[n - 1] for n in range(1, 101)}
        steps = self.run_report(self.report(rows), self.beats(range(1, 101), rooms=spread), sends=self.sends(sent=60),
                                scope="campus", environment="campus", extra=self.campus_extra(*self.wave(rooms, "G05")))
        self.assertEqual({v["status"] for v in steps.values()}, {"passed"})
        self.assertEqual(steps["K10"]["details"]["wave"], {"id": "G05", "rooms": 100, "fullCampus": True})
        (self.dir / "out.json").unlink()
        (self.dir / "out-rooms.csv").unlink()
        part = rooms[:99]
        steps = self.run_report(self.report(rows[:99], name="r99.csv"), self.beats(range(1, 100), rooms=spread),
                                sends=self.sends(sent=60), scope="campus", environment="campus",
                                extra=self.campus_extra(*self.wave(part, "G05", name="r99.txt")))
        self.assertEqual({v["status"] for v in steps.values()}, {"partial"})

    def test_wave_stops_on_a_foreign_room_delivery(self):
        rows = [target(1), target(2, lesson_room_id=OTHER_ROOM)]
        steps = self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(sent=60), expect=3,
                                extra=self.wave())
        self.assertEqual(steps["K12"]["value"], 1)
        self.assertIs(self.doc["stop"], True)
        self.assertEqual([r["code"] for r in self.doc["stopReasons"]], ["wrong_room"])
        self.assertEqual(self.doc["stopReasons"][0]["step"], "K12")
        self.assertIn("TARQATISH TO'XTATILSIN", self.stderr)

    def test_wave_stops_on_a_duplicate_execution(self):
        rows = [target(1), target(2, r_succeeded=2)]
        self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(sent=60), expect=3, extra=self.wave())
        self.assertEqual([r["code"] for r in self.doc["stopReasons"]], ["duplicate_execution"])

    def test_wave_stops_on_lost_or_missing_messages(self):
        rows = [target(1), target(2, ack=None, status="sent"), missing(3)]
        self.run_report(self.report(rows), self.beats([1, 2, 3]), sends=self.sends(sent=60), expect=3, extra=self.wave())
        self.assertEqual([r["code"] for r in self.doc["stopReasons"]], ["data_loss"])
        self.assertEqual(self.doc["stopReasons"][0]["value"], 2)

    def test_wave_stops_on_a_reported_file_loss(self):
        extra = self.wave() + ["--files-lost", "2"]
        self.run_report(self.report([target(1)]), self.beats([1]), sends=self.sends(sent=60), expect=3, extra=extra)
        self.assertEqual([(r["code"], r["value"]) for r in self.doc["stopReasons"]], [("file_loss", 2)])

    def test_wave_lists_every_trigger(self):
        rows = [target(1, lesson_room_id=OTHER_ROOM, r_succeeded=2), target(2, ack=None, status="sent")]
        self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(sent=60), expect=3, extra=self.wave())
        self.assertEqual({r["code"] for r in self.doc["stopReasons"]}, {"wrong_room", "duplicate_execution", "data_loss"})

    def test_stop_survives_an_evidence_write_failure(self):
        bad = self.dir / "bad-clock.json"
        bad.write_text(json.dumps({"maxOffsetMs": -1, "hosts": ["hub-1"]}))
        self.clock = bad
        self.run_report(self.report([target(1), target(2, ack=None, status="sent")]), self.beats([1, 2]),
                        sends=self.sends(sent=60), expect=3, extra=self.wave())
        self.assertIsNone(self.doc)  # dalil yozilmadi
        self.assertIn("TARQATISH TO'XTATILSIN", self.stderr)
        self.assertIn("dalil yozilmadi", self.stderr)
        stop = json.loads(self.stop_file.read_text())
        self.assertEqual((stop["schema"], stop["stop"], [r["code"] for r in stop["stopReasons"]]),
                         ("netschool-stop/1", True, ["data_loss"]))
        self.assertIn("clock", stop["evidenceError"])

    def test_without_a_stop_an_evidence_write_failure_is_still_exit_2(self):
        bad = self.dir / "bad-clock.json"
        bad.write_text(json.dumps({"maxOffsetMs": -1, "hosts": ["hub-1"]}))
        self.clock = bad
        self.run_report(self.report([target(1)]), self.beats([1]), sends=self.sends(sent=60), expect=2, extra=self.wave())
        self.assertFalse(self.stop_file.exists())

    def test_a_stop_in_a_measured_room_wins_over_an_unmeasured_room(self):
        extra = self.wave((ROOM, OTHER_ROOM))
        rows = [target(1), target(2, lesson_room_id=OTHER_ROOM)]  # K12 ROOM da; OTHER_ROOM da buyruq yo'q
        self.run_report(self.report(rows), self.beats([1, 2]), sends=self.sends(sent=60), expect=3, extra=extra)
        self.assertIsNone(self.doc)  # qamrov to'liq emas: K dalili yo'q
        stop = json.loads(self.stop_file.read_text())
        self.assertEqual(([r["code"] for r in stop["stopReasons"]], stop["unmeasuredRooms"]), (["wrong_room"], [OTHER_ROOM]))
        self.assertIn(OTHER_ROOM, self.stderr)

    def test_an_unmeasured_room_without_a_stop_is_exit_2_unless_interim(self):
        extra = self.wave((ROOM, OTHER_ROOM))
        report, beats = self.report([target(1)]), self.beats([1])
        self.run_report(report, beats, sends=self.sends(sent=60), expect=2, extra=extra)
        self.assertIn("--interim", self.stderr)
        self.run_report(report, beats, sends=self.sends(sent=60), extra=[*extra, "--interim"])
        out = json.loads((self.dir / "lab" / "out.json").read_text())
        self.assertEqual((out["schema"], out["stop"], out["unmeasuredRooms"]), ("netschool-interim/1", False, [OTHER_ROOM]))

    def test_interim_never_writes_evidence_and_still_stops(self):
        extra = [*self.wave((ROOM, OTHER_ROOM)), "--interim"]
        self.run_report(self.report([target(1, lesson_room_id=OTHER_ROOM)]), self.beats([1]), sends=self.sends(sent=60),
                        expect=3, extra=extra)
        out = json.loads((self.dir / "lab" / "out.json").read_text())
        self.assertEqual(out["schema"], "netschool-interim/1")
        self.assertIs(out["stop"], True)
        self.assertNotIn("environment", out)
        self.assertFalse((self.dir / "lab" / "out-rooms.csv").exists())

    def test_interim_reads_the_journal_while_it_is_still_being_recorded(self):
        def running(name, drop=()):
            path = self.beats([1], end=130, name=name)
            lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
            path.write_text("".join(l for n, l in enumerate(lines) if not l.startswith(("#end", "#gaps")) and n not in drop),
                            encoding="utf-8")
            return path
        wrong = self.report([target(1, lesson_room_id=OTHER_ROOM)])
        extra = self.wave((ROOM, OTHER_ROOM))
        # Kun oxiridagi hisobot yakunlangan jurnalni talab qiladi; oyna ichidagi uzilish va qoplanmagan oxiri ham rad etiladi.
        self.run_report(wrong, running("live.csv"), sends=self.sends(sent=60), expect=2, extra=extra)
        for name, drop in (("gap.csv", range(10, 13)), ("short.csv", range(18, 40))):
            self.run_report(wrong, running(name, drop), sends=self.sends(sent=60), expect=2, extra=[*extra, "--interim"])
            self.assertIn("jurnal", self.stderr)
        self.run_report(wrong, running("live.csv"), sends=self.sends(sent=60), expect=3, extra=[*extra, "--interim"])

    def test_interim_does_not_take_a_quiet_stretch_for_a_gap(self):
        # Haqiqiy yozuvchi: PC lar 30-soniyadan keyin jim (o'chirilgan). So'rov yiqilsa esa uzilish uzilishligicha qoladi.
        wrong = self.report([target(1, lesson_room_id=OTHER_ROOM)])
        for name, failed, code in (("broken.csv", range(80, 100), 2), ("quiet.csv", (), 3)):
            now = iter(range(-60, 140, 5))
            at = []

            def fetch():
                if at[-1] in failed:
                    raise campus_report.reconnect_watch.FetchError("psql")
                return {device(1): (iso(min(at[-1] // 10 * 10, 30)), ROOM)}

            def clock():
                at.append(next(now))
                return (T0 + timedelta(seconds=at[-1])).timestamp()
            path = self.dir / name
            campus_report.reconnect_watch.record(fetch, path, interval=5, clock=clock, sleep=lambda _: None, max_polls=39)
            path.write_text("".join(l for l in path.read_text(encoding="utf-8").splitlines(keepends=True)
                                    if not l.startswith(("#end", "#gaps"))), encoding="utf-8")
            self.run_report(wrong, path, sends=self.sends(sent=60), expect=code,
                            extra=[*self.wave((ROOM, OTHER_ROOM)), "--interim"])

    def test_interim_needs_a_wave_and_stays_out_of_results(self):
        self.run_report(self.report([target(1)]), self.beats([1]), extra=["--interim"], expect=2)
        results = ROOT / "docs/poc/results"
        argv = [str(self.report([target(1)], name="r.csv")), "--heartbeats", str(self.beats([1], name="b.csv")), "--scope",
                "room", "--clock", str(self.clock), "--environment", "lab", "--protocol", PROTOCOL, "--out",
                str(results / "interim-test.json"), *RELEASE, *self.wave(), "--interim"]
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(campus_report.run(argv), 2)
        self.assertFalse((results / "interim-test.json").exists())

    def test_a_loss_is_not_a_stop_without_a_wave(self):
        self.run_report(self.report([target(1), target(2, ack=None, status="sent")]), self.beats([1, 2]))
        self.assertNotIn("stop", self.doc)

    def test_files_lost_needs_a_wave_and_a_whole_number(self):
        self.run_report(self.report([target(1)]), self.beats([1]), extra=["--files-lost", "1"], expect=2)
        self.run_report(self.report([target(1)]), self.beats([1]), extra=[*self.wave(), "--files-lost", "-1"], expect=2)

    def test_wave_input_errors_exit_2_not_3(self):
        report, beats = self.report([target(1, lesson_room_id=OTHER_ROOM)]), self.beats([1])
        clean = self.report([target(1)], name="clean.csv")
        self.run_report(report, beats, extra=["--wave", "G01"], expect=2)  # --rooms-file yo'q
        self.run_report(report, beats, extra=["--rooms-file", str(self.dir / "x.txt")], expect=2)  # --wave yo'q
        self.run_report(report, beats, extra=self.wave(("xona-emas",)), expect=2)
        self.run_report(report, beats, extra=self.wave((ROOM, ROOM)), expect=2)
        self.run_report(report, beats, extra=self.wave((OTHER_ROOM,), name="o.txt"), expect=2)  # hisobot xonasi ro'yxatda yo'q
        self.run_report(clean, beats, extra=self.wave((ROOM, OTHER_ROOM), name="two.txt"), expect=2)  # OTHER_ROOM o'lchanmagan
        self.run_report(report, beats, extra=["--wave", "G09", "--rooms-file", str(self.dir / "rooms.txt")], expect=2)

    def test_lab_output_outside_lab_dir_is_refused(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = campus_report.run([str(self.report([target(1)])), "--heartbeats", str(self.beats([1])), "--scope",
                                      "room", "--clock", str(self.clock), "--environment", "lab", "--protocol", PROTOCOL,
                                      "--out", str(self.dir / "docs-poc-results.json"), *RELEASE])
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
