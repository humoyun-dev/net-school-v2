using NetSchool.Student.Windows;

static void Check(bool ok, string reason)
{
    if (!ok) throw new InvalidOperationException(reason);
}

var clock = new ManualClock();
await using (var empty = new WatchFrames(clock))
{
    clock.Advance(19);
    Check(!empty.Token.IsCancellationRequested, "Dastlabki kadr uchun muddat erta tugadi.");
    clock.Advance(1);
    Check(empty.Token.IsCancellationRequested && empty.Ended.IsCompleted, "Birinchi kadr yo‘q, oyna ochiq qoldi.");
}

await using var first = new WatchFrames(clock);
clock.Advance(19);
for (int i = 0; i < 1000; i++) first.Present(1, 1, new byte[4]);
byte[] newest = [10, 20, 30, 0];
first.Present(1, 1, newest);
Check(first.Latest?.Pixels == newest && first.TakeRepaint() && !first.TakeRepaint(), "Kadr navbati yig‘ilib qoldi.");
clock.Advance(1);
clock.Advance(18);
Check(!first.Ended.IsCompleted, "Oxirgi kadrlardan oldin muddat tugadi.");
clock.Advance(1);
Check(first.Token.IsCancellationRequested && first.Latest == null, "Jimlikdan keyin tasvir saqlanib qoldi.");

await using var next = new WatchFrames(clock);
first.Present(1, 1, newest);
next.Present(1, 1, newest);
first.Stop("Eski sessiya tugadi.");
Check(!next.Ended.IsCompleted && next.Latest?.Pixels == newest && first.Latest == null, "Sessiyalar aralashdi.");
next.Stop("Qulf");
Parallel.For(0, 200, _ => next.Present(1, 1, new byte[4]));
Check(next.Latest == null && next.Token.IsCancellationRequested && await next.Ended == "Qulf",
    "Kechikkan callback to‘xtatilgan oynani tikladi.");

await using var late = new WatchFrames(clock);
clock.Advance(20, fire: false);
late.Present(1, 1, newest);
Check(late.Ended.IsCompleted && late.Latest == null, "Kechikkan taymerda muddati o‘tgan kadr qabul qilindi.");

foreach (var (width, height, length) in new[] { (0, 1, 0), (int.MaxValue, int.MaxValue, 4), (2, 2, 15), (1, 1, 5) })
{
    await using var invalid = new WatchFrames(clock);
    invalid.Present(width, height, new byte[length]);
    Check(invalid.Ended.IsCompleted && invalid.Latest == null, "Yaroqsiz BGRA kadr qabul qilindi.");
}
Console.WriteLine("Kadr chegarasi, oxirgi kadr, jimlik va kechikkan callback tekshirildi.");

internal sealed class ManualClock : TimeProvider
{
    private long ticks;
    private ManualTimer? timer;
    public override long TimestampFrequency => TimeSpan.TicksPerSecond;
    public override long GetTimestamp() => ticks;
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        timer = new ManualTimer(this, () => callback(state));
        timer.Change(dueTime, period);
        return timer;
    }

    internal void Advance(int seconds, bool fire = true)
    {
        ticks += TimeSpan.FromSeconds(seconds).Ticks;
        if (fire && timer != null && timer.Due <= ticks) timer.Fire();
    }

    private sealed class ManualTimer(ManualClock clock, Action callback) : ITimer
    {
        internal long Due { get; private set; }
        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            if (period != Timeout.InfiniteTimeSpan) throw new InvalidOperationException("Bir martalik taymer kutilgan.");
            Due = clock.ticks + dueTime.Ticks;
            return true;
        }
        internal void Fire() { Due = long.MaxValue; callback(); }
        public void Dispose() => Due = long.MaxValue;
        public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
    }
}
