using System.Buffers.Binary;
using System.Text;
using NetSchool.Media.Windows;
using NetSchool.Teacher;

internal static class PublisherFeedbackChecks
{
    public static async Task RunAsync()
    {
        var ack = Block("published");
        var request = Block("keyframe");
        using (var startup = new FragmentedStream(ack))
            await PublisherFeedback.ReadPublishedAsync(startup, CancellationToken.None);
        for (int i = 0; i < ack.Length; i++)
        {
            using var cut = new FragmentedStream(ack[..i]);
            await RejectAsync<EndOfStreamException>(() => PublisherFeedback.ReadPublishedAsync(cut, CancellationToken.None));
        }
        foreach (var invalid in new[] { request, Block("Published"), new byte[] { 255, 255, 255, 255 } })
        {
            using var wrong = new FragmentedStream(invalid);
            await RejectAsync<InvalidDataException>(() => PublisherFeedback.ReadPublishedAsync(wrong, CancellationToken.None));
        }
        for (int i = 0; i < request.Length; i++)
            await RejectFeedbackAsync<EndOfStreamException>(request[..i]);
        await RejectFeedbackAsync<EndOfStreamException>(request);
        foreach (var invalid in new[] { ack, Block("Keyframe"), Block("keyframe\n"), new byte[4], new byte[] { 127, 255, 255, 255 } })
            await RejectFeedbackAsync<InvalidDataException>([.. request, .. invalid]);

        await CheckStopAndCoalescingAsync(request);
        await CheckStalledBlockAsync();
        Console.WriteLine("Media tasdig‘i, bo‘lingan bloklar, so‘rovlarni birlashtirish va bekor qilish tekshirildi.");
    }

    private static async Task RejectFeedbackAsync<T>(byte[] bytes) where T : Exception
    {
        using var stream = new FragmentedStream(bytes);
        var feedback = new PublisherFeedback();
        await RejectAsync<T>(() => feedback.ReadRequestsAsync(stream, stream.BreakPipe, CancellationToken.None));
        CheckClosed(feedback);
    }

    private static async Task CheckStopAndCoalescingAsync(byte[] request)
    {
        using var stop = new CancellationTokenSource();
        var feedback = new PublisherFeedback();
        if (feedback.TakeRequest(stop.Token)) throw new Exception("So‘rovsiz tayanch kadr belgilandi.");
        using var burst = new FragmentedStream(Enumerable.Range(0, 32).SelectMany(_ => request).ToArray(), pauseAtEnd: true);
        var reader = feedback.ReadRequestsAsync(burst, burst.BreakPipe, stop.Token);
        await burst.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (reader.IsCompleted || !feedback.TakeRequest(stop.Token) || feedback.TakeRequest(stop.Token))
            throw new Exception("Bir kadrgacha kelgan so‘rovlar bitta belgiga birlashmadi.");
        stop.Cancel();
        await RejectAsync<OperationCanceledException>(() => reader);
        if (burst.Breaks != 1) throw new Exception("Kutayotgan kanal bekor qilinganda yopilmadi.");
        CheckClosed(feedback);
    }

    private static async Task CheckStalledBlockAsync()
    {
        // Buyruqlar ixtiyoriy: bo‘sh kanal kutishda qoladi, boshlangan lekin tugamagan blok esa uziladi.
        using var stop = new CancellationTokenSource();
        using var idle = new FragmentedStream([], pauseAtEnd: true);
        using var partial = new FragmentedStream([0, 0], pauseAtEnd: true);
        var silent = new PublisherFeedback();
        var broken = new PublisherFeedback();
        var waiting = silent.ReadRequestsAsync(idle, idle.BreakPipe, stop.Token);
        var stalled = broken.ReadRequestsAsync(partial, partial.BreakPipe, stop.Token);
        try
        {
            await RejectAsync<OperationCanceledException>(() => stalled);
            if (partial.Breaks != 1 || waiting.IsCompleted || idle.Breaks != 0 || silent.TakeRequest(stop.Token))
                throw new Exception("Chala blok va jim kanal muddati ajratilmadi.");
            CheckClosed(broken);
        }
        finally { stop.Cancel(); }
        await RejectAsync<OperationCanceledException>(() => waiting);
        CheckClosed(silent);
    }

    private static void CheckClosed(PublisherFeedback feedback)
    {
        try { feedback.TakeRequest(CancellationToken.None); }
        catch (IOException) { return; }
        throw new Exception("Yopilgan kanal kadr yuborishga yo‘l qo‘ydi.");
    }

    private static async Task RejectAsync<T>(Func<Task> action) where T : Exception
    {
        try { await action().WaitAsync(TimeSpan.FromSeconds(9)); }
        catch (T) { return; }
        throw new Exception($"Kutilgan {typeof(T).Name} qaytmadi.");
    }

    private static byte[] Block(string value)
    {
        var data = Encoding.ASCII.GetBytes(value);
        var block = new byte[4 + data.Length];
        BinaryPrimitives.WriteInt32BigEndian(block, data.Length);
        data.CopyTo(block, 4);
        return block;
    }

    private sealed class FragmentedStream(byte[] bytes, bool pauseAtEnd = false) : MemoryStream(bytes)
    {
        internal readonly TaskCompletionSource Waiting = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource released = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal int Breaks;
        internal void BreakPipe() { Interlocked.Increment(ref Breaks); released.TrySetResult(); }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
        {
            if (pauseAtEnd && Position == Length)
            {
                Waiting.TrySetResult();
                // Windows pipe tokenni qabul qilmasa ham, yozuvchi chiqqanda o‘qish yakunlanadi.
                await released.Task.ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
            }
            return await base.ReadAsync(buffer[..Math.Min(buffer.Length, 1)], token).ConfigureAwait(false);
        }
    }
}
