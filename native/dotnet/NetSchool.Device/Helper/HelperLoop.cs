using System.Text.Json;

namespace NetSchool.Device.Helper;

public interface IHelperHub
{
    Task<HelperLockState> LockStateAsync();
    Task ReportAsync(HelperStatus status);
}

// Klaviatura guard'i bilan xizmat tomonidagi bog'lanish.
public interface IKeyboardGuard
{
    void Set(bool locked);
    // active | off | failed. Guard ulanmagan bo'lsa bloklash paytida `failed`.
    string Hook { get; }
}

// Bloklash paytida o'quvchi sessiyasida yangi ochilgan dasturlarni to'xtatuvchi skaner (`ProcScanner`).
public interface IProcessGuard
{
    // active | off | failed.
    string State { get; }
    Exception? LastError { get; }
    // Sessiyadagi hozirgi jarayonlar baseline bo'ladi. `armed` false paytida hech narsa o'ldirilmaydi. false: yoqilmadi.
    bool Start(uint session, Func<bool> armed);
    // Qaytgandan keyin hech narsa o'ldirilmaydi.
    void Stop();
}

// O'quvchining ish stoli qobig'i (`%SystemRoot%\explorer.exe`).
public interface IShell
{
    bool Running(uint session);
    // Ishlamayotgan bo'lsa sessiya foydalanuvchisi nomidan ochadi.
    void Ensure(uint session, string userSid);
}

// Go `service.Service` orkestri (lock, siyosat, klaviatura guard'i, process guard, Ctrl+Alt+Del, dasturlar, hisoblar, MeshAgent,
// uyqu taqiqi, status). Bitta oqim: Start, so'ng Step; to'xtashda Stop. Hub so'rovlari va PowerShell kutilmaydi (tugagani keyingi
// Step'da olinadi): osilgan hub yoki sekin filtr lease muddatini ham, chaqiruvchi siklni ham kechiktirmaydi.
public sealed class HelperLoop(IHelperHub hub, LockLease lease, IPolicy policy, IKeyboardGuard guard, IProcessGuard processes, IShell shell,
    CadGuard cad, IClock clock, string version, Func<bool> dirReady, Action<string>? log = null, OsPolicyAgent? os = null,
    SoftwareAgent? software = null, AccountAgent? accounts = null, IMeshService? mesh = null, Func<IDisposable>? keepAwake = null,
    Func<string?>? legacy = null, AppsAgent? apps = null)
{
    private const long PollMs = 5_000, DriftMs = 10_000, CleanupMs = 30_000, StatusMs = 30_000;
    // Yangi sessiyada process guard baseline'i explorer paydo bo'lguncha, lekin ko'pi bilan shuncha kechiktiriladi.
    private const long LogonGraceMs = 60_000;
    // Sikl shuncha jim tursa process guard o'ldirishni to'xtatadi (klaviatura guard'ining 15 s qoidasi kabi).
    private const long StallMs = 15_000;
    private const long MeshMs = 15_000;

    private readonly Dictionary<string, string> _notes = [];
    private bool _ready, _sessionKnown;
    // Process guard oqimi ham o'qiydi (`armed`).
    private volatile bool _locked;
    private (uint Id, string UserSid)? _session;
    private string _policyState = HelperComponent.Off;
    private long _nextPoll, _nextDrift, _nextCleanup, _reportRetryAt, _sendingAt, _sentAt;
    private Task<HelperLockState>? _poll;
    private Task? _report;
    // Yuborilgan holat matni bilan solishtiriladi: ichidagi ro'yxatlar `==` bilan hech qachon teng chiqmaydi.
    private string? _sending, _sent;
    private readonly MeshRecovery _recovery = new();
    private Task<string>? _meshCheck;
    private Task? _meshStop;
    private bool _meshRestart, _awakeTried;
    private long _nextMesh;
    private string _meshState = "running";
    // `legacy:none` | `legacy:found` | null (noma'lum: yuborilmaydi, hisobotda "unreported").
    private string? _legacy;
    private IDisposable? _awake;
    private readonly CancellationTokenSource _cadStop = new();
    private Task? _cadTask;
    private bool _cadStarted, _cadLocked, _cadRetry, _guardDeferred, _guardFailed;
    private long _sessionSince, _beat;
    // Agent oqimidan o'qiladi.
    private volatile HardLockFacts _facts = new(false, "hook_unavailable");
    private volatile bool _hard;

    // Bloklash qo'llangan (guard va siyosat yoqilgan).
    public bool Locked => _locked;
    public HardLockFacts HardLock => _facts;
    public WallpaperState? Wallpaper => os?.Wallpaper;
    public Enforcement Enforcement => _hard ? Enforcement.Hard : Enforcement.Soft;

    // Shu boot'dagi muddati tugamagan lock tiklanadi; bloklash bo'lmasa qoldiq siyosat qaytariladi.
    public void Start()
    {
        _ready = dirReady();
        if (_ready) Restore();
        if (!lease.Locked && _ready && policy.Pending) RestorePolicy();
    }

    // `osAllowed`: false — Go helper holati hali noma'lum: OS cheklovlari, dasturlar, hisoblar, MeshAgent va uyqu taqiqi
    // yurmaydi; qulf yo'li bunga bog'liq emas.
    public void Step((uint Id, string UserSid)? session, bool companionRunning, bool osAllowed = true)
    {
        var now = clock.UptimeMs;
        Volatile.Write(ref _beat, now);
        // Katalog keyinroq tekshiruvdan o'tdi: saqlangan bloklash bir marta, hub javobidan oldin tiklanadi.
        if (!_ready && dirReady())
        {
            _ready = true;
            if (!lease.Locked) Restore();
        }
        Poll(now, osAllowed);
        // Lease hub'siz ham tugaydi.
        lease.Tick();
        Note("lock.json", lease.StoreError);
        if (!_sessionKnown || session != _session) MoveSession(session, now);

        var locked = lease.Locked;
        if (locked && _locked && _session != null && _guardDeferred) StartGuardWhenReady(now);
        if (locked && !_locked) Engage(now);
        else if (!locked && _locked) Release();
        else if (locked && _session != null && now >= _nextDrift)
        {
            _nextDrift = now + DriftMs;
            ApplyPolicy();
        }
        if (now >= _nextCleanup)
        {
            _nextCleanup = now + CleanupMs;
            _cadRetry = true;
            _legacy = legacy?.Invoke();
            // Faqat yiqilgan Start qayta uriniladi: ishlayotgan skaner hech qachon qayta baseline olmaydi.
            if (locked && _session != null && _guardFailed) StartGuard(_session.Value.Id);
            else if (!locked && _ready && policy.Pending) RestorePolicy();
        }
        DriveCad();
        if (osAllowed)
        {
            StepOs();
            StepDuties(now);
        }
        Note("process guard", processes.LastError);
        Report(now, companionRunning);

        var (hook, scan) = (guard.Hook, processes.State);
        _facts = hook == HelperComponent.Failed ? new(false, "hook_failed")
            : _policyState == HelperComponent.Failed ? new(false, _locked ? "policy_failed" : "policy_restore_failed")
            : scan == HelperComponent.Failed ? new(false, "process_guard_failed")
            : new(true);
        _hard = _locked && hook == HelperComponent.Active && _policyState == HelperComponent.Active && scan == HelperComponent.Active;
    }

    // Xizmat to'xtayapti: hamma narsa qaytariladi. lock.json qoladi: shu boot'da muddat ichida qayta ishga tushsa lock tiklanadi.
    // `restore: false`: Go helper'ga topshiriladi — jurnallarga, filtrga va explorer'ga tegilmaydi.
    public void Stop(bool restore = true)
    {
        StopGuard();
        guard.Set(false);
        var wasLocked = _locked;
        _locked = false;
        // msiexec va hisob amali darhol bekor qilinadi; kutish qulf qaytarilgandan keyin.
        software?.Cancel();
        accounts?.Cancel();
        apps?.Stop();
        _awake?.Dispose();
        _awake = null;
        // Davom etayotgan PowerShell o'ldiriladi (jurnal qoladi); bundan keyin bizning hech narsamiz ishlamaydi.
        _cadStop.Cancel();
        Wait(_cadTask);
        _cadTask = null;
        if (restore && _ready)
        {
            // Tezlari avval: SCM kutishni to'xtatsa ham siyosat qaytgan bo'ladi.
            RestorePolicy();
            using var limit = new CancellationTokenSource(TimeSpan.FromMilliseconds(CleanupMs));
            Wait(cad.SetAsync(false, limit.Token));
            NoteCad();
            if (wasLocked) EnsureShell();
        }
        // `restore` false: jurnallar Go helper'niki.
        Try("dastur amallari", () => software?.Stop(persist: restore && _ready));
        Try("hisob amallari", () => accounts?.Stop());
        // OS cheklovlari qaytarilmaydi (Go kabi): faqat fondagi ishi to'xtatiladi.
        os?.Stop();
        _facts = new(false, "hook_unavailable");
        _hard = false;
    }

    // Xatosi bloklashga ta'sir qilmaydi.
    private void StepOs()
    {
        if (!_ready || os == null) return;
        Try("os siyosati", () => os.Step(_session));
    }

    // Go `Service.Step` qolgan vazifalari. Hech biri bloklanmaydi (uzoq ish fonda) va xatosi qulfga ta'sir qilmaydi.
    private void StepDuties(long now)
    {
        if (keepAwake != null && !_awakeTried)
        {
            _awakeTried = true;
            Try("uyqu taqiqi", () => _awake = keepAwake());
        }
        if (mesh != null) Try("MeshAgent", () => StepMesh(now));
        if (_ready && software != null) Try("dastur amallari", () => software.Step(now));
        if (accounts != null) Try("hisob amallari", () => accounts.Step(now, _session, _ready));
        if (_ready && apps != null) Try("dasturlar ro'yxati", () => apps.Step(now));
    }

    private void StepMesh(long now)
    {
        if (_meshStop is { IsCompleted: true } stop)
        {
            _meshStop = null;
            Note("MeshAgent restart", stop.IsCompletedSuccessfully ? null : Failure(stop));
        }
        if (_meshCheck is { IsCompleted: true } check)
        {
            _meshCheck = null;
            _meshState = check.IsCompletedSuccessfully ? check.Result : "stopped";
            // `StepDuties` dagi "MeshAgent" kalitidan alohida: aks holda u shu qadamda xatoni "bartaraf" qilib, har 15 s da qayta yozilardi.
            Note("MeshAgent holati", Failure(check));
        }
        if (_meshStop != null || _meshCheck != null) return;
        if (_meshRestart)
        {
            (_meshRestart, _nextMesh) = (false, now + 1_000);
            _meshStop = mesh!.RestartAsync();
        }
        else if (now >= _nextMesh)
        {
            _nextMesh = now + MeshMs;
            _meshCheck = mesh!.CheckAsync();
        }
    }

    private void Try(string what, Action action)
    {
        try
        {
            action();
            Note(what, null);
        }
        catch (Exception e) { Note(what, e); }
    }

    private void Wait(Task? task)
    {
        try { task?.GetAwaiter().GetResult(); }
        catch (Exception e) { Note("Ctrl+Alt+Del amali", e); }
    }

    // PowerShell chaqiruvlari bittadan va fonda: tugagani shu yoki keyingi Step'da olinadi.
    private void DriveCad()
    {
        CadDone();
        if (_cadTask != null || !_ready) return;
        var token = _cadStop.Token;
        if (!_cadStarted)
        {
            _cadStarted = true;
            // Tiklangan lock bo'lsa qoldiq filtr ochilmaydi: Set(true) uni o'z zimmasiga oladi.
            if (!_locked) _cadTask = CadInit(token);
        }
        if (_cadTask == null && _locked != _cadLocked)
        {
            _cadLocked = _locked;
            _cadRetry = false;
            _cadTask = cad.SetAsync(_locked, token);
        }
        else if (_cadTask == null && _cadRetry)
        {
            _cadRetry = false;
            if (!_locked) _cadTask = cad.RetryAsync(token);
            else if (cad.State == CadGuard.Failed) _cadTask = cad.SetAsync(true, token);
        }
        CadDone();
    }

    private async Task CadInit(CancellationToken token)
    {
        await cad.RetryAsync(token);
        await cad.ProbeAsync(token);
    }

    private void CadDone()
    {
        if (_cadTask is not { IsCompleted: true } task) return;
        _cadTask = null;
        Wait(task);
        NoteCad();
    }

    private void NoteCad() =>
        Note("Ctrl+Alt+Del", cad.State is CadGuard.Failed or CadGuard.Unavailable ? new IOException($"{cad.State}: {cad.Reason}") : null);

    private void Restore()
    {
        lease.Restore();
        Note("lock.json", lease.StoreError);
    }

    private void Poll(long now, bool allowed)
    {
        if (_poll == null && now >= _nextPoll)
        {
            _nextPoll = now + PollMs;
            _poll = hub.LockStateAsync();
        }
        if (_poll is not { IsCompleted: true } poll) return;
        _poll = null;
        Note("hub lock-state", Failure(poll));
        var online = poll.IsCompletedSuccessfully ? poll.Result.MeshAgentOnline : null;
        if (mesh != null && allowed && _recovery.Observe(now, online))
        {
            log?.Invoke("hub MeshAgent'ni oflayn deyapti: xizmat qayta ishga tushiriladi");
            _meshRestart = true;
        }
        if (!poll.IsCompletedSuccessfully) return;
        lease.Apply(poll.Result);
        os?.Hint(poll.Result.Baseline, poll.Result.AppBlockSuspension, poll.Result.Lesson);
        accounts?.Hint(poll.Result.AccountAction);
        software?.Hint(poll.Result.SoftwareAction, poll.Result.Lesson != null);
        Try("yangilanish tasdig'i", () => software?.Online());
    }

    private void MoveSession((uint Id, string UserSid)? session, long now)
    {
        (_sessionKnown, _session, _sessionSince) = (true, session, now);
        if (_locked)
        {
            // Baseline yangi sessiya uchun qaytadan olinadi.
            StopGuard();
            if (session != null)
            {
                ApplyPolicy();
                StartGuardWhenReady(now);
            }
            else _policyState = HelperComponent.Off;
        }
        else if (_ready && policy.Pending) RestorePolicy();
    }

    private void Engage(long now)
    {
        _locked = true;
        guard.Set(true);
        if (_session != null)
        {
            ApplyPolicy();
            StartGuardWhenReady(now);
        }
        _nextDrift = now + DriftMs;
        _nextCleanup = now + CleanupMs;
    }

    private void Release()
    {
        _locked = false;
        guard.Set(false);
        StopGuard();
        RestorePolicy();
        // Bloklash paytida explorer qulab, qayta ochilgani guard tomonidan o'ldirilgan bo'lishi mumkin.
        EnsureShell();
    }

    // Kirish paytida explorer hali ochilmagan bo'lsa baseline kutadi (aks holda logon jarayonlari o'ldiriladi). Tekshiruv
    // xatosi kutishga sabab emas.
    private void StartGuardWhenReady(long now)
    {
        var id = _session!.Value.Id;
        if (now - _sessionSince < LogonGraceMs)
        {
            try
            {
                if (!shell.Running(id))
                {
                    _guardDeferred = true;
                    return;
                }
                Note("explorer tekshiruvi", null);
            }
            catch (Exception e) { Note("explorer tekshiruvi", e); }
        }
        _guardDeferred = false;
        StartGuard(id);
    }

    private void StartGuard(uint session) =>
        _guardFailed = !processes.Start(session, () => _locked && lease.Armed && clock.UptimeMs - Volatile.Read(ref _beat) < StallMs);

    private void StopGuard()
    {
        processes.Stop();
        (_guardDeferred, _guardFailed) = (false, false);
    }

    private void EnsureShell()
    {
        if (_session is not { } session) return;
        try
        {
            shell.Ensure(session.Id, session.UserSid);
            Note("explorer", null);
        }
        catch (Exception e) { Note("explorer", e); }
    }

    // Xato lock'ni bekor qilmaydi: imkoni boricha ko'p qiymat yozilgan, holat `failed`.
    private void ApplyPolicy()
    {
        try
        {
            policy.Apply(_session!.Value.UserSid);
            _policyState = HelperComponent.Active;
            Note("siyosat", null);
        }
        catch (Exception e)
        {
            _policyState = HelperComponent.Failed;
            Note("siyosat", e);
        }
    }

    private void RestorePolicy()
    {
        try
        {
            policy.Restore();
            Note("siyosatni tiklash", null);
        }
        catch (Exception e) { Note("siyosatni tiklash", e); }
        if (!_locked) _policyState = policy.Pending ? HelperComponent.Failed : HelperComponent.Off;
    }

    // Status o'zgarganda yoki 30 s da yuboriladi; yiqilsa 5 s dan keyin qayta.
    private void Report(long now, bool companionRunning)
    {
        Reported();
        if (_report != null || now < _reportRetryAt) return;
        string[] features = [.. software is { Ready: true } ? software.Features : [], .. _legacy is { } tag ? new[] { tag } : []];
        var status = new HelperStatus
        {
            Version = version,
            Hook = guard.Hook,
            Policy = _policyState,
            ProcessGuard = processes.State,
            Cad = cad.State,
            Companion = _session == null ? "no_session" : companionRunning ? "running" : "restarting",
            MeshAgent = _meshState,
            Features = features.Length > 0 ? features : null,
            Inventory = accounts?.Inventory,
        };
        var text = JsonSerializer.Serialize(status, JsonSerializerOptions.Web);
        if (text == _sent && now < _sentAt + StatusMs) return;
        (_sending, _sendingAt) = (text, now);
        _report = hub.ReportAsync(status);
        Reported();
    }

    private void Reported()
    {
        if (_report is not { IsCompleted: true } report) return;
        _report = null;
        var error = Failure(report);
        Note("hub status", error);
        if (error == null) (_sent, _sentAt) = (_sending, _sendingAt);
        else (_sent, _reportRetryAt) = (null, clock.UptimeMs + PollMs);
    }

    private static Exception? Failure(Task task) =>
        task.IsCompletedSuccessfully ? null : task.Exception?.InnerException ?? new OperationCanceledException();

    // Har Step'da takrorlanmasin: faqat xato matni o'zgarganda yoziladi.
    private void Note(string key, Exception? error)
    {
        var message = error?.Message ?? "";
        if (_notes.GetValueOrDefault(key, "") == message) return;
        _notes[key] = message;
        log?.Invoke(message.Length == 0 ? $"{key}: xato bartaraf bo'ldi" : $"{key}: {message}");
    }
}
