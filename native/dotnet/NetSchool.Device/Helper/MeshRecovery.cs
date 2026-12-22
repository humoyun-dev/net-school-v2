namespace NetSchool.Device.Helper;

// MeshAgent xizmati (Go `meshwatch`): u to'xtab qolsa qayta ishga tushiriladi.
public interface IMeshService
{
    // running | restarted (to'xtagan edi, ishga tushirildi) | stopped. O'rnatilmagan yoki ishga tushmasa istisno.
    Task<string> CheckAsync();
    // Ishlab turgan, lekin hub'ga ulanmagan xizmatga to'xtash buyrug'i; keyingi CheckAsync uni ishga tushiradi.
    Task RestartAsync();
}

// Go `service/meshrecovery.go`. Xizmat "Running" bo'lib, hub'ga ulanmay qotib qolishi mumkin: buni faqat hub biladi. Odatdagi
// yuklanish va qayta ulanish ~1 daqiqa, shuning uchun 4 daqiqa uzluksiz oflayn kutiladi; keyingi urinishlar 5 daqiqadan 1 soatgacha.
internal sealed class MeshRecovery
{
    private const long OutageMs = 240_000, BackoffMs = 300_000, MaxBackoffMs = 3_600_000;
    private bool _down;
    private long _since, _next, _backoff;

    // `online`: hub'ning javobi; null — bilmaydi yoki so'rov yiqildi. true: xizmatni qayta ishga tushirish kerak.
    public bool Observe(long now, bool? online)
    {
        if (online != false)
        {
            _down = false;
            if (online == true) (_next, _backoff) = (0, 0);
            return false;
        }
        if (!_down) (_down, _since) = (true, now);
        if (now - _since < OutageMs || now < _next) return false;
        _backoff = Math.Min(Math.Max(2 * _backoff, BackoffMs), MaxBackoffMs);
        _next = now + _backoff;
        return true;
    }
}
