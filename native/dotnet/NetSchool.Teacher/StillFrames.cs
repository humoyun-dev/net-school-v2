using System.Diagnostics;
using System.Threading.Channels;

namespace NetSchool.Teacher;

// Windows faqat o‘zgargan tasvir uchun kadr beradi, media jarayoni va o‘quvchi oynasi esa 20 s jimlikdan keyin uziladi. Tasvir
// o‘zgarmasa oxirgi kadr shu yerdan takrorlanadi: har soniyada, tayanch kadr so‘ralganda va kodek kadrni ushlab turganda.
// WPF’siz: SessionCheck tekshiradi.
internal sealed class StillFrames(ChannelReader<byte[]> frames, Action<byte[]> release) : IDisposable
{
    internal static readonly TimeSpan RepeatAfter = TimeSpan.FromSeconds(1);
    // Harakatli tasvirda kadrlar bundan tez keladi (15 va 30 kadr/s), shuning uchun u yerda ortiqcha kodlash yo‘q.
    internal static readonly TimeSpan Wait = TimeSpan.FromMilliseconds(100);
    private byte[]? last;

    // Bitta nashr (yangi kodek); oldingi nashrning oxirgi kadri darhol yuboriladi. `written`: kodekdan chiqqan kadrlar soni.
    public void Run(Func<bool> keyRequested, Action<byte[]> encode, Func<long> written, CancellationToken token)
    {
        Task<bool>? incoming = null;
        long sent = 0, due = 0, at = 0;
        while (true)
        {
            incoming ??= frames.WaitToReadAsync(token).AsTask();
            var fresh = false;
            if (Task.WaitAny([incoming], (int)Wait.TotalMilliseconds, token) == 0)
            {
                if (!incoming.GetAwaiter().GetResult()) return;
                incoming = null;
                if (frames.TryRead(out var next))
                {
                    if (last != null) release(last);
                    last = next;
                    fresh = true;
                }
            }
            var key = keyRequested();
            if (last == null || !(fresh || key || sent == 0 || written() < due || Stopwatch.GetElapsedTime(at) >= RepeatAfter)) continue;
            at = Stopwatch.GetTimestamp();
            encode(last);
            sent++;
            // Kodek kadrni ushlab qolsa, shu kadr chiqquncha takrorlanadi.
            if (fresh || key || sent == 1) due = sent;
        }
    }

    public void Dispose()
    {
        if (last != null) release(last);
        last = null;
    }
}
