namespace NetSchool.Service;

internal sealed class IdleWorker(TaskCompletionSource? ready) : BackgroundService
{
    private readonly record struct Sample(long Sequence, long UptimeMs, long HeapBytes);

    private readonly Sample[] window = new Sample[4];
    private long count;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            window[count % window.Length] = new Sample(count + 1, Environment.TickCount64, GC.GetTotalMemory(false));
            count++;
            if (count == window.Length + 1) ready?.TrySetResult();
        }
    }

    // O'qish faqat ishchi to'xtaganidan keyin: halqa kamida bir marta eski namunani almashtirgan bo'lishi kerak.
    internal bool HasValidWindow()
    {
        if (count <= window.Length) return false;
        long previous = -1;
        for (long i = count - window.Length; i < count; i++)
        {
            var sample = window[i % window.Length];
            if (sample.Sequence != i + 1 || sample.UptimeMs <= previous || sample.HeapBytes <= 0) return false;
            previous = sample.UptimeMs;
        }
        return true;
    }
}
