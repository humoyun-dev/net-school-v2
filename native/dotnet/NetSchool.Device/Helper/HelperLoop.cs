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

// Go `service.Service` orkestri (lock, siyosat, klaviatura guard'i, status). Bitta oqim: Start, so'ng Step; to'xtashda Stop.
// Hub so'rovlari kutilmaydi (tugagani keyingi Step'da olinadi): osilgan hub lease muddatini ham, chaqiruvchi siklni ham kechiktirmaydi.
public sealed class HelperLoop(IHelperHub hub, LockLease lease, IPolicy policy, IKeyboardGuard guard, IClock clock, string version,
    Func<bool> dirReady, Action<string>? log = null)
{
    private const long PollMs = 5_000, DriftMs = 10_000, CleanupMs = 30_000, StatusMs = 30_000;

    private readonly Dictionary<string, string> _notes = [];
    private bool _ready, _sessionKnown, _locked;
    private (uint Id, string UserSid)? _session;
    private string _policyState = HelperComponent.Off;
    private long _nextPoll, _nextDrift, _nextCleanup, _reportRetryAt, _sendingAt, _sentAt;
    private Task<HelperLockState>? _poll;
    private Task? _report;
    private HelperStatus? _sending, _sent;
    // Agent oqimidan o'qiladi.
    private volatile HardLockFacts _facts = new(false, "hook_unavailable");
    private volatile bool _hard;

    // Bloklash qo'llangan (guard va siyosat yoqilgan).
    public bool Locked => _locked;
    public HardLockFacts HardLock => _facts;
    public Enforcement Enforcement => _hard ? Enforcement.Hard : Enforcement.Soft;

    // Shu boot'dagi muddati tugamagan lock tiklanadi; bloklash bo'lmasa qoldiq siyosat qaytariladi.
    public void Start()
    {
        _ready = dirReady();
        if (_ready) Restore();
        if (!lease.Locked && _ready && policy.Pending) RestorePolicy();
    }

    public void Step((uint Id, string UserSid)? session, bool companionRunning)
    {
        var now = clock.UptimeMs;
        // Katalog keyinroq tekshiruvdan o'tdi: saqlangan bloklash bir marta, hub javobidan oldin tiklanadi.
        if (!_ready && dirReady())
        {
            _ready = true;
            if (!lease.Locked) Restore();
        }
        Poll(now);
        // Lease hub'siz ham tugaydi.
        lease.Tick();
        Note("lock.json", lease.StoreError);
        if (!_sessionKnown || session != _session) MoveSession(session);

        var locked = lease.Locked;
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
            if (!locked && _ready && policy.Pending) RestorePolicy();
        }
        Report(now, companionRunning);

        var hook = guard.Hook;
        _facts = hook == HelperComponent.Failed ? new(false, "hook_failed")
            : _policyState == HelperComponent.Failed ? new(false, _locked ? "policy_failed" : "policy_restore_failed")
            : new(true);
        _hard = _locked && hook == HelperComponent.Active && _policyState == HelperComponent.Active;
    }

    // Xizmat to'xtayapti: hamma narsa qaytariladi. lock.json qoladi: shu boot'da muddat ichida qayta ishga tushsa lock tiklanadi.
    // `restorePolicy: false`: jurnal Go helper'ga topshiriladi.
    public void Stop(bool restorePolicy = true)
    {
        guard.Set(false);
        _locked = false;
        if (restorePolicy && _ready) RestorePolicy();
        _facts = new(false, "hook_unavailable");
        _hard = false;
    }

    private void Restore()
    {
        lease.Restore();
        Note("lock.json", lease.StoreError);
    }

    private void Poll(long now)
    {
        if (_poll == null && now >= _nextPoll)
        {
            _nextPoll = now + PollMs;
            _poll = hub.LockStateAsync();
        }
        if (_poll is not { IsCompleted: true } poll) return;
        _poll = null;
        Note("hub lock-state", Failure(poll));
        if (poll.IsCompletedSuccessfully) lease.Apply(poll.Result);
    }

    private void MoveSession((uint Id, string UserSid)? session)
    {
        (_sessionKnown, _session) = (true, session);
        if (_locked)
        {
            if (session != null) ApplyPolicy();
            else _policyState = HelperComponent.Off;
        }
        else if (_ready && policy.Pending) RestorePolicy();
    }

    private void Engage(long now)
    {
        _locked = true;
        guard.Set(true);
        if (_session != null) ApplyPolicy();
        _nextDrift = now + DriftMs;
        _nextCleanup = now + CleanupMs;
    }

    private void Release()
    {
        _locked = false;
        guard.Set(false);
        RestorePolicy();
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
        var status = new HelperStatus
        {
            Version = version,
            Hook = guard.Hook,
            Policy = _policyState,
            // Process guard va Ctrl+Alt+Del Task 13 da: ungacha `failed` (Go `failedProcGuard` kabi), hub `hard` demaydi.
            ProcessGuard = HelperComponent.Failed,
            Cad = "failed",
            Companion = _session == null ? "no_session" : companionRunning ? "running" : "restarting",
            // MeshAgent kuzatuvi Task 16 da: ungacha Go'ning birinchi tekshiruvgacha bo'lgan qiymati.
            MeshAgent = "running",
        };
        if (status == _sent && now < _sentAt + StatusMs) return;
        (_sending, _sendingAt) = (status, now);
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
