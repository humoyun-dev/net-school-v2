using System.Collections.Concurrent;
using NetSchool.Student.Windows;

static void Check(bool ok, string reason)
{
    if (!ok) throw new InvalidOperationException(reason);
}

var clock = new ManualClock();
await using (var empty = new WatchFrames(clock))
{
    var queue = new Queue<Action>();
    int clears = 0;
    using var surface = empty.SubscribeRepaint(queue.Enqueue, () => clears++);
    clock.Advance(19);
    Check(!empty.Token.IsCancellationRequested && queue.Count == 0, "Dastlabki kadr uchun muddat erta tugadi.");
    clock.Advance(1);
    Check(empty.Token.IsCancellationRequested && empty.Ended.IsCompleted, "Birinchi kadr yo‘q, oyna ochiq qoldi.");
    Check(queue.Count == 1 && clears == 0, "Jimlik muddati tugaganda UI ga bitta chaqiruv yuborilmadi.");
    queue.Dequeue().Invoke();
    Check(clears == 1 && empty.Latest == null, "Jimlikdan keyin sirt tozalanmadi.");
}

await using var first = new WatchFrames(clock);
clock.Advance(19);
byte[] newest = [10, 20, 30, 0];
first.Present(1, 1, newest);
Check(first.Latest?.Pixels == newest, "Qabul qilingan kadr saqlanmadi.");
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
await CheckRepaintAsync();
Console.WriteLine("Kadr chegarasi, qayta chizish navbati, oxirgi kadr, jimlik va kechikkan callback tekshirildi.");

static async Task CheckRepaintAsync()
{
    var clock = new ManualClock();
    await using var frames = new WatchFrames(clock);
    var queue = new ConcurrentQueue<Action>();
    int invalidations = 0;
    WatchFrame? observed = null;
    Action? duringInvalidation = null;
    void Invalidate()
    {
        observed = frames.Latest;
        Interlocked.Increment(ref invalidations);
        duringInvalidation?.Invoke();
    }
    Action TakeOnly()
    {
        if (!queue.TryDequeue(out var callback) || !queue.IsEmpty)
            throw new InvalidOperationException("UI navbatida aynan bitta qayta chizish chaqiruvi kutilgan.");
        return callback;
    }

    using var surface = frames.SubscribeRepaint(queue.Enqueue, Invalidate);
    clock.Advance(5);
    Check(queue.IsEmpty && invalidations == 0, "Kadr kelmaganida UI uyg‘ondi.");

    Parallel.For(0, 1000, _ => frames.Present(1, 1, new byte[4]));
    var pending = TakeOnly();
    // UI chaqiruvni navbatdan oldi, lekin hali ishlatmadi. Shu orada oxirgi kadr almashsin.
    byte[] newest = [1, 2, 3, 0, 4, 5, 6, 0];
    frames.Present(2, 1, newest);
    Check(queue.IsEmpty && invalidations == 0, "Navbatdagi chaqiruvdan oldin ortiqcha qayta chizish boshlandi.");
    byte[] next = [7, 8, 9, 0];
    // UI oxirgi kadrni olganidan keyin, shu chaqiruv tugashidan oldin yana kadr keladi.
    duringInvalidation = () => frames.Present(1, 1, next);
    pending();
    duringInvalidation = null;
    Check(invalidations == 1 && observed is { Width: 2, Height: 1 } && observed.Pixels.AsSpan().SequenceEqual(newest),
        "UI kadrlar oqimining oxirgi BGRA tasvirini olmadi.");

    TakeOnly().Invoke();
    clock.Advance(1);
    Check(invalidations == 2 && observed is { Width: 1, Height: 1 } && observed.Pixels.AsSpan().SequenceEqual(next) && queue.IsEmpty,
        "Keyingi kadr UI ga yetib bormadi yoki bekor turishda yangi chaqiruv paydo bo‘ldi.");

    frames.Present(2, 1, newest);
    var oldCallback = TakeOnly();
    surface.Dispose();
    using var replacement = frames.SubscribeRepaint(queue.Enqueue, Invalidate);
    var catchUp = TakeOnly();
    oldCallback();
    Check(invalidations == 2 && queue.IsEmpty, "Yopilgan sirtga tegishli chaqiruv yana ishladi.");
    catchUp();
    Check(invalidations == 3 && observed?.Pixels == newest, "Yangi sirt saqlangan kadrni olmadi.");

    frames.Present(1, 1, next);
    var lastCallback = TakeOnly();
    frames.Stop("Namoyish tugadi.");
    frames.Present(2, 1, newest);
    Check(frames.Latest == null && queue.IsEmpty, "To‘xtash yoki kechikkan kadr ortiqcha chaqiruv qo‘shdi.");
    lastCallback();
    Check(invalidations == 4 && observed == null, "To‘xtashdan oldin navbatga qo‘yilgan chaqiruv eski tasvirni tikladi.");
    replacement.Dispose();
    using var terminal = frames.SubscribeRepaint(queue.Enqueue, Invalidate);
    TakeOnly().Invoke();
    frames.Present(1, 1, next);
    Check(invalidations == 5 && observed == null && queue.IsEmpty, "Sessiya tugagach ulangan sirtga kechikkan kadr qaytdi.");
}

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
