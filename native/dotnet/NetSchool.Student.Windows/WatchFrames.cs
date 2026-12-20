namespace NetSchool.Student.Windows;

internal sealed record WatchFrame(int Width, int Height, byte[] Pixels);

// Har ochilgan oynaning o‘z kadri, taymeri va bekor qilish tokeni bor.
internal sealed class WatchFrames : IAsyncDisposable
{
    private static readonly TimeSpan MaxSilence = TimeSpan.FromSeconds(20);
    private readonly TimeProvider clock;
    private readonly object gate = new();
    private readonly CancellationTokenSource lifetime = new();
    private readonly TaskCompletionSource<string> ended = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly ITimer watchdog;
    private Task cancellation = Task.CompletedTask;
    private long receivedAt;
    private WatchFrame? latest;
    private bool dirty;

    internal WatchFrames(TimeProvider? clock = null)
    {
        this.clock = clock ?? TimeProvider.System;
        receivedAt = this.clock.GetTimestamp();
        watchdog = this.clock.CreateTimer(_ => CheckSilence(), null, MaxSilence, Timeout.InfiniteTimeSpan);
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
            if (clock.GetElapsedTime(receivedAt, now) >= MaxSilence)
                EndLocked("20 soniya davomida kadr kelmadi.");
            else if (width is <= 0 or > 8192 || height is <= 0 or > 8192 ||
                     (long)width * height > 4096L * 2160 || pixels.LongLength != (long)width * height * 4)
                EndLocked("Kadr o‘lchami yaroqsiz.");
            else
            {
                latest = new(width, height, pixels);
                receivedAt = now;
                dirty = true;
            }
        }
    }

    internal WatchFrame? Latest { get { lock (gate) return latest; } }

    internal bool TakeRepaint()
    {
        lock (gate)
        {
            bool changed = dirty;
            dirty = false;
            return changed;
        }
    }

    private void CheckSilence()
    {
        lock (gate)
        {
            if (Ended.IsCompleted) return;
            var remaining = MaxSilence - clock.GetElapsedTime(receivedAt);
            if (remaining <= TimeSpan.Zero) EndLocked("20 soniya davomida kadr kelmadi.");
            else watchdog.Change(remaining, Timeout.InfiniteTimeSpan);
        }
    }

    internal void Stop(string reason)
    {
        lock (gate) EndLocked(reason);
    }

    private void EndLocked(string reason)
    {
        if (Ended.IsCompleted) return;
        latest = null;
        dirty = true;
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
