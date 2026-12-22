using System.Text.Json;
using NetSchool.Device;

// Companion `overlay.test.ts` holatlari: ijara, sequence, soat sakrashi, qayta ishga tushish.
internal static class OverlayChecks
{
    private static readonly Guid Lesson = Checks.Lesson;
    private static readonly Guid Other = Checks.OtherLesson;

    private static (OverlayLease Lease, FakeClock Clock, List<OverlayView> Changes, string Path) Make(string? dir = null, FakeClock? clock = null)
    {
        var path = Path.Combine(dir ?? Directory.CreateTempSubdirectory("ns-overlay-").FullName, "overlay.json");
        var changes = new List<OverlayView>();
        var c = clock ?? new FakeClock();
        return (new OverlayLease(c, path, changes.Add), c, changes, path);
    }

    private static HeartbeatLesson Hb(bool locked = true, string? sequence = "10", int lease = 120, Guid? id = null) => new()
    {
        Id = id ?? Lesson,
        Overlay = new LessonOverlay { Locked = locked, Sequence = sequence, LeaseSeconds = lease },
        HelpRequest = null,
    };

    private static bool Lock(OverlayLease l, string sequence, string? message = null, Guid? lesson = null) =>
        l.ApplyCommand("overlay.lock", sequence, lesson ?? Lesson, message);

    private static bool Unlock(OverlayLease l, string sequence) => l.ApplyCommand("overlay.unlock", sequence, Lesson, null);

    public static void Run()
    {
        Leases();
        Sequences();
        Clocks();
        Restart();
        FailingCallback();
        Lessons();
        Vectors();
    }

    private static void Leases()
    {
        var (lease, clock, changes, _) = Make();
        lease.ApplyHeartbeat(Hb(lease: 120));
        Check.Eq(lease.View, new OverlayView(true, null, Lesson), "heartbeat lock overlay'ni ko'rsatadi");
        clock.Advance(119_999);
        lease.Tick();
        Check.True(lease.View.Locked, "heartbeat lock ijara ichida turadi");
        Check.Eq(lease.RemainingMs, 1L, "ijaradan qolgan vaqt");
        clock.Advance(1);
        lease.Tick();
        Check.Eq(lease.View, new OverlayView(false, null, Lesson), "ijara tugasa overlay tushadi");
        Check.True(changes.Select(v => v.Locked).SequenceEqual([true, false]), "overlay faqat o'zgarganda xabar beradi");
        Check.Eq(lease.RemainingMs, 0L, "lock yo'q: qolgan vaqt 0");

        (lease, clock, _, _) = Make();
        lease.ApplyHeartbeat(Hb());
        clock.Advance(100_000);
        lease.ApplyHeartbeat(Hb());
        clock.Advance(119_999);
        lease.Tick();
        Check.True(lease.View.Locked, "shu lock'ning heartbeat'i ijarani yangilaydi");
        clock.Advance(1);
        lease.Tick();
        Check.True(!lease.View.Locked, "yangilangan ijara ham tugaydi");

        (lease, clock, _, var path) = Make();
        Check.True(Lock(lease, "10", "Diqqat!"), "buyruq bilan lock qo'llanadi");
        Check.Eq(lease.View, new OverlayView(true, "Diqqat!", Lesson), "buyruq xabari saqlanadi");
        Check.True(File.Exists(path), "lock diskka yoziladi");
        clock.Advance(119_999);
        lease.Tick();
        Check.True(lease.View.Locked, "server jim bo'lsa lock 120 s gacha turadi");
        clock.Advance(1);
        lease.Tick();
        Check.Eq(lease.View, new OverlayView(false, null, Lesson), "120 s jimlikdan keyin overlay tushadi");
        Check.True(!File.Exists(path), "tushgan lock fayldan o'chadi");

        (lease, clock, _, _) = Make();
        Lock(lease, "10");
        clock.Advance(120_000);
        lease.Tick();
        lease.ApplyHeartbeat(Hb(sequence: "10"));
        Check.True(lease.View.Locked, "jim paytda tushgan lock hub tasdiqlasa qaytadi");

        (lease, clock, _, _) = Make();
        Lock(lease, "10", "Diqqat");
        lease.ApplyHeartbeat(Hb(sequence: "10"));
        Check.Eq(lease.View.Message, "Diqqat", "shu lock heartbeat'i xabarni saqlaydi");
        lease.ApplyHeartbeat(Hb(sequence: "11"));
        Check.Eq(lease.View, new OverlayView(true, null, Lesson), "yangi sequence heartbeat orqali kelsa xabar noma'lum");
    }

    private static void Sequences()
    {
        var (lease, clock, _, _) = Make();
        Check.True(Lock(lease, "10"), "sequence 10 qo'llandi");
        clock.Advance(60_000);
        lease.ApplyHeartbeat(Hb(locked: false, sequence: "9"));
        Check.True(lease.View.Locked, "eskiroq heartbeat holatni o'zgartirmaydi");
        Check.True(!Unlock(lease, "9"), "eskiroq buyruq stale");
        Check.True(lease.View.Locked, "stale buyruq lock'ni olib tashlamaydi");
        clock.Advance(59_999);
        lease.Tick();
        Check.True(lease.View.Locked, "ijara yangilanmadi: 120 s lock vaqtidan sanaladi");
        clock.Advance(1);
        lease.Tick();
        Check.True(!lease.View.Locked, "ijara lock vaqtidan 120 s keyin tugaydi");
        Check.True(Lock(lease, "20") && Unlock(lease, "21"), "yangiroq unlock o'tadi");
        lease.ApplyHeartbeat(Hb(locked: true, sequence: "20"));
        Check.True(!lease.View.Locked, "unlock'dan keyin eski lock heartbeat'i ochiq qoldiradi");
        Check.True(!Lock(lease, "20"), "eski lock buyrug'i stale");

        (lease, _, _, _) = Make();
        lease.ApplyHeartbeat(Hb(locked: false, sequence: null));
        Check.True(Lock(lease, "1"), "null sequence har qanday haqiqiy sequence'dan past");
        lease.ApplyHeartbeat(Hb(locked: false, sequence: null));
        Check.True(lease.View.Locked, "null sequence lock'ni olib tashlamaydi");
        Check.True(!Unlock(lease, "not-a-number"), "noto'g'ri sequence e'tiborsiz");
        lease.ApplyHeartbeat(Hb(locked: false, sequence: "2x"));
        Check.True(lease.View.Locked, "heartbeat'dagi noto'g'ri sequence e'tiborsiz");
        Check.True(!Unlock(lease, "1\n"), "oxiridagi yangi qator sequence emas");
    }

    // Devor soati o'zgarishi ijarani uzaytirmaydi va qisqartirmaydi; uyqu paytida faqat uptime yursa ijara tugaydi.
    private static void Clocks()
    {
        var (lease, clock, _, _) = Make();
        Lock(lease, "10");
        clock.WallMs += 3_600_000;
        clock.MonotonicMs += 119_999;
        clock.UptimeMs += 119_999;
        lease.Tick();
        Check.True(lease.View.Locked, "devor soati bir soat oldinga ketsa ham ijara uzaymaydi");
        clock.WallMs -= 7_200_000;
        clock.MonotonicMs += 1;
        clock.UptimeMs += 1;
        lease.Tick();
        Check.True(!lease.View.Locked, "devor soati orqaga ketsa ham ijara o'z vaqtida tugaydi");

        (lease, clock, _, _) = Make();
        Lock(lease, "10");
        clock.UptimeMs += 120_000;
        lease.Tick();
        Check.True(!lease.View.Locked, "monoton soat to'xtagan (uyqu) bo'lsa ham uptime ijarani tugatadi");
    }

    private static void Restart()
    {
        var dir = Directory.CreateTempSubdirectory("ns-overlay-").FullName;
        var (first, clock, _, path) = Make(dir);
        Lock(first, "10", "Diqqat");
        clock.Advance(30_000);
        first.ApplyHeartbeat(Hb(sequence: "10")); // ijara t=30 s da 120 s ga yangilandi
        clock.Advance(10_000);

        // Yangi jarayon: monoton soat noldan, OS uptime va devor soati davom etgan.
        var resumed = new FakeClock { MonotonicMs = 0, UptimeMs = clock.UptimeMs, WallMs = clock.WallMs };
        var (second, _, changes, _) = Make(dir, resumed);
        second.Restore();
        Check.Eq(second.View, new OverlayView(true, "Diqqat", Lesson), "shu boot ichida qayta ishga tushganda lock tiklanadi");
        Check.True(changes.SequenceEqual([new OverlayView(true, "Diqqat", Lesson)]), "tiklanish bir marta xabar beradi");
        resumed.Advance(109_999);
        second.Tick();
        Check.True(second.View.Locked, "tiklangan lock qolgan ijarasi (120 s − 10 s) davomida turadi");
        resumed.Advance(1);
        second.Tick();
        Check.True(!second.View.Locked, "tiklangan lock qolgan ijara tugagach tushadi");
        Lock(second, "10", "x");
        Check.True(!Unlock(second, "9"), "tiklangan holat eski sequence bilan solishtiriladi");

        // Reboot: uptime nolga yaqin, devor soati oldinga ketgan: boshqa boot.
        Lock(first, "10");
        var rebooted = new FakeClock { MonotonicMs = 0, UptimeMs = 20_000, WallMs = clock.WallMs + 600_000 };
        var (third, _, thirdChanges, _) = Make(dir, rebooted);
        third.Restore();
        Check.True(!third.View.Locked && thirdChanges.Count == 0, "reboot'dan keyin saqlangan lock tashlanadi");
        Check.True(!File.Exists(path), "reboot: lock fayli o'chadi");

        // Ijarasi allaqachon tugagan lock tiklanmaydi.
        var fresh = new FakeClock();
        var (writer, _, _, expiredPath) = Make(null, fresh);
        Lock(writer, "10");
        fresh.Advance(120_001);
        var (reader, _, _, _) = Make(Path.GetDirectoryName(expiredPath), new FakeClock { UptimeMs = fresh.UptimeMs, WallMs = fresh.WallMs });
        reader.Restore();
        Check.True(!reader.View.Locked && !File.Exists(expiredPath), "ijarasi tugagan lock tiklanmaydi");

        // Buzilgan fayl "lock yo'q": noma'lum holat qulfni ushlab turmaydi.
        var (broken, _, _, brokenPath) = Make();
        File.WriteAllText(brokenPath, """{"locked":"yes"}""");
        broken.Restore();
        Check.True(!broken.View.Locked, "buzilgan overlay fayli lock bermaydi");

        // Qalbaki fayl ijarani uzaytira olmaydi: qolgan vaqt 10 daqiqadan oshmaydi.
        var inflated = new FakeClock();
        var (forger, _, _, forgedPath) = Make(null, inflated);
        Lock(forger, "10");
        var saved = JsonSerializer.Deserialize(File.ReadAllText(forgedPath), DeviceJson.Default.OverlayFile)!;
        File.WriteAllText(forgedPath, JsonSerializer.Serialize(new OverlayFile
        {
            LessonId = saved.LessonId, Locked = true, Sequence = saved.Sequence, Message = saved.Message,
            BootTimeMs = saved.BootTimeMs, DeadlineUptimeMs = inflated.UptimeMs + 30L * 24 * 3_600_000,
        }, DeviceJson.Default.OverlayFile));
        var (clamped, _, _, _) = Make(Path.GetDirectoryName(forgedPath), new FakeClock { UptimeMs = inflated.UptimeMs, WallMs = inflated.WallMs });
        clamped.Restore();
        Check.True(clamped.View.Locked && clamped.RemainingMs <= OverlayLease.MaxRestoreMs, $"tiklanadigan ijara {OverlayLease.MaxRestoreMs} ms bilan cheklangan ({clamped.RemainingMs} ms)");

        // Fayl o'qilmasa (ruxsat/IO xatosi): lock tiklanmaydi, jurnalga faqat sabab kodi.
        var logs = new List<string>();
        var unreadable = Directory.CreateTempSubdirectory("ns-overlay-").FullName;
        Directory.CreateDirectory(Path.Combine(unreadable, "overlay.json"));
        var guarded = new OverlayLease(new FakeClock(), Path.Combine(unreadable, "overlay.json"), _ => { }, logs.Add);
        guarded.Restore();
        Check.True(!guarded.View.Locked && logs.Count == 1 && logs[0].StartsWith("overlay state unreadable (", StringComparison.Ordinal), "o'qilmaydigan overlay fayli: lock yo'q, sabab kodi jurnalda");
    }

    // UI xatosi (onChange) ijara tugashiga xalaqit bermaydi.
    private static void FailingCallback()
    {
        var clock = new FakeClock();
        var lease = new OverlayLease(clock, Path.Combine(Directory.CreateTempSubdirectory("ns-overlay-").FullName, "overlay.json"), _ => throw new InvalidOperationException("UI yopilgan"));
        Lock(lease, "10");
        Check.True(lease.View.Locked, "onChange xato bersa ham lock qo'llanadi");
        clock.Advance(120_000);
        lease.Tick();
        Check.True(!lease.View.Locked, "onChange xato bersa ham ijara tugagach lock tushadi");
    }

    private static void Lessons()
    {
        var (lease, _, changes, path) = Make();
        Lock(lease, "10", "Diqqat");
        lease.ApplyHeartbeat(null);
        Check.Eq(lease.View, new OverlayView(false, null, null), "dars tugasa overlay darhol tushadi");
        Check.True(!File.Exists(path), "dars tugasa lock fayli o'chadi");
        Check.True(changes.Select(v => v.Locked).SequenceEqual([true, false]), "dars tugashi xabar beradi");
        lease.ApplyHeartbeat(Hb(id: Other, sequence: "30"));
        Check.Eq(lease.View, new OverlayView(true, null, Other), "keyingi darsning lock'i o'tadi");

        (lease, _, _, _) = Make();
        Lock(lease, "10", "Diqqat");
        lease.ApplyHeartbeat(Hb(id: Other, locked: false, sequence: "15"));
        Check.Eq(lease.View, new OverlayView(false, null, Other), "boshqa dars heartbeat'i oldingi dars holatini almashtiradi");
    }

    // Companion `parseSequence` vektorlari.
    private static void Vectors()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("tests/migration/companion-vectors.json")));
        var count = 0;
        foreach (var v in doc.RootElement.GetProperty("parseSequence").EnumerateArray())
        {
            var input = v.GetProperty("input").GetString();
            var expected = v.GetProperty("output").GetString();
            Check.Eq(OverlayLease.ParseSequence(input)?.ToString(), expected, $"parseSequence({(input == null ? "null" : $"'{input.Replace("\n", "\\n")}'")})");
            count++;
        }
        Check.True(count >= 10, "parseSequence vektorlari o'qildi");
    }
}
