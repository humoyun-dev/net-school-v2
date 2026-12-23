using System.Text.Json;
using NetSchool.Device;
using NetSchool.Device.Ipc;

// D04: `ShowController` (Companion `show.test.ts` holatlari + `netschool-watch` holat so'rovi), quvur xabarlari va agent ulanishi.
internal static class ShowChecks
{
    private static readonly Uri Hub = new("https://hub.school.lan:8443");
    private static readonly Guid A = Guid.Parse("a0000000-0000-4000-8000-00000000000a");
    private static readonly Guid B = Guid.Parse("b0000000-0000-4000-8000-00000000000b");
    private const string Wss = "wss://hub.school.lan:8443";

    private sealed class FakeHub : IShowHub
    {
        public readonly List<string> Calls = [];
        public Func<WatchStatusReply?> Status = () => null;
        public Func<Guid?, ShowAccessReply?> Grant = _ => null;
        public int Fail;

        public Task<WatchStatusReply?> StatusAsync(CancellationToken ct)
        {
            Calls.Add("status");
            if (Fail > 0 && Fail-- > 0) throw new HubException(HubErrorKind.Network, null, null, null, "down");
            return Task.FromResult(Status());
        }

        public Task<ShowAccessReply?> GrantAsync(Guid? showId, CancellationToken ct)
        {
            Calls.Add(showId is { } id ? $"grant:{id.ToString()[..1]}" : "grant:any");
            return Task.FromResult(Grant(showId));
        }
    }

    private sealed class FakeChannel : IShowChannel
    {
        public readonly List<string> Events = [];
        public readonly List<ShowGrant> Opened = [];
        public bool Connected = true;

        public bool Open(ShowGrant grant)
        {
            Events.Add($"open:{grant.ShowId.ToString()[..1]}:{grant.Role}");
            if (Connected) Opened.Add(grant);
            return Connected;
        }

        public void Close(Guid showId) => Events.Add($"close:{showId.ToString()[..1]}");
        public void Confirm(Guid showId) => Events.Add($"confirm:{showId.ToString()[..1]}");
        public int Count(string prefix) => Events.Count(e => e.StartsWith(prefix, StringComparison.Ordinal));
    }

    private sealed class Rig
    {
        public readonly FakeHub Hub = new();
        public readonly FakeChannel Channel = new();
        public long Now = 1_000;
        public long ClockOffset;
        public bool Locked;
        public readonly ShowController Controller;

        public Rig(Uri? origin = null)
        {
            Hub.Status = () => new WatchStatusReply { LessonId = Guid.NewGuid(), ShowId = Show ?? A };
            Hub.Grant = _ => new ShowAccessReply { Url = Wss, Token = "tok", Role = "watch" };
            Controller = new ShowController(Hub, Channel, origin ?? ShowChecks.Hub, () => Locked, () => Now, () => ClockOffset);
        }

        public Guid? Show;
    }

    public static async Task RunAsync()
    {
        await Lifecycle();
        await Failures();
        await Resume();
        await Paths();
        await Confirmations();
        Urls();
        await Pipe();
        await AgentWiring();
    }

    // Companion `show.test.ts`: bir marta ochiladi, ko'rsatuv tugasa yopiladi, qayta boshlansa eski oyna almashadi, xatodan keyin qayta uriniladi.
    private static async Task Lifecycle()
    {
        var rig = new Rig { Show = A };
        await rig.Controller.OnHeartbeatAsync(A, default);
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 1, "ko'rsatuv bor: oyna bir marta ochiladi");
        Check.Eq(rig.Hub.Calls.Count(c => c == "status"), 1, "ikkinchi heartbeat hubga so'rov yubormaydi");
        await rig.Controller.OnHeartbeatAsync(null, default);
        await rig.Controller.OnHeartbeatAsync(null, default);
        Check.Eq(rig.Channel.Count("close"), 1, "ko'rsatuv tugadi: oyna bir marta yopiladi");
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 2, "ko'rsatuv qayta boshlansa oyna yana ochiladi");

        var restart = new Rig();
        restart.Show = A;
        await restart.Controller.OnHeartbeatAsync(A, default);
        restart.Show = B;
        await restart.Controller.OnHeartbeatAsync(B, default);
        Check.True(restart.Channel.Events.SequenceEqual(["open:a:Watch", "close:a", "open:b:Watch"]), "qayta boshlangan ko'rsatuv eski oynani almashtiradi");
        Check.Eq(restart.Controller.Current, B, "joriy ko'rsatuv yangisi");

        // Bloklangan ekran ko'rsatuv bilan qoplanmaydi.
        var locked = new Rig { Show = A };
        await locked.Controller.OnHeartbeatAsync(A, default);
        locked.Locked = true;
        await locked.Controller.OnHeartbeatAsync(A, default);
        Check.True(locked.Channel.Events.SequenceEqual(["open:a:Watch", "close:a"]), "lock kelganda oyna yopiladi");
        locked.Hub.Calls.Clear();
        await locked.Controller.OnHeartbeatAsync(A, default);
        Check.True(locked.Hub.Calls.Count == 0 && locked.Channel.Count("open") == 1, "qulflangan ekranda ruxsat ham so'ralmaydi");
        locked.Locked = false;
        await locked.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(locked.Channel.Count("open"), 2, "lock tushgach ko'rsatuv qayta ochiladi");

        // Qulf heartbeat orasida kelsa (buyruq): sikl shu soniyada yopadi.
        var late = new Rig { Show = A };
        await late.Controller.OnHeartbeatAsync(A, default);
        late.Locked = true;
        await late.Controller.TickAsync(default);
        Check.True(late.Channel.Events.SequenceEqual(["open:a:Watch", "close:a"]) && late.Controller.Current == null, "heartbeat orasida kelgan lock oynani yopadi");
    }

    private static async Task Failures()
    {
        // Hub xatosi: keyingi heartbeat'da qayta uriniladi.
        var rig = new Rig { Show = A };
        rig.Hub.Fail = 1;
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 0, "ruxsat olinmadi: oyna ochilmaydi");
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 1, "xatodan keyin keyingi heartbeat qayta ochadi");

        // Ulanolmagan oyna yopiladi va 60 s qayta ochilmaydi.
        rig.Controller.ViewerFailed(A);
        Check.True(rig.Channel.Events[^1] == "close:a" && rig.Controller.Current == null, "UI muvaffaqiyatsizligi: oyna yopiladi");
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 1, "ulanolmagan ko'rsatuv 60 s qayta ochilmaydi");
        rig.Now += 59_999;
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 1, "59,999 s: hali ochilmaydi");
        rig.Now += 1;
        await rig.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 2, "60 s dan keyin qayta ochiladi");

        // Boshqa ko'rsatuv 60 s dan oldin ham ochiladi (taqiq faqat o'sha id ga).
        var other = new Rig { Show = A };
        await other.Controller.OnHeartbeatAsync(A, default);
        other.Controller.ViewerFailed(A);
        other.Show = B;
        await other.Controller.OnHeartbeatAsync(B, default);
        Check.Eq(other.Channel.Count("open"), 2, "boshqa ko'rsatuv id si taqiqlanmaydi");

        // "Eski oyna uni uzmaydi": eski id dan kelgan muvaffaqiyatsizlik joriy ko'rsatuvga ta'sir qilmaydi.
        var stale = new Rig { Show = A };
        await stale.Controller.OnHeartbeatAsync(A, default);
        stale.Show = B;
        await stale.Controller.OnHeartbeatAsync(B, default);
        stale.Channel.Events.Clear();
        stale.Controller.ViewerFailed(A);
        Check.True(stale.Controller.Current == B && stale.Channel.Events.Count == 0, "eski ko'rsatuv xabari joriy oynani yopmaydi");
        await stale.Controller.OnHeartbeatAsync(B, default);
        Check.Eq(stale.Channel.Count("open"), 0, "eski xabar yangi ko'rsatuvni taqiqlamaydi (qayta ochilmaydi, yopilmagan)");
        stale.Controller.ViewerFailed(B);
        Check.True(stale.Channel.Events.SequenceEqual(["close:b"]), "joriy id muvaffaqiyatsizligi yopadi");

        // UI ulanmagan: oyna ochilmaydi va hech narsa eslab qolinmaydi.
        var down = new Rig { Show = A };
        down.Channel.Connected = false;
        await down.Controller.OnHeartbeatAsync(A, default);
        Check.True(down.Controller.Current == null, "UI yo'q: joriy ko'rsatuv yo'q");
        down.Channel.Connected = true;
        await down.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(down.Channel.Opened.Count, 1, "UI ulangach keyingi heartbeat ochadi");

        // UI quvuri uzildi (UI qayta ochildi): muvaffaqiyatsizlik emas, keyingi heartbeat qayta ochadi.
        down.Controller.ViewerGone();
        await down.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(down.Channel.Opened.Count, 2, "UI qaytdi: ko'rsatuv darhol qayta ochiladi");

        // Agent to'xtaydi: oyna qolmaydi.
        down.Controller.Stop();
        Check.True(down.Channel.Events[^1] == "close:a" && down.Controller.Current == null, "agent to'xtaganda oyna yopiladi");
    }

    // UI: Windows sessiyasi qulfi (Win+L) oynani yopgan va ochildi: jazolanmaydi va yangi ruxsat bilan darhol qayta ochiladi.
    private static async Task Resume()
    {
        var rig = new Rig { Show = A };
        await rig.Controller.OnHeartbeatAsync(A, default);
        rig.Hub.Calls.Clear();
        await rig.Controller.ResumeAsync(A, default);
        Check.True(rig.Channel.Count("open") == 2 && rig.Hub.Calls.SequenceEqual(["status", "grant:a"]), "resume: yangi ruxsat olinib oyna qayta ochiladi (60 s taqiqsiz)");
        await rig.Controller.ResumeAsync(B, default);
        Check.Eq(rig.Channel.Count("open"), 2, "begona id ning resume i hech narsa qilmaydi");
        rig.Controller.ViewerFailed(A);
        await rig.Controller.ResumeAsync(A, default);
        Check.Eq(rig.Channel.Count("open"), 2, "yopilgan (muvaffaqiyatsiz) ko'rsatuv resume bilan ochilmaydi");

        var ended = new Rig { Show = A };
        await ended.Controller.OnHeartbeatAsync(A, default);
        ended.Hub.Status = () => null;
        ended.Hub.Grant = _ => null;
        await ended.Controller.ResumeAsync(A, default);
        Check.True(ended.Channel.Count("open") == 1 && ended.Controller.Current == null, "ko'rsatuv tugagan (hub 409): resume ochmaydi");

        var locked = new Rig { Show = A };
        await locked.Controller.OnHeartbeatAsync(A, default);
        locked.Locked = true;
        await locked.Controller.ResumeAsync(A, default);
        Check.Eq(locked.Channel.Count("open"), 1, "dars qulflangan: resume ochmaydi");
        locked.Locked = false;
        await locked.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(locked.Channel.Count("open"), 2, "lock tushgach heartbeat ochadi (taqiq yo'q)");
    }

    // Ruxsat yo'llari: o'qituvchi ko'rsatuvi (status, so'ng `?showId=`) va taqdimot/sinfdosh (parametrsiz).
    private static async Task Paths()
    {
        var teacher = new Rig { Show = A, ClockOffset = 5_001 };
        await teacher.Controller.OnHeartbeatAsync(A, default);
        Check.True(teacher.Hub.Calls.SequenceEqual(["status", "grant:a"]), "o'qituvchi ko'rsatuvi: avval holat, so'ng aynan shu id ga ruxsat");
        var grant = teacher.Channel.Opened.Single();
        Check.True(grant.Url == Wss && grant.Origin == "https://hub.school.lan:8443" && grant.Token == "tok" && grant.ShowId == A, "UI ga hub origin, wss manzil, token va ko'rsatuv id beriladi");
        Check.Eq(grant.ClockOffsetMs, 5_001L, "UI ga hub vaqti farqi ham beriladi (media token tekshiruvi)");
        Check.True(!grant.ToString().Contains("tok") && !new ShowOpenMessage { ShowId = A, Role = ShowRole.Watch, Origin = "o", Url = "u", Token = "tok" }.ToString().Contains("tok"),
            "ToString tokenni chiqarmaydi");

        // Holat boshqa ko'rsatuvni aytsa (hub o'tib ketgan): hech narsa ochilmaydi.
        var moved = new Rig { Show = B };
        await moved.Controller.OnHeartbeatAsync(A, default);
        Check.True(moved.Channel.Events.Count == 0 && !moved.Hub.Calls.Contains("grant:a"), "holat boshqa id: ruxsat so'ralmaydi, oyna ochilmaydi");

        // O'qituvchi yo'lida `publish` ruxsati rad etiladi (UI ekranni uzatib yubormasin).
        var wrongRole = new Rig { Show = A };
        wrongRole.Hub.Grant = _ => new ShowAccessReply { Url = Wss, Token = "t", Role = "publish" };
        await wrongRole.Controller.OnHeartbeatAsync(A, default);
        Check.Eq(wrongRole.Channel.Count("open"), 0, "o'qituvchi ko'rsatuvi `publish` ruxsati bilan ochilmaydi");

        // Taqdimotchi: holat 409, parametrsiz ruxsat `publish`.
        var present = new Rig();
        present.Hub.Status = () => null;
        present.Hub.Grant = id => id == null ? new ShowAccessReply { Url = Wss, Token = "p", Role = "publish" } : null;
        await present.Controller.OnHeartbeatAsync(A, default);
        Check.True(present.Hub.Calls.SequenceEqual(["status", "grant:any"]) && present.Channel.Events.SequenceEqual(["open:a:Publish"]), "taqdimotchi: holat 409, so'ng parametrsiz ruxsat `publish`");

        // Sinfdosh: parametrsiz ruxsat `watch` (taqdimotchining ekrani).
        var peer = new Rig();
        peer.Hub.Status = () => null;
        peer.Hub.Grant = id => id == null ? new ShowAccessReply { Url = Wss, Token = "w", Role = "watch" } : null;
        await peer.Controller.OnHeartbeatAsync(A, default);
        Check.True(peer.Channel.Events.SequenceEqual(["open:a:Watch"]), "sinfdosh: taqdimotchi ekranini ko'rish");

        // Noma'lum rol, bo'sh yoki juda uzun token, boshqa host: rad etiladi (token begona serverga ketmasin).
        foreach (var (role, token, url) in new[]
                 {
                     ("admin", "t", Wss), ("", "t", Wss), ("watch", "", Wss), ("watch", new string('x', 8193), Wss),
                     ("watch", "t", "wss://evil.example:8443"), ("watch", "t", "wss://hub.school.lan:8443/rtc"), ("watch", "t", "ws://hub.school.lan:8443"),
                 })
        {
            var bad = new Rig { Show = A };
            bad.Hub.Grant = _ => new ShowAccessReply { Url = url, Token = token, Role = role };
            await bad.Controller.OnHeartbeatAsync(A, default);
            Check.Eq(bad.Channel.Count("open"), 0, $"yaroqsiz ruxsat rad etiladi (rol '{role}', token {token.Length} belgi, {url})");
        }
    }

    // Davomiylik: o'qituvchi ko'rsatuvida har 5 s da hubdan holat, taqdimotda heartbeat tirikligi.
    private static async Task Confirmations()
    {
        var rig = new Rig { Show = A };
        await rig.Controller.OnHeartbeatAsync(A, default);
        rig.Channel.Events.Clear();
        rig.Hub.Calls.Clear();
        rig.Now += 4_999;
        await rig.Controller.TickAsync(default);
        Check.True(rig.Channel.Events.Count == 0 && rig.Hub.Calls.Count == 0, "5 s dan oldin tasdiq ham, hub so'rovi ham yo'q");
        rig.Now += 1;
        await rig.Controller.TickAsync(default);
        Check.True(rig.Hub.Calls.SequenceEqual(["status"]) && rig.Channel.Events.SequenceEqual(["confirm:a"]), "5 s: holat hubdan tekshiriladi va UI ga tasdiq boradi");
        await rig.Controller.TickAsync(default);
        Check.Eq(rig.Channel.Count("confirm"), 1, "keyingi tick 5 s o'tmaguncha qayta so'ramaydi");

        // Hub aloqasi yo'q: tasdiq yo'q (UI 12 s da yopadi), lekin oyna xizmat tomonidan yopilmaydi.
        rig.Now += 5_000;
        rig.Hub.Fail = 1;
        await rig.Controller.TickAsync(default);
        Check.True(rig.Channel.Count("confirm") == 1 && rig.Controller.Current == A, "holat so'rovi xato: tasdiq yo'q, ko'rsatuv saqlanadi");

        // Hub ko'rsatuv tugaganini aytdi (409) yoki boshqa id: oyna yopiladi.
        rig.Now += 5_000;
        rig.Hub.Status = () => null;
        await rig.Controller.TickAsync(default);
        Check.True(rig.Channel.Events[^1] == "close:a" && rig.Controller.Current == null, "hub `not_showing` desa oyna yopiladi");
        var changed = new Rig { Show = A };
        await changed.Controller.OnHeartbeatAsync(A, default);
        changed.Show = B;
        changed.Now += 5_000;
        await changed.Controller.TickAsync(default);
        Check.True(changed.Channel.Events[^1] == "close:a", "hub boshqa ko'rsatuv id sini bersa eski oyna yopiladi");

        // Taqdimotchi: holat so'ralmaydi (hubda 409), tasdiq heartbeat tirik ekanida boradi.
        var present = new Rig();
        present.Hub.Status = () => null;
        present.Hub.Grant = _ => new ShowAccessReply { Url = Wss, Token = "p", Role = "publish" };
        await present.Controller.OnHeartbeatAsync(A, default);
        present.Hub.Calls.Clear();
        present.Now += 5_000;
        await present.Controller.TickAsync(default);
        Check.True(present.Hub.Calls.Count == 0 && present.Channel.Events[^1] == "confirm:a", "taqdimot: hubdan holat so'ralmaydi, tasdiq beriladi");
        await present.Controller.OnHeartbeatAsync(null, default);
        Check.True(present.Channel.Events[^1] == "close:a", "taqdimot: aloqa uzilsa yoki ko'rsatuv tugasa (heartbeat null) to'xtaydi");
        Check.True(ShowController.ConfirmEvery * 2 < ShowController.ConfirmTimeout, "tasdiq oralig'i UI muddatidan kamida ikki marta qisqa");
    }

    private static void Urls()
    {
        var hub = new Uri("https://hub.school.lan:8443");
        foreach (var ok in new[] { "wss://hub.school.lan:8443", "wss://hub.school.lan:8443/", "wss://HUB.school.lan:8443" })
            Check.True(ShowController.AllowedUrl(ok, hub), $"ruxsat etilgan signal manzili: {ok}");
        foreach (var no in new[]
                 {
                     "wss://hub.school.lan", "wss://hub.school.lan:9443", "wss://hub.school.lan.evil.com:8443", "ws://hub.school.lan:8443", "https://hub.school.lan:8443",
                     "wss://hub.school.lan:8443/rtc", "wss://hub.school.lan:8443/?a=1", "wss://u:p@hub.school.lan:8443", "wss://hub.school.lan:8443/#x", "x", "",
                 })
            Check.True(!ShowController.AllowedUrl(no, hub), $"rad etilgan signal manzili: '{no}'");
        Check.True(ShowController.AllowedUrl("wss://hub.school.lan", new Uri("https://hub.school.lan")) &&
                   ShowController.AllowedUrl("wss://hub.school.lan:443", new Uri("https://hub.school.lan")), "standart port 443 ikkala yozuvda ham mos");
    }

    // Quvur xabarlari: qat'iy sarlavha, token faqat `show` da, UI faqat `showFailed` yubora oladi.
    private static async Task Pipe()
    {
        var open = new ShowOpenMessage { ShowId = A, Role = ShowRole.Publish, Origin = "https://h", Url = "wss://h", Token = "t", ClockOffsetMs = 5_001 };
        var wire = new MemoryStream();
        await PipeFrame.WriteAsync(wire, open, ReadOnlyMemory<byte>.Empty);
        var json = System.Text.Encoding.UTF8.GetString(wire.ToArray(), 4, (int)wire.Length - 4);
        Check.True(json.Contains("\"type\":\"show\"") && json.Contains("\"role\":\"publish\""), "show xabari: tur va rol matn");
        wire.Position = 0;
        var (back, _) = await PipeFrame.ReadAsync(wire);
        Check.True(back is ShowOpenMessage { Role: ShowRole.Publish, Token: "t", ClockOffsetMs: 5_001 } m && m.ShowId == A, "show xabari qaytib o'qiladi");
        foreach (var bad in new[]
                 {
                     json.Replace("\"publish\"", "1"),
                     json.Replace("\"publish\"", "\"admin\""),
                     json.Replace("\"token\":\"t\"", "\"token\":\"t\",\"path\":\"C:/x\""),
                     json.Replace("\"origin\":\"https://h\",", ""),
                     json.Replace("\"showId\"", "\"showId\":\"" + B + "\",\"showId\""),
                 })
        {
            var raw = System.Text.Encoding.UTF8.GetBytes(bad);
            var frame = new byte[4 + raw.Length];
            System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(frame, raw.Length);
            raw.CopyTo(frame, 4);
            await Check.ThrowsAsync<InvalidDataException>(async () => await PipeFrame.ReadAsync(new MemoryStream(frame)), $"yaroqsiz show sarlavhasi rad etiladi: {bad[..Math.Min(40, bad.Length)]}");
        }
        Check.True(!PipeMessages.FromUi(open) && !PipeMessages.FromUi(new ShowCloseMessage { ShowId = A }) && !PipeMessages.FromUi(new ShowConfirmMessage { ShowId = A }),
            "UI show, showClose va showConfirm yubora olmaydi (soxta tasdiq/ruxsat)");
        Check.True(PipeMessages.FromUi(new ShowFailedMessage { ShowId = A, Reason = "x" }), "UI showFailed yubora oladi");
        var bare = new MemoryStream();
        await PipeFrame.WriteAsync(bare, new ShowFailedMessage { ShowId = A, Reason = "x" }, ReadOnlyMemory<byte>.Empty);
        Check.True(!System.Text.Encoding.UTF8.GetString(bare.ToArray()).Contains("details"), "raqamsiz showFailed da `details` yo'q (eski xizmat noma'lum maydonni rad etadi)");
        Check.Eq(PipeMessages.MaxBytes(open), 0, "show xabari bayt tashimaydi");
    }

    // Agent: heartbeat `lesson.show` -> ruxsat -> oyna; aloqa uzilsa oyna yopiladi; lock yopadi; to'xtashda yopiladi.
    private static async Task AgentWiring()
    {
        var channel = new FakeChannel();
        await using var rig = AgentRig.Create(show: channel);
        var show = Guid.NewGuid();
        rig.Sim.ShowStatus = () => TestReply.Json(200, $$"""{"lessonId":"{{Checks.Lesson}}","showId":"{{show}}"}""");
        rig.Sim.ShowAccess = _ => TestReply.Json(200, $$"""{"url":"wss://localhost:{{rig.Hub.Origin.Port}}","token":"tok","role":"watch"}""");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, null, show: show));
        rig.Agent.Start();
        await Checks.Eventually(() => channel.Count("open") == 1, "agent: heartbeat ko'rsatuv id si bilan oyna ochadi");
        Check.True(rig.Sim.ShowPaths.Contains("/api/v1/device/show/status") && rig.Sim.ShowPaths.Any(p => p == $"/api/v1/device/show?showId={show}"), "agent: holat va aynan shu ko'rsatuv uchun ruxsat so'ralgan");
        Check.True(channel.Opened[0].Url == $"wss://localhost:{rig.Hub.Origin.Port}" && channel.Opened[0].Origin == $"https://localhost:{rig.Hub.Origin.Port}", "agent: UI ga hub manzili beriladi");

        rig.Clock.Advance(6_000);
        await Checks.Eventually(() => channel.Count("confirm") >= 1, "agent: 5 s dan keyin UI ga tasdiq boradi");

        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(true, "1", show: show));
        await Checks.Eventually(() => channel.Count("close") >= 1, "agent: lock kelganda oyna yopiladi");
        Check.Eq(channel.Count("open"), 1, "agent: qulflangan ekranda qayta ochilmaydi");

        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "2", show: show));
        await Checks.Eventually(() => channel.Count("open") == 2, "agent: lock tushgach ko'rsatuv qayta ochiladi");
        rig.Sim.Heartbeat = () => TestReply.Json(503, "{}");
        await Checks.Eventually(() => channel.Count("close") >= 2, "agent: hub bilan aloqa uzilsa (heartbeat xatosi) oyna yopiladi");
        rig.Sim.Heartbeat = () => TestReply.Json(200, HubSim.LessonJson(false, "2", show: show));
        await Checks.Eventually(() => channel.Count("open") == 3, "agent: aloqa tiklangach ko'rsatuv qayta ochiladi");
        await rig.Agent.StopAsync();
        Check.True(channel.Events[^1] == $"close:{show.ToString()[..1]}", "agent to'xtaganda oyna yopiladi");
    }
}
