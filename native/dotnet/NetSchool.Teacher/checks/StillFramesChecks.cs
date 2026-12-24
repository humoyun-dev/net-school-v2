using System.Diagnostics;
using System.Threading.Channels;
using NetSchool.Teacher;

// Ulashilayotgan tasvir o‘zgarmasa ham media jarayoni va o‘quvchi 20 s jimlikka yetmasligi, harakatli tasvirda esa ortiqcha kodlash
// bo‘lmasligi (`StillFrames`).
internal static class StillFramesChecks
{
    public static async Task RunAsync()
    {
        await StillAsync();
        await MovingAsync();
        Console.WriteLine("O‘zgarmagan tasvirning takrorlanishi, tayanch kadr so‘rovi va harakatli tasvir tekshirildi.");
    }

    private static void Require(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
    }

    // `delay` ta kadrni ushlab turadigan kodek o‘rnida: nechta kirdi va nechta chiqdi.
    private sealed class Rig : IDisposable
    {
        private readonly Channel<byte[]> channel;
        private readonly StillFrames still;
        private CancellationTokenSource stop = new();
        private Task run = Task.CompletedTask;
        private int request;
        public readonly List<byte[]> Encoded = [], Released = [];

        public Rig()
        {
            channel = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropOldest }, Release);
            still = new StillFrames(channel.Reader, Release);
        }

        private void Release(byte[] frame) { lock (Released) Released.Add(frame); }
        public int Count { get { lock (Encoded) return Encoded.Count; } }
        public void Request() => Volatile.Write(ref request, 1);
        public void Submit(byte[] frame) => channel.Writer.TryWrite(frame);

        public void Publish(int delay)
        {
            lock (Encoded) Encoded.Clear();
            stop = new CancellationTokenSource();
            run = Task.Run(() => still.Run(() => Interlocked.Exchange(ref request, 0) == 1, frame =>
            {
                lock (Released) Require(!Released.Contains(frame), "Bo‘shatilgan kadr kodlandi.");
                lock (Encoded) Encoded.Add(frame);
            }, () => Math.Max(0, Count - delay), stop.Token));
        }

        public async Task StopAsync()
        {
            stop.Cancel();
            try { await run.WaitAsync(TimeSpan.FromSeconds(2)); }
            catch (OperationCanceledException) { }
            stop.Dispose();
        }

        public async Task UntilAsync(int count, int withinMs, string message)
        {
            var started = Stopwatch.GetTimestamp();
            while (Count < count)
            {
                Require(!run.IsCompleted && Stopwatch.GetElapsedTime(started).TotalMilliseconds < withinMs, message);
                await Task.Delay(10);
            }
        }

        public void Dispose() => still.Dispose();
    }

    private static async Task StillAsync()
    {
        var rig = new Rig();
        rig.Publish(delay: 0);
        await Task.Delay(300);
        Require(rig.Count == 0, "Kadr kelmasdan hech narsa kodlanmasligi kerak.");
        byte[] picture = [1];
        rig.Submit(picture);
        await rig.UntilAsync(1, 500, "Birinchi kadr kechikdi.");
        await rig.UntilAsync(3, 4_000, "O‘zgarmagan tasvir takrorlanmadi: o‘quvchi 20 s dan keyin uziladi.");
        Require(rig.Count <= 4 && rig.Encoded.All(f => f == picture), "O‘zgarmagan tasvir soniyada bir martadan ko‘p kodlanmasligi kerak.");
        var before = rig.Count;
        rig.Request();
        await rig.UntilAsync(before + 1, 500, "Tayanch kadr so‘roviga o‘zgarmagan tasvirdan javob berilmadi.");

        // Media jarayoni qayta ochildi: yangi nashr oxirgi kadrdan darhol boshlanadi. Kodek 3 ta kadrni ushlaydi: kadr baribir chiqadi.
        await rig.StopAsync();
        rig.Publish(delay: 3);
        await rig.UntilAsync(4, 1_500, "Yangi nashrda oxirgi kadr kodekda qolib ketdi.");
        await Task.Delay(300);
        Require(rig.Count <= 5 && rig.Released.Count == 0, "Kadr chiqqach takrorlash yana soniyada bir marta bo‘lishi kerak.");
        await rig.StopAsync();
        rig.Dispose();
        Require(rig.Released.SequenceEqual([picture]), "Oxirgi kadr bir marta bo‘shatilishi kerak.");
    }

    private static async Task MovingAsync()
    {
        var rig = new Rig();
        rig.Publish(delay: 2);
        var frames = Enumerable.Range(0, 40).Select(i => new byte[] { (byte)i }).ToArray();
        foreach (var frame in frames)
        {
            rig.Submit(frame);
            await Task.Delay(30);
        }
        // Sekin CI’da bitta-ikkita tanaffus 100 ms dan oshishi mumkin.
        Require(rig.Count <= frames.Length + 3, $"Harakatli tasvirda ortiqcha kodlash: {rig.Count} / {frames.Length}.");
        await rig.UntilAsync(1, 500, "Harakatli tasvir kodlanmadi.");
        await rig.StopAsync();
        rig.Dispose();
        while (rig.Released.Count < frames.Length) await Task.Delay(10);
        Require(rig.Released.Count == frames.Length && rig.Released.Distinct().Count() == frames.Length, "Har kadr aynan bir marta bo‘shatilishi kerak.");
    }
}
