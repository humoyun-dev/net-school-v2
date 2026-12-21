using NetSchool.Device;

internal static class BackoffChecks
{
    public static void Run()
    {
        var rng = new Random(20261221);
        var min = TimeSpan.FromSeconds(1);
        var max = TimeSpan.FromSeconds(30);
        var sum = 0.0;
        var inRange = true;
        for (var i = 0; i < 10_000; i++)
        {
            var first = new Backoff(min, max, rng).Next();
            inRange &= first >= TimeSpan.Zero && first < min;
            sum += first.TotalSeconds;
        }
        Check.True(inRange, "10 000 ta birinchi qiymat [0, 1 s) ichida");
        Check.True(Math.Abs(sum / 10_000 - 0.5) <= 0.025, $"birinchi qiymatlar o'rtachasi 0,5 s ±5% ({sum / 10_000:F4})");

        var backoff = new Backoff(min, max, rng);
        // Har bosqichda cap ikki baravar: qiymatlar cap'dan oshmaydi, va yetarli ko'p chaqiriqda cap'ga yaqinlashadi.
        var peaks = new List<double>();
        for (var step = 0; step < 8; step++)
        {
            var cap = Math.Min(Math.Pow(2, step), 30);
            var samples = Enumerable.Range(0, 400).Select(_ => new Backoff(min, max, rng)).Select(b =>
            {
                for (var i = 0; i < step; i++) b.Next();
                return b.Next().TotalSeconds;
            }).ToList();
            Check.True(samples.All(s => s >= 0 && s < cap), $"{step + 1}-chaqiriq [0, {cap} s) ichida");
            peaks.Add(samples.Max());
        }
        Check.True(peaks[3] < 8, "4-chaqiriq 8 s dan oshmaydi");
        Check.True(peaks[7] > 20, "cap 30 s ga yaqinlashadi (kamida 20 s qiymatlar uchraydi)");

        var capped = new Backoff(min, max, rng);
        var worst = 0.0;
        for (var i = 0; i < 1_000; i++) worst = Math.Max(worst, capped.Next().TotalSeconds);
        Check.True(worst < 30, $"cap 30 s dan oshmaydi ({worst:F2})");

        var reset = new Backoff(min, max, rng);
        var afterReset = Enumerable.Range(0, 2_000).Select(_ =>
        {
            for (var i = 0; i < 20; i++) reset.Next();
            reset.Reset();
            return reset.Next().TotalSeconds;
        }).ToList();
        Check.True(afterReset.All(s => s < 1) && afterReset.Average() is > 0.45 and < 0.55, "Reset dan keyin yana [0, 1 s)");

        // Heartbeat: 250 ms … 1,5 s.
        var heartbeat = new Backoff(TimeSpan.FromMilliseconds(250), TimeSpan.FromMilliseconds(1500), rng);
        var values = Enumerable.Range(0, 200).Select(_ => heartbeat.Next()).ToList();
        Check.True(values.All(v => v < TimeSpan.FromMilliseconds(1500)), "heartbeat backoff 1,5 s dan oshmaydi");
    }
}
