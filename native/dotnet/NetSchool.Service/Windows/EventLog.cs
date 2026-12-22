namespace NetSchool.Service;

// Go `service/loglimit.go`: bir xil xabar Event Log'ga 10 daqiqada bir marta (30–60 s dagi qayta urinishlar jurnalni
// to'ldirmasin). Xotira 64 ta xabar bilan chegaralangan.
internal sealed class LogLimiter(Func<long> nowMs)
{
    private const long WindowMs = 600_000;
    internal const int Max = 64;
    private readonly Dictionary<string, long> _seen = [];

    internal int Count
    {
        get { lock (_seen) return _seen.Count; }
    }

    public bool Allow(string message)
    {
        lock (_seen)
        {
            var now = nowMs();
            if (_seen.TryGetValue(message, out var at) && now - at < WindowMs) return false;
            if (_seen.Count >= Max)
            {
                foreach (var old in _seen.Where(e => now - e.Value >= WindowMs).Select(e => e.Key).ToList()) _seen.Remove(old);
                // shortcut: hamma yozuv oyna ichida bo'lsa tozalab yuboriladi (eng ko'pi bilan bir necha takror o'tadi).
                if (_seen.Count >= Max) _seen.Clear();
            }
            _seen[message] = now;
            return true;
        }
    }

    public Action<string> Wrap(Action<string> write) => message =>
    {
        if (Allow(message)) write(message);
    };
}
