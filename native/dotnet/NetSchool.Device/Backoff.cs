namespace NetSchool.Device;

// Qayta urinish oralig'i (full jitter): `[0, cap)` dan tekis tasodifiy. `cap` min'dan boshlanib har chaqiriqda
// ikki baravar oshadi va max'dan oshmaydi. Barcha qayta urinish sikllari (heartbeat, poll, capability, yuklovchilar) shuni ishlatadi:
// hub qayta ishga tushganda yuzlab kompyuter bir vaqtda urilmasin. Ko'p oqimdan xavfsiz emas: har sikl o'zinikini oladi.
public sealed class Backoff
{
    private readonly TimeSpan _min;
    private readonly TimeSpan _max;
    private readonly Random _rng;
    private TimeSpan _cap;

    public Backoff(TimeSpan min, TimeSpan max, Random rng)
    {
        (_min, _max, _rng, _cap) = (min, max, rng, min);
    }

    public TimeSpan Next()
    {
        var delay = TimeSpan.FromTicks((long)(_rng.NextDouble() * _cap.Ticks));
        _cap = TimeSpan.FromTicks(Math.Min(_cap.Ticks * 2, _max.Ticks));
        return delay;
    }

    public void Reset() => _cap = _min;
}
