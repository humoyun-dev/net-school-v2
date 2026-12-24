using NetSchool.Device;

namespace NetSchool.Service;

// Agentning `IRecordingSink` i o'quvchi sessiyasidagi UI orqali: UI belgini chizadi, ekranni oladi va MP4 bo'laklarini quvurga beradi,
// xizmat ularni spool'ga yozadi. Belgi chizilib tasdiqlanmaguncha `StartAsync` tugamaydi (undan oldin kadr olinmaydi).
// Spool papkalari xizmat ishga tushgach (eski stek ketgandan keyin) tayyorlanadi, agent esa undan oldin ham yaratilishi mumkin: yuklovchi va
// UI quvuri shu o'ramdan joriy spool'ni oladi. Spool yo'q bo'lsa ro'yxat bo'sh, yozuv boshlanmaydi (`spool_unavailable`).
internal sealed class SpoolHolder : ISpoolStore
{
    private volatile RecordingSpool? _current;

    public RecordingSpool? Current
    {
        get => _current;
        set => _current = value;
    }

    public IReadOnlyList<SpoolEntry> List() => _current?.List() ?? [];
    public Stream OpenRead(string key) => (_current ?? throw new FileNotFoundException(key)).OpenRead(key);
    public void Remove(string key) => _current?.Remove(key);
    public void Archive(string key) => _current?.Archive(key);
    public long TotalBytes() => _current?.TotalBytes() ?? 0;
    public bool Attached => _current != null;
}

// Bitta tozalagich ishlagan davrdagi spool ulanishi. `Trust(true/false)` tozalagichdan keladi, `Dispose` ulanishni qaytarib bo'lmas yopadi: ishlab
// turgan (to'xtatilayotgan) tozalash o'tishi keyinroq `Trust(true)` chaqirsa ham eskirgan spool qayta ulanmaydi.
internal sealed class SpoolAttachment : IDisposable
{
    private readonly Lock _gate = new();
    private readonly SpoolHolder _holder;
    private readonly RecordingSpool _spool;
    private bool _closed;

    public SpoolAttachment(SpoolHolder holder, RecordingSpool spool)
    {
        (_holder, _spool) = (holder, spool);
        _holder.Current = spool;
    }

    public void Trust(bool ok)
    {
        lock (_gate)
            if (!_closed) _holder.Current = ok ? _spool : null;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _closed = true;
            if (ReferenceEquals(_holder.Current, _spool)) _holder.Current = null;
        }
    }
}

internal sealed class UiRecordingSink(PipeStudentUi ui) : IRecordingSink
{
    public Task StartAsync(RecordingStart start, CancellationToken ct) => ui.StartRecordingAsync(start, RecordingLimits.StartTimeout, ct);

    public void Renew(int leaseMs, long? hubClock) => ui.RenewRecording(leaseMs, hubClock);

    public void OnFailed(Action<string> callback) => ui.RecordingFailed = callback;

    // UI oxirgi bo'lakni berib yopilishi uchun StopWait gacha kutiladi; osilgan UI to'xtatishni ushlab turmaydi.
    public Task StopAsync() => ui.StopRecordingAsync(RecordingLimits.StopWait);
}
