namespace NetSchool.Student.Windows;

internal sealed record WatchFrame(int Width, int Height, byte[] Pixels);

// Har ochilgan oynaning o‘z kadri, taymeri va bekor qilish tokeni bor.
internal sealed class WatchFrames : IAsyncDisposable
{
    // 20 s: birinchi kadrgacha ham, kadrlar orasida ham. Sinov qisqartiradi.
    internal static TimeSpan SilenceLimit { get; set; } = TimeSpan.FromSeconds(20);
    private readonly TimeProvider clock;
    private readonly object gate = new();
    private readonly CancellationTokenSource lifetime = new();
    private readonly TaskCompletionSource<string> ended = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly ITimer watchdog;
    private Task cancellation = Task.CompletedTask;
    private long receivedAt;
    private WatchFrame? latest;
    private Repaint? repaint;

    internal WatchFrames(TimeProvider? clock = null)
    {
        this.clock = clock ?? TimeProvider.System;
        receivedAt = this.clock.GetTimestamp();
        watchdog = this.clock.CreateTimer(_ => CheckSilence(), null, SilenceLimit, Timeout.InfiniteTimeSpan);
        Token = lifetime.Token;
    }

    internal CancellationToken Token { get; }
    internal Task<string> Ended => ended.Task;

    internal void Present(int width, int height, byte[] pixels)
    {
        lock (gate)
        {
            if (Ended.IsCompleted) return;
            var now = clock.GetTimestamp();
            if (clock.GetElapsedTime(receivedAt, now) >= SilenceLimit)
                EndLocked($"{(int)SilenceLimit.TotalSeconds} soniya davomida kadr kelmadi.");
            else if (width is <= 0 or > 8192 || height is <= 0 or > 8192 ||
                     (long)width * height > 4096L * 2160 || pixels.LongLength != (long)width * height * 4)
                EndLocked("Kadr o‘lchami yaroqsiz.");
            else
            {
                latest = new(width, height, pixels);
                receivedAt = now;
            }
        }
        Volatile.Read(ref repaint)?.Request();
    }

    internal WatchFrame? Latest { get { lock (gate) return latest; } }

    // Oynaga faqat uyg'otish xabari yuboriladi. Chizish paytida u Latest'dan eng yangi kadrni oladi.
    internal IDisposable SubscribeRepaint(Action<Action> post, Action invalidate)
    {
        var subscription = new Repaint(this, post, invalidate);
        bool changed;
        lock (gate)
        {
            if (repaint is not null) throw new InvalidOperationException("Namoyish oynasi allaqachon ulangan.");
            Volatile.Write(ref repaint, subscription);
            changed = latest is not null || Ended.IsCompleted;
        }
        if (changed) subscription.Request();
        return subscription;
    }

    private sealed class Repaint(WatchFrames owner, Action<Action> post, Action invalidate) : IDisposable
    {
        private int pending;

        internal void Request()
        {
            if (Interlocked.Exchange(ref pending, 1) != 0) return;
            try { post(Dispatch); }
            catch (InvalidOperationException) { Volatile.Write(ref pending, 0); } // UI oqimi yopilmoqda.
        }

        private void Dispatch()
        {
            Volatile.Write(ref pending, 0);
            if (Volatile.Read(ref owner.repaint) == this) invalidate();
        }

        public void Dispose() => Interlocked.CompareExchange(ref owner.repaint, null, this);
    }

    private void CheckSilence()
    {
        lock (gate)
        {
            if (Ended.IsCompleted) return;
            var remaining = SilenceLimit - clock.GetElapsedTime(receivedAt);
            if (remaining > TimeSpan.Zero)
            {
                watchdog.Change(remaining, Timeout.InfiniteTimeSpan);
                return;
            }
            EndLocked($"{(int)SilenceLimit.TotalSeconds} soniya davomida kadr kelmadi.");
        }
        Volatile.Read(ref repaint)?.Request();
    }

    internal void Stop(string reason)
    {
        lock (gate)
        {
            if (Ended.IsCompleted) return;
            EndLocked(reason);
        }
        Volatile.Read(ref repaint)?.Request();
    }

    private void EndLocked(string reason)
    {
        latest = null;
        watchdog.Dispose();
        cancellation = lifetime.CancelAsync();
        ended.SetResult(reason);
    }

    public async ValueTask DisposeAsync()
    {
        Stop("Namoyish yopildi.");
        try { await cancellation.ConfigureAwait(false); }
        finally { lifetime.Dispose(); }
    }
}
