namespace NetSchool.Device;

// PC yonishi bilan yozuv: oxirgi "yoz" yo'riqnomasi diskka saqlanadi (`recording.json`), qayta ishga tushganda birinchi heartbeat'dan
// oldin shu yo'riqnoma bilan yozuv boshlanadi (imtihon kuzatuvi uzilmasin). Hub keyin "yozma" desa (ijara yo'q) kesh tozalanadi.
// Baytlar emas, faqat yo'riqnoma (segmentSeconds/fps/maxWidth/bitrate/leaseMs va dars identifikatori) saqlanadi.
public sealed class RecordingCache(string statePath, Action<string>? log = null)
{
    private readonly Lock _gate = new();
    private RecordingDirectiveFile? _last;

    // Hub bergan yo'riqnomani saqlaydi; faqat o'zgarganda yoziladi (har heartbeat'da disk yozuvi bo'lmasin).
    public void Save(Guid? lessonId, RecordingLease lease)
    {
        var next = new RecordingDirectiveFile
        {
            LessonId = lessonId,
            SegmentSeconds = lease.SegmentSeconds,
            Fps = lease.Fps,
            MaxWidth = lease.MaxWidth,
            BitrateKbps = lease.BitrateKbps,
            LeaseMs = lease.LeaseMs,
        };
        lock (_gate)
        {
            if (next == _last) return;
            _last = next;
        }
        try { JsonFile.Write(statePath, next, DeviceJson.Default.RecordingDirectiveFile); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log($"recording cache unwritable ({e.GetType().Name})"); }
    }

    // Hub aniq (200) "yozma" dedi yoki qurilma rad etildi: kesh o'chiriladi (keyingi boot'da yozuv boshlanmaydi). Tarmoq xatosida chaqirilmaydi.
    public void Clear()
    {
        lock (_gate)
        {
            if (_last == null) return;
            _last = null;
        }
        try { File.Delete(statePath); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // Boot'da: saqlangan yo'riqnoma bo'lsa shu bilan yozuvni boshlash uchun `RecordingStart` (yo'q bo'lsa null). `LeaseMs` - birinchi
    // heartbeat'gacha bo'lgan oyna: UI shu muddat ichida yangilanish (ijara) kelmasa o'z monoton soatida o'zi to'xtaydi.
    public RecordingStart? Restore()
    {
        RecordingDirectiveFile? saved;
        try { saved = JsonFile.Read(statePath, DeviceJson.Default.RecordingDirectiveFile); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Log($"recording cache unreadable ({e.GetType().Name})");
            return null;
        }
        if (saved == null) return null;
        lock (_gate) _last = saved;
        return new RecordingStart(saved.LessonId, saved.SegmentSeconds, saved.Fps, saved.MaxWidth, saved.BitrateKbps, saved.LeaseMs);
    }

    private void Log(string message)
    {
        try { log?.Invoke(message); }
        catch (Exception) { }
    }
}
