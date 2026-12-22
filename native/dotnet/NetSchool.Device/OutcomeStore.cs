
namespace NetSchool.Device;

public enum OutcomeStatus { Succeeded, Failed }

// Buyruq natijasi: kvitansiya shundan hosil bo'ladi. `Reason` faqat `Failed` uchun (unsupported | permission_required | error).
public sealed record Outcome(OutcomeStatus Status, string? Reason = null)
{
    public static Outcome Succeeded { get; } = new(OutcomeStatus.Succeeded);
    public static Outcome Error { get; } = new(OutcomeStatus.Failed, "error");
    public static Outcome Unsupported { get; } = new(OutcomeStatus.Failed, "unsupported");

    internal static bool ValidReason(string? reason) => reason is "unsupported" or "permission_required" or "error";
}

// Bajarilgan buyruqlar (takroriy yetkazishni qayta bajarmaslik) va yuborilmagan yakuniy kvitansiyalar: `%state%/outcomes.json`.
// Natija avval shu yerga yoziladi, keyin kvitansiya ketadi; jarayon o'rtada o'lsa yozuv `Pending` bo'lib qoladi va qayta yuboriladi.
// Companion `cache.ts` jadvalining o'rniga. Yozilmagan (`Pending`) natija tasdiqqacha qoladi, tasdiqlanganlari 24 soat va 1000 ta bilan cheklangan.
public sealed class OutcomeStore
{
    public const long OutcomeTtlMs = 24L * 60 * 60 * 1000;
    private const int MaxSettled = 1_000;
    private const int PendingBatch = 32;

    private readonly Lock _gate = new();
    private readonly string _path;
    private readonly List<OutcomeRecord> _records;
    private long _seq;

    public OutcomeStore(string path)
    {
        _path = path;
        // Buzilgan fayl "yozuv yo'q" deb o'qiladi; noma'lum yoki yaroqsiz qatorlar tashlanadi.
        var saved = JsonFile.Read(path, DeviceJson.Default.OutcomesFile);
        _records = saved?.Outcomes.Where(Valid).ToList() ?? [];
        _seq = Math.Max(saved?.Seq ?? 0, _records.Select(r => r.Seq).DefaultIfEmpty(0).Max());
    }

    private static bool Valid(OutcomeRecord r) =>
        r.Status == "succeeded" ? r.Reason == null : r.Status == "failed" && Outcome.ValidReason(r.Reason);

    public Outcome? Get(Guid id)
    {
        lock (_gate)
        {
            var record = _records.Find(r => r.Id == id);
            return record == null ? null : new Outcome(record.Status == "succeeded" ? OutcomeStatus.Succeeded : OutcomeStatus.Failed, record.Reason);
        }
    }

    // Qayta yozish natijani almashtiradi va uni yana yuborilmagan deb belgilaydi.
    public void Record(Guid id, Outcome outcome, long nowMs)
    {
        lock (_gate)
        {
            _records.RemoveAll(r => r.Id == id);
            _records.Add(new OutcomeRecord
            {
                Id = id,
                Status = outcome.Status == OutcomeStatus.Succeeded ? "succeeded" : "failed",
                Reason = outcome.Status == OutcomeStatus.Failed ? outcome.Reason : null,
                At = nowMs,
                Pending = true,
                Seq = ++_seq,
            });
            Save();
        }
    }

    // Eng eskisidan boshlab, bir martada 32 tagacha.
    public IEnumerable<Guid> Pending()
    {
        lock (_gate)
            return _records.Where(r => r.Pending).OrderBy(r => r.At).ThenBy(r => r.Seq).Take(PendingBatch).Select(r => r.Id).ToList();
    }

    public void Settle(Guid id, long nowMs)
    {
        lock (_gate)
        {
            var index = _records.FindIndex(r => r.Id == id);
            if (index >= 0) _records[index] = _records[index] with { Pending = false };
            _records.RemoveAll(r => !r.Pending && r.At < nowMs - OutcomeTtlMs);
            var keep = _records.Where(r => !r.Pending).OrderByDescending(r => r.At).ThenByDescending(r => r.Seq).Take(MaxSettled).Select(r => r.Id).ToHashSet();
            _records.RemoveAll(r => !r.Pending && !keep.Contains(r.Id));
            Save();
        }
    }

    private void Save() => JsonFile.Write(_path, new OutcomesFile { Seq = _seq, Outcomes = _records }, DeviceJson.Default.OutcomesFile);
}
