using NetSchool.Device.Ipc;

namespace NetSchool.Device;

// Hub ruxsati (`GET /device/show`): UI ga o'tadi. `Origin` profildagi hub manzili, `Url` shunga mos `wss` manzil.
// `ClockOffsetMs`: hub vaqti minus shu kompyuter vaqti; Media.exe token muddatini shu bo'yicha tekshiradi.
public sealed record ShowGrant(Guid ShowId, ShowRole Role, string Origin, string Url, string Token, long ClockOffsetMs = 0)
{
    // Token jurnalga yoki istisno matniga tushmasin.
    public override string ToString() => $"ShowGrant {ShowId:D} {Role}";
}

// Xizmat -> o'quvchi oynasi chegarasi (Windows'da sessiya quvuri, sinovda soxta).
public interface IShowChannel
{
    // false: UI ulanmagan. Controller hech narsani eslab qolmaydi va keyingi heartbeat'da qayta urinadi.
    bool Open(ShowGrant grant);
    void Close(Guid showId);
    // Ko'rsatuv hubda hali faol: UI 12 s tasdiq kelmasa oynani o'zi yopadi.
    void Confirm(Guid showId);
}

// Hub ko'rsatuv yo'llari. `null`: hub `409 not_showing` dedi (ko'rsatuv yo'q, boshqasi, bloklangan yoki taqdimotchi).
public interface IShowHub
{
    Task<WatchStatusReply?> StatusAsync(CancellationToken ct);
    // `showId` berilsa faqat o'qituvchi ko'rsatuvi (`?showId=`), berilmasa joriy ko'rsatuv (taqdimotchi `publish`, sinfdosh `watch`).
    Task<ShowAccessReply?> GrantAsync(Guid? showId, CancellationToken ct);
}

public sealed class HubShowApi(HubClient hub) : IShowHub
{
    private static readonly HubCall Status = new() { Lane = HubLane.Poll, Timeout = TimeSpan.FromSeconds(3) };
    private static readonly HubCall Grant = new() { Timeout = TimeSpan.FromSeconds(5) };

    // Holat tekshiruvi `Poll` yo'lakda: heartbeat va kvitansiya navbatini kutmaydi va to'smaydi.
    public Task<WatchStatusReply?> StatusAsync(CancellationToken ct) =>
        NotShowing(() => hub.SendJsonAsync(HttpMethod.Get, "/api/v1/device/show/status", null, DeviceJson.Default.WatchStatusReply, Status, ct));

    public Task<ShowAccessReply?> GrantAsync(Guid? showId, CancellationToken ct) =>
        NotShowing(() => hub.SendJsonAsync(HttpMethod.Get, showId is { } id ? $"/api/v1/device/show?showId={id:D}" : "/api/v1/device/show", null,
            DeviceJson.Default.ShowAccessReply, Grant, ct));

    private static async Task<T?> NotShowing<T>(Func<Task<T?>> call) where T : class
    {
        try { return await call() ?? throw new HubException(HubErrorKind.Http, 200, "invalid_response", null, "hub answered with an empty body"); }
        catch (HubException e) when (e is { Kind: HubErrorKind.Http, Status: 409 }) { return null; }
    }
}

// Companion `show.ts` + `netschool-watch` holat so'rovi. Heartbeat'dagi ko'rsatuv id'si bo'yicha o'quvchi oynasini ochadi va yopadi.
// Oyna butun ekranli va o'quvchi yopa olmaydi, shuning uchun ko'rsatadigan narsa bo'lmasa (aloqa yo'q, ulanolmadi, bloklangan,
// ko'rsatuv tugadi) darhol yopiladi. Ikki yo'l:
//  - o'qituvchi ko'rsatuvi: avval `/device/show/status` (id mos kelishi), keyin `?showId=` bilan aynan shu ko'rsatuvga ruxsat. Holat
//    har 5 s da qayta so'raladi va har safar UI ga tasdiq boradi (oyna 12 s tasdiqsiz yopiladi);
//  - o'quvchi taqdimoti: hub holat yo'lida `409` beradi (taqdimotchi bor), shuning uchun parametrsiz `GET /device/show` olinadi: shu qurilma
//    taqdimotchi bo'lsa `publish`, sinfdosh bo'lsa `watch`. Davomiylik shu yerda yo'q: heartbeat `lesson.show` ni ko'rsatib turadi
//    (id o'zgarsa yoki yo'qolsa, yoki aloqa uzilsa oyna yopiladi); tasdiq har 5 s da heartbeat tirik ekanida boradi.
public sealed class ShowController
{
    // Ulanolmagan ko'rsatuv shuncha vaqt qayta ochilmaydi (o'quvchi ekrani miltillamaydi).
    public static readonly TimeSpan RetryAfterFailure = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan ConfirmEvery = TimeSpan.FromSeconds(5);
    // UI ning tasdiqsiz yashash muddati (`StudentWatchSession`); tasdiq oralig'i undan ancha qisqa bo'lishi shart.
    public static readonly TimeSpan ConfirmTimeout = TimeSpan.FromSeconds(12);
    private const int MaxToken = 8192;

    private readonly IShowHub _hub;
    private readonly IShowChannel _channel;
    private readonly Uri _origin;
    private readonly Func<bool> _locked;
    private readonly Func<long> _nowMs;
    private readonly Func<long>? _clockOffsetMs;
    private readonly SemaphoreSlim _flow = new(1, 1);
    private readonly Lock _state = new();
    private Guid? _current;
    private bool _checked;
    private long _nextConfirm;
    private (Guid Id, long At)? _failed;

    public ShowController(IShowHub hub, IShowChannel channel, Uri hubOrigin, Func<bool> locked, Func<long> nowMs, Func<long>? clockOffsetMs = null)
    {
        (_hub, _channel, _origin, _locked, _nowMs, _clockOffsetMs) = (hub, channel, hubOrigin, locked, nowMs, clockOffsetMs);
    }

    public Guid? Current
    {
        get { lock (_state) return _current; }
    }

    // `showId` null: ko'rsatuv yo'q yoki hub bilan aloqa yo'q. Heartbeat sikli chaqiradi (muvaffaqiyatda `lesson.show`, xatoda null).
    public async Task OnHeartbeatAsync(Guid? showId, CancellationToken ct)
    {
        await _flow.WaitAsync(ct);
        try
        {
            var target = _locked() ? null : showId;
            Guid? current = Current;
            if (current != null && current != target) Drop();
            if (target is not { } id || Current == id) return;
            lock (_state)
                if (_failed is { } failed && failed.Id == id && _nowMs() - failed.At < (long)RetryAfterFailure.TotalMilliseconds) return;
            ShowGrant? grant;
            bool teacher;
            try { (grant, teacher) = await FetchAsync(id, ct); }
            catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                // Keyingi heartbeat'da qayta uriniladi.
                return;
            }
            // Ruxsat olinguncha qulflangan bo'lsa oyna ochilmaydi.
            if (grant == null || _locked()) return;
            lock (_state)
            {
                _current = id;
                _checked = teacher;
                _nextConfirm = _nowMs() + (long)ConfirmEvery.TotalMilliseconds;
            }
            if (!_channel.Open(grant))
                lock (_state) _current = null;
        }
        finally { _flow.Release(); }
    }

    // Har ~1 s: qulf bo'lsa yopadi, har 5 s da holatni hubdan tekshirib UI ga tasdiq beradi.
    public async Task TickAsync(CancellationToken ct)
    {
        await _flow.WaitAsync(ct);
        try
        {
            Guid id;
            bool teacher, due;
            lock (_state)
            {
                if (_current is not { } current) return;
                id = current;
                teacher = _checked;
                due = _nowMs() >= _nextConfirm;
            }
            if (_locked())
            {
                Drop();
                return;
            }
            if (!due) return;
            lock (_state) _nextConfirm = _nowMs() + (long)ConfirmEvery.TotalMilliseconds;
            if (teacher)
            {
                WatchStatusReply? status;
                try { status = await _hub.StatusAsync(ct); }
                catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
                {
                    // Aloqa vaqtincha yo'q: tasdiq bermaymiz; UI 12 s da yopadi, heartbeat xatosi ham yopadi.
                    return;
                }
                if (status == null || status.ShowId != id)
                {
                    Drop();
                    return;
                }
            }
            _channel.Confirm(id);
        }
        finally { _flow.Release(); }
    }

    // UI: oyna ulanolmadi, video kelmadi yoki uzatish to'xtadi. Faqat joriy ko'rsatuv uchun: eski oynadan kelgani yangisini uzmaydi.
    public void ViewerFailed(Guid showId)
    {
        lock (_state)
        {
            if (_current != showId) return;
            _failed = (showId, _nowMs());
            _current = null;
        }
        _channel.Close(showId);
    }

    // UI quvuri uzildi (UI yangidan ochiladi): oyna yo'q, keyingi heartbeat ko'rsatuvni qayta ochadi. Muvaffaqiyatsizlik hisoblanmaydi.
    public void ViewerGone()
    {
        lock (_state) _current = null;
    }

    // UI: Windows sessiyasi qulfi oynani yopgan va ochildi (Win+L). Muvaffaqiyatsizlik emas; saqlangan token eskirgan bo'lishi mumkin,
    // shuning uchun ruxsat qaytadan olinadi. Faqat joriy ko'rsatuv uchun.
    public Task ResumeAsync(Guid showId, CancellationToken ct)
    {
        lock (_state)
        {
            if (_current != showId) return Task.CompletedTask;
            _current = null;
        }
        return OnHeartbeatAsync(showId, ct);
    }

    // Agent to'xtaydi: oyna qolmasin.
    public void Stop()
    {
        Guid? current;
        lock (_state)
        {
            current = _current;
            _current = null;
        }
        if (current is { } id) _channel.Close(id);
    }

    private void Drop()
    {
        Guid? current;
        lock (_state)
        {
            current = _current;
            _current = null;
        }
        if (current is { } id) _channel.Close(id);
    }

    private async Task<(ShowGrant? Grant, bool Teacher)> FetchAsync(Guid target, CancellationToken ct)
    {
        var status = await _hub.StatusAsync(ct);
        if (status != null)
        {
            // Hub boshqa ko'rsatuvga o'tgan: keyingi heartbeat yangi id ni beradi.
            if (status.ShowId != target) return (null, false);
            var access = await _hub.GrantAsync(target, ct);
            return (access == null ? null : Build(target, access, ShowRole.Watch), true);
        }
        var peer = await _hub.GrantAsync(null, ct);
        return (peer == null ? null : Build(target, peer, null), false);
    }

    // `required`: o'qituvchi yo'lida faqat `watch`. Parametrsiz yo'lda `watch` (sinfdosh) va `publish` (taqdimotchi) ikkalasi ham to'g'ri.
    private ShowGrant? Build(Guid showId, ShowAccessReply access, ShowRole? required)
    {
        var role = access.Role switch { "watch" => ShowRole.Watch, "publish" => ShowRole.Publish, _ => (ShowRole?)null };
        if (role is not { } known || (required is { } only && known != only)) return null;
        if (!AllowedUrl(access.Url, _origin) || string.IsNullOrWhiteSpace(access.Token) || access.Token.Length > MaxToken) return null;
        return new ShowGrant(showId, known, _origin.GetLeftPart(UriPartial.Authority), new Uri(access.Url).GetLeftPart(UriPartial.Authority), access.Token,
            _clockOffsetMs?.Invoke() ?? 0);
    }

    // Signalizatsiya manzili hubning o'zi: `wss://<hub host>[:port]`, yo'l, so'rov, fragment va login yo'q. UI hubni o'zi bilmaydi, shuning uchun
    // shu yerda tekshiriladi (boshqa hostga token ketmasin). Companion `allowedShowUrl` ning `wss` qismi.
    public static bool AllowedUrl(string url, Uri hubOrigin)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var target)) return false;
        var expected = new UriBuilder(hubOrigin) { Scheme = "wss", Port = hubOrigin.Port }.Uri;
        return target.Scheme == "wss" && target.UserInfo.Length == 0 && target.Query.Length == 0 && target.Fragment.Length == 0 &&
               target.AbsolutePath == "/" && target == expected;
    }
}
