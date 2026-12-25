using System.Text.RegularExpressions;

namespace NetSchool.Device;

// Ekran yozuvi qoidalari (ADR 0030, spec §13): hub chegarasi va saqlash muddatlari. Baytlar faqat spool fayllarida.
public static class RecordingLimits
{
    // Hub `RECORDINGS_MAX_SEGMENT_BYTES`: kattaroq bo'lak hech qachon qabul qilinmaydi.
    public const int MaxSegmentBytes = 32 * 1024 * 1024;
    // UI shu hajmga yetmasdan bo'lakni yopadi (`segmentSeconds` hali tugamagan bo'lsa ham): hub rad etadigan bo'lak chiqmasin.
    public const int RotateBytes = 24 * 1024 * 1024;
    // Hubga yuborilmagan bo'laklar: arxiv qoidasi bilan diskdagi joyga qarab 15 GiB gacha (~60 soat yozuv), joy bo'lmasa ham 1 GiB (~4 soat).
    public const long SpoolMinBytes = 1L << 30;
    public static readonly TimeSpan ArchiveMaxAge = TimeSpan.FromDays(7);
    // Kompyuterdagi nusxa hajmi: diskda joy bo'lsa 15 GiB (7 kun × 8 soat, o'lchangan ~230 MB/soat), diskda `DiskReserveBytes` bo'sh qolishi uchun
    // kamayadi, lekin 2 GiB dan kam emas. Eski Companion papkasi (`LegacyRecordingCleanup`) har doim 2 GiB.
    public const long ArchiveMaxBytes = 2L << 30;
    public const long VideoMaxBytes = 15L << 30;
    public const long DiskReserveBytes = 10L << 30;
    // Ruxsat oxiridan oldin treklarni yopish va oxirgi bo'lakni berish uchun qoldiriladigan vaqt.
    public static readonly TimeSpan StopMargin = TimeSpan.FromMilliseconds(500);
    // Ekran olish uzilgach (Win+L, UAC) shu darsning o'zida qayta urinish oralig'i.
    public static readonly TimeSpan Retry = TimeSpan.FromSeconds(30);
    // `recording{...}` ga UI javobi (belgi chizilishi) uchun muddat.
    public static readonly TimeSpan StartTimeout = TimeSpan.FromSeconds(15);
    // To'xtatishda UI oxirgi bo'lakni berib `recordingStopped` yuborishini kutish (belgi shu vaqtgacha turadi). Osilgan UI to'xtatishni undan ortiq ushlamaydi.
    public static readonly TimeSpan StopWait = TimeSpan.FromSeconds(2);
}

// `lesson.recordingLease` (faqat ruxsatli faol darsda) va `recordingLease` (imtihon): har heartbeat'da yangilanadi (ko'pi bilan 20 s). Imtihonni hub
// uzilganda agentning o'zi davom ettiradi (`Agent.HoldExamAsync`).
public sealed record RecordingLease
{
    public required int SegmentSeconds { get; init; }
    public required int Fps { get; init; }
    public required int MaxWidth { get; init; }
    public required int BitrateKbps { get; init; }
    public required string ExpiresAt { get; init; }
    public required int LeaseMs { get; init; }
    // Faqat imtihonda: admin yozuvni yoqqan payt (hub vaqti). Shu imtihonning hamma bo'laklari bitta faylga yig'iladi. Eski hub yubormaydi.
    public string? StartedAt { get; init; }
}

// Sink'ga beriladigan sozlama. `LessonId` null: darssiz (imtihon) yozuvi — bo'lak darsga bog'lanmaydi (declare `captureMode: exam`).
// `LeaseMs`: ruxsatning qolgan muddati; UI uni o'z monoton soatida sanaydi va xizmat yolg'iz qolsa (quvur uzilsa) ham o'zi to'xtaydi (overlay ijarasi kabi).
public sealed record RecordingStart(Guid? LessonId, int SegmentSeconds, int Fps, int MaxWidth, int BitrateKbps, int LeaseMs)
{
    // Hub vaqti minus shu kompyuterning monoton soati (ms), ruxsat kelgan lahzada. Bo'lak vaqti hubga shu soatda beriladi; null: noma'lum.
    public long? HubClock { get; init; }
    // Imtihon boshlangan payt (epoch ms): shu imtihon faylining kaliti. Darsda va eski hubda null.
    public long? ExamAt { get; init; }
    // Boshqa dars yoki boshqa imtihon: yozuv qayta boshlanadi, bitta bo'lak ikkalasiga tegishli bo'lib qolmaydi.
    internal (Guid?, long?) Source => (LessonId, ExamAt);
}

// Ekran olish chegarasi. `StartAsync` belgi chizilib tasdiqlangandan keyin tugaydi (undan oldin kadr olinmaydi) yoki sabab kodi
// bilan istisno beradi; `ct` bekor qilinsa (to'xtatildi) OperationCanceledException. `OnFailed` bir marta ulanadi: start muvaffaqiyatli
// bo'lgach olish uzilsa chaqiriladi. Sink bo'laklarni o'zi spool'ga yozadi. `StartAsync`/`StopAsync` chaqiruvlarini sink ketma-ketlashtiradi.
public interface IRecordingSink
{
    Task StartAsync(RecordingStart start, CancellationToken ct);
    // Ishlab turgan yozuvga ruxsat yangilandi: `leaseMs` hozirdan qolgan muddat, `hubClock` — `RecordingStart.HubClock`. Bloklamaydi, xato bermaydi.
    void Renew(int leaseMs, long? hubClock);
    void OnFailed(Action<string> callback);
    Task StopAsync();
}

public enum RecorderState { Off, On, Unsupported }

// Ekran olishni boshqaradi (Companion `ScreenRecorder`): navbat ham, spool'ga tegish ham yo'q. `StopAsync` hech narsani o'chirmaydi.
public sealed partial class Recorder
{
    private readonly IRecordingSink _sink;
    private readonly IClock _clock;
    private readonly TimeSpan _retry;
    private readonly Lock _gate = new();
    private bool _running, _unsupported, _retrying;
    private (Guid?, long?) _source;
    // StopAsync/StartAsync har yangi sessiyada oshadi: eski sessiyaning kechikkan natijalari e'tiborsiz qoladi.
    private long _gen;
    private long _retryAt;
    private string? _failure;
    private CancellationTokenSource? _starting;

    public Recorder(IRecordingSink sink, IClock? clock = null, TimeSpan? retry = null)
    {
        _sink = sink;
        _clock = clock ?? new DeviceClock();
        _retry = retry ?? RecordingLimits.Retry;
        sink.OnFailed(reason => _ = FailedAsync(reason));
    }

    public RecorderState State
    {
        get
        {
            lock (_gate) return _unsupported || _retrying ? RecorderState.Unsupported : _running ? RecorderState.On : RecorderState.Off;
        }
    }

    // `Unsupported` bo'lsa oxirgi xato kodi, aks holda null.
    public string? Failure
    {
        get
        {
            lock (_gate) return _unsupported || _retrying ? _failure : null;
        }
    }

    // Har heartbeat'da chaqiriladi: ishlab turgan yozuvda hech narsa qilmaydi; `Unsupported` bo'lsa `retry` o'tgach shu darsda qayta urinadi
    // (`now`: to'siq yo'qoldi, masalan UI ulandi — kutmasdan).
    // shortcut: yo'riqnoma (fps, kenglik) o'zgarsa qayta ishga tushirilmaydi, keyingi darsda yangilanadi.
    public async Task StartAsync(RecordingStart start, bool now = false)
    {
        Task? stopping = null;
        var renew = false;
        lock (_gate)
        {
            // Har heartbeat ruxsatni yangilaydi: ishlab turgan yozuv muddati sinkka yetkaziladi (UI uni o'z soatida sanaydi).
            renew = _running && !_retrying && start.Source == _source;
            if (_running && start.Source != _source) stopping = StopLocked();
            else if (_unsupported && (now || start.Source != _source || _clock.MonotonicMs >= _retryAt))
            {
                _retrying = start.Source == _source;
                _unsupported = false;
            }
        }
        if (renew)
        {
            try { _sink.Renew(start.LeaseMs, start.HubClock); }
            catch (Exception) { }
            // Shu orada Stop kelgan bo'lsa yangilash yozuvni qayta boshlamasin.
            return;
        }
        if (stopping != null)
        {
            long g;
            lock (_gate) g = _gen;
            await stopping;
            // Kutish paytida tashqi Stop keldi: yozuv boshlanmaydi.
            lock (_gate)
                if (_gen != g) return;
        }
        long gen;
        CancellationTokenSource starting;
        lock (_gate)
        {
            if (_running || _unsupported) return;
            _running = true;
            _source = start.Source;
            gen = ++_gen;
            starting = _starting = new CancellationTokenSource();
        }
        try
        {
            await _sink.StartAsync(start, starting.Token);
        }
        catch (Exception e)
        {
            var cancelled = starting.IsCancellationRequested;
            lock (_gate)
            {
                if (gen != _gen || cancelled) return; // kutish paytida to'xtatildi
                _failure = FailureCode(e is OperationCanceledException ? "cancelled" : e.Message);
                _running = false;
                _retrying = false;
                _unsupported = true;
                _retryAt = _clock.MonotonicMs + (long)_retry.TotalMilliseconds;
            }
            // Yarim ochilgan sink oqib qolmasin.
            await Quietly(_sink.StopAsync());
            return;
        }
        finally
        {
            lock (_gate) if (ReferenceEquals(_starting, starting)) _starting = null;
            starting.Dispose();
        }
        bool stale;
        lock (_gate)
        {
            if (gen == _gen) _retrying = false;
            // Start kutilayotganda Stop kelgan: sink ishga tushib bo'ldi, lekin yozuv kerak emas (maxfiylik).
            stale = gen != _gen && !_running;
        }
        if (stale) await Quietly(_sink.StopAsync());
    }

    public Task StopAsync()
    {
        lock (_gate) return StopLocked();
    }

    private Task StopLocked()
    {
        _unsupported = false;
        _retrying = false;
        // Allaqachon to'xtagan bo'lsa ham gen oshadi: kutayotgan Start buni sezib to'xtaydi.
        _gen++;
        _starting?.Cancel();
        if (!_running) return Task.CompletedTask;
        _running = false;
        return Quietly(_sink.StopAsync());
    }

    // Ekran olish yozuv paytida uzildi: yolg'on "yozilmoqda" demaymiz, `retry` dan keyin qayta urinadi.
    private async Task FailedAsync(string reason)
    {
        lock (_gate)
        {
            if (!_running) return;
            _failure = FailureCode(reason);
            _running = false;
            _unsupported = true;
            _retryAt = _clock.MonotonicMs + (long)_retry.TotalMilliseconds;
            _gen++;
        }
        await Quietly(_sink.StopAsync());
    }

    private static async Task Quietly(Task task)
    {
        try { await task; }
        catch (Exception) { }
    }

    // Ekran olish xatosi sababi hubga capability `reason` ida boradi: faqat qisqa xavfsiz kod (matn, yo'l yoki bayt emas).
    public static string FailureCode(string? value) => value != null && Code().IsMatch(value) ? value : "error";

    [GeneratedRegex("^[A-Za-z0-9_]{1,40}$")]
    private static partial Regex Code();
}
