using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Service;

// Xizmat tomonidagi ko'rsatuv kanali (`PipeStudentUi`: `IShowChannel`): UI yo'q bo'lsa `Open` false, token faqat `show` kadrida, `showFailed`
// faqat controller'ga (sabab filtrlanadi), UI uzilsa controller xabardor.
internal static class ShowPipeChecks
{
    private static readonly Guid Id = Guid.Parse("a0000000-0000-4000-8000-00000000000a");
    private static readonly ShowGrant Grant = new(Id, ShowRole.Watch, "https://hub.school.lan:8443", "wss://hub.school.lan:8443", "tok-123", 5_001);

    public static async Task RunAsync()
    {
        var ui = new PipeStudentUi();
        var failed = new List<Guid>();
        var logs = new List<string>();
        var lost = 0;
        var resumed = new List<Guid>();
        ui.ShowFailed = failed.Add;
        ui.ShowResume = resumed.Add;
        ui.ShowLog = logs.Add;
        ui.ViewerLost = () => Interlocked.Increment(ref lost);
        Check.True(!ui.Open(Grant), "UI ulanmagan: Open false (oyna ochilmaydi)");
        ui.Close(Id);
        ui.Confirm(Id);

        var (server, client) = await PipeChecks.Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await PipeChecks.Send(client, new HelloMessage { Version = "0.2.0" });
        await PipeChecks.Connected(ui);
        Check.True(ui.Open(Grant), "UI ulangan: Open true");
        var open = await PipeChecks.Next<ShowOpenMessage>(client);
        Check.True(open is { Role: ShowRole.Watch, Origin: "https://hub.school.lan:8443", Url: "wss://hub.school.lan:8443", Token: "tok-123", ClockOffsetMs: 5_001 } && open.ShowId == Id,
            "show UI ga ruxsat maydonlari bilan boradi");
        ui.Confirm(Id);
        Check.True((await PipeChecks.Next<ShowConfirmMessage>(client)).ShowId == Id, "showConfirm UI ga boradi");
        ui.Close(Id);
        Check.True((await PipeChecks.Next<ShowCloseMessage>(client)).ShowId == Id, "showClose UI ga boradi");

        await PipeChecks.Send(client, new ShowFailedMessage { ShowId = Id, Reason = "C:\\Users\\a\\secret token=abc" });
        for (var i = 0; i < 100 && failed.Count == 0; i++) await Task.Delay(20);
        Check.True(failed.SequenceEqual([Id]), "showFailed controller'ga uzatiladi");
        Check.True(logs.Count == 1 && logs[0] == $"show {Id:D}: error" && !logs[0].Contains("secret") && !logs[0].Contains("token"), "UI sababi jurnalga faqat qisqa kod bo'lib o'tadi (matn, yo'l, token emas)");
        await PipeChecks.Send(client, new ShowFailedMessage { ShowId = Id, Reason = "capture_unsupported" });
        for (var i = 0; i < 100 && failed.Count < 2; i++) await Task.Delay(20);
        Check.True(logs.Count == 2 && logs[1] == $"show {Id:D}: capture_unsupported", "qisqa sabab kodi o'zgarishsiz");
        // Dekoder raqamlari: faqat `kalit=raqam` juftliklari jurnalga o'tadi, boshqasi tashlanadi (UI o'quvchi jarayoni).
        const string numbers = "sps=1670x1080 coded=1680x1088 out=3231564E type=1680x1088 stride=1680 buf=2741760 in=4 held=1 hr=C00D36B4";
        foreach (var (details, logged) in new[] { (numbers, " " + numbers), ("token=eyJhbGciOi", ""), ("in=4\nshow", ""), ("in=4 ", ""), (string.Join(' ', Enumerable.Repeat("in=4", 40)), "") })
        {
            var before = failed.Count;
            await PipeChecks.Send(client, new ShowFailedMessage { ShowId = Id, Reason = "decoder_layout", Details = details });
            for (var i = 0; i < 100 && failed.Count == before; i++) await Task.Delay(20);
            Check.Eq(logs[^1], $"show {Id:D}: decoder_layout{logged}", "dekoder raqamlari tekshirilib yoziladi");
        }
        failed.RemoveRange(2, failed.Count - 2);
        logs.RemoveRange(2, logs.Count - 2);

        // Windows sessiyasi qulfi: muvaffaqiyatsizlik emas, controller yangi ruxsat bilan qayta ochadi (60 s taqiq yo'q).
        await PipeChecks.Send(client, new ShowFailedMessage { ShowId = Id, Reason = "session" });
        for (var i = 0; i < 100 && resumed.Count == 0; i++) await Task.Delay(20);
        Check.True(resumed.SequenceEqual([Id]) && failed.Count == 2 && logs.Count == 2, "showFailed{session} resume yo'liga boradi, muvaffaqiyatsizlik emas");

        Check.Eq(Volatile.Read(ref lost), 0, "UI ulanib turganda ViewerLost chaqirilmaydi");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        Check.Eq(Volatile.Read(ref lost), 1, "UI uzilsa controller xabardor (ViewerLost)");
        await server.DisposeAsync();
        Check.True(!ui.Open(Grant), "UI uzilgach Open yana false");

        // UI soxta ruxsat yoki tasdiq yubora olmaydi.
        var spoof = new PipeStudentUi();
        for (var i = 0; i < 3; i++)
        {
            var (s, c) = await PipeChecks.Pair();
            var r = spoof.RunAsync(s, CancellationToken.None);
            await PipeChecks.Send(c, new HelloMessage { Version = "1" });
            await PipeChecks.Send(c, i switch
            {
                0 => new ShowOpenMessage { ShowId = Id, Role = ShowRole.Publish, Origin = "https://h", Url = "wss://h", Token = "t" },
                1 => new ShowConfirmMessage { ShowId = Id },
                _ => new ShowCloseMessage { ShowId = Id },
            });
            await Check.ThrowsAsync<InvalidDataException>(() => r.WaitAsync(TimeSpan.FromSeconds(5)), $"UI show/showConfirm/showClose yubora olmaydi ({i})");
            await c.DisposeAsync();
            await s.DisposeAsync();
        }
    }
}
