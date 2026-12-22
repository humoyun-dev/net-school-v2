using System.IO.Pipes;
using System.Security.Cryptography;
using System.Threading.Channels;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// Umumiy sinov jihozlari: haqiqiy xizmat o'rniga quvur serveri (xizmatning `PipeStudentUi` bilan bir xil kadr formati) va UI oqimida
// ishlaydigan stsenariy yurituvchisi.
internal static class CheckKit
{
    internal static void Ok(string name) => Console.WriteLine($"OK {name}");

    internal static void Require(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException($"YIQILDI: {name}");
        Ok(name);
    }

    internal static void Equal<T>(T actual, T expected, string name) =>
        Require(EqualityComparer<T>.Default.Equals(actual, expected), $"{name} (kutilgan {expected}, olingan {actual})");

    internal static async Task Until(Func<bool> condition, string what, int seconds = 5)
    {
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        while (!condition())
        {
            if (elapsed.Elapsed > TimeSpan.FromSeconds(seconds)) throw new TimeoutException($"YIQILDI: {what} (kutish muddati tugadi)");
            await Task.Delay(10);
        }
        Ok(what);
    }

    // Stsenariy UI oqimida (Application.Run ichida) yuradi. Istisno yoki muddat tugasa kod 1.
    internal static int Run(StudentApp app, Func<Task> scenario)
    {
        var result = 1;
        SynchronizationContext.Current!.Post(async _ =>
        {
            try
            {
                await scenario().WaitAsync(TimeSpan.FromSeconds(500));
                result = 0;
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); }
            finally { app.ExitThread(); }
        }, null);
        Application.Run(app);
        app.Dispose();
        return result;
    }

    internal static (double P50, double P95) Percentiles(double[] samples)
    {
        var sorted = samples.OrderBy(x => x).ToArray();
        return (sorted[(sorted.Length - 1) / 2], sorted[(int)Math.Ceiling(sorted.Length * .95) - 1]);
    }
}

// Xizmat o'rnida: nomli quvurda bitta ulanishni qabul qiladi, UI dan kelgan kadrlarni navbatga qo'yadi. `Drop` ulanishni
// uzadi (UI qayta ulanadi), `Connections` qabul qilingan ulanishlar soni.
internal sealed class FakeService : IAsyncDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly Channel<(PipeMessage Message, byte[] Bytes)> fromUi = Channel.CreateUnbounded<(PipeMessage, byte[])>();
    private readonly Task accept;
    private volatile NamedPipeServerStream? current;
    private int connections;
    private readonly List<long> accepts = [];
    private int flap;

    internal FakeService()
    {
        Name = $"netschool-student-1-{Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant()}";
        accept = Task.Run(AcceptAsync);
    }

    internal string Name { get; }

    internal int Connections => Volatile.Read(ref connections);

    // Keyingi `n` ulanish hello dan keyin darhol uziladi (xizmat yiqilib turgan holat).
    internal int Flap { set => Volatile.Write(ref flap, value); }

    internal long[] AcceptTimes { get { lock (accepts) return [.. accepts]; } }

    internal ServiceLink.Connector Connector => ConnectorFor(Name);

    internal static ServiceLink.Connector ConnectorFor(string name) => ct => Task.Run<Stream>(async () =>
    {
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        try
        {
            await client.ConnectAsync(2000, ct);
            return client;
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }, ct);

    private async Task AcceptAsync()
    {
        while (!stop.IsCancellationRequested)
        {
            var pipe = new NamedPipeServerStream(Name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
            try
            {
                await pipe.WaitForConnectionAsync(stop.Token);
                current = pipe;
                lock (accepts) accepts.Add(Environment.TickCount64);
                Interlocked.Increment(ref connections);
                while (true)
                {
                    var (message, bytes) = await PipeFrame.ReadAsync(pipe, stop.Token);
                    fromUi.Writer.TryWrite((message, bytes));
                    if (message is HelloMessage && Interlocked.Decrement(ref flap) >= 0) break;
                    Interlocked.CompareExchange(ref flap, 0, -1);
                }
            }
            catch (Exception) when (!stop.IsCancellationRequested) { }
            catch (Exception) { return; }
            finally
            {
                current = null;
                await pipe.DisposeAsync();
            }
        }
    }

    internal async Task SendAsync(PipeMessage message, byte[]? bytes = null)
    {
        var pipe = current ?? throw new InvalidOperationException("UI ulanmagan");
        await PipeFrame.WriteAsync(pipe, message, bytes ?? ReadOnlyMemory<byte>.Empty, stop.Token);
    }

    // UI dan kelgan keyingi `T` turidagi kadr (boshqa turlar tashlanadi).
    internal async Task<T> NextAsync<T>(string what, int seconds = 10) where T : PipeMessage => (await NextFrameAsync<T>(what, seconds)).Message;

    // Xuddi shu, lekin sarlavhadan keyingi baytlar bilan (miniatura kadri).
    internal async Task<(T Message, byte[] Bytes)> NextFrameAsync<T>(string what, int seconds = 10) where T : PipeMessage
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(seconds));
        try
        {
            while (true)
            {
                var frame = await fromUi.Reader.ReadAsync(timeout.Token);
                if (frame.Message is T typed) return (typed, frame.Bytes);
            }
        }
        catch (OperationCanceledException) { throw new TimeoutException($"YIQILDI: {what} (UI {typeof(T).Name} yubormadi)"); }
    }

    // Navbatda kutayotgan kadrlarni tashlaydi (`NextAsync` kutilganini topishi uchun eskilari tozalanadi).
    internal void Drain()
    {
        while (fromUi.Reader.TryRead(out _)) { }
    }

    internal bool HasQueued => fromUi.Reader.TryPeek(out _);

    internal void Drop() => current?.Dispose();

    public async ValueTask DisposeAsync()
    {
        await stop.CancelAsync();
        current?.Dispose();
        try { await accept.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (Exception) { }
        stop.Dispose();
    }
}
