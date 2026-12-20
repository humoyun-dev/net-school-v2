using NetSchool.Teacher;

internal static class BroadcastChecks
{
    public static async Task RunAsync()
    {
        await StopDuringStartAsync();
        await StopWhileSharingAsync();
        await DeliveryFailureAsync();
        await DeniedBeforeStartAsync();
        Console.WriteLine("Ulashish tasdig‘i, kech kelgan boshlash javobi va uzatish xatosi tekshirildi.");
    }

    private static async Task StopDuringStartAsync()
    {
        using var lease = new CancellationTokenSource();
        var run = new BroadcastRun<Child>(lease.Token);
        var started = new TaskCompletionSource<Child>(TaskCreationOptions.RunContinuationsAsynchronously);
        var child = new Child();
        bool onAir = false;
        Exception? failure = null;
        var work = run.RunAsync(() => Task.CompletedTask, token =>
        {
            if (token != lease.Token) throw new Exception("Uzatishga darsning bekor qilish signali kerak.");
            return started.Task;
        }, c => c.End.Task, () => onAir = true, ex => failure = ex);
        lease.Cancel();
        await run.StopAsync();
        started.SetResult(child);
        await child.Closing.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (onAir || run.Sender != null || work.IsCompleted || failure != null)
            throw new Exception("Kech kelgan uzatish ishlatilmasdan yopilishi kerak.");
        child.Closed.SetResult();
        await work.WaitAsync(TimeSpan.FromSeconds(2));
        if (child.CloseCount != 1) throw new Exception("Uzatish bir marta yopilishi kerak.");
    }

    private static async Task StopWhileSharingAsync()
    {
        using var lease = new CancellationTokenSource();
        var run = new BroadcastRun<Child>(lease.Token);
        var child = new Child();
        Exception? failure = null;
        Task closing = Task.CompletedTask;
        var work = run.RunAsync(() => Task.CompletedTask, _ => Task.FromResult(child),
            c => c.End.Task, () =>
            {
                if (run.Sender != child) throw new Exception("Sinov uzatishi ochilmadi.");
                lease.Cancel();
                closing = run.StopAsync();
            }, ex => failure = ex);
        if (!child.Closing.Task.IsCompleted || run.Sender != null || work.IsCompleted)
            throw new Exception("Stop kadr yo‘lini darhol yopib, jarayon tugashini kutishi kerak.");
        child.Closed.SetResult();
        await Task.WhenAll(work, closing).WaitAsync(TimeSpan.FromSeconds(2));
        if (failure != null || child.CloseCount != 1) throw new Exception("Faol uzatish toza yopilmadi.");
    }

    private static async Task DeliveryFailureAsync()
    {
        using var lease = new CancellationTokenSource();
        var run = new BroadcastRun<Child>(lease.Token);
        var child = new Child();
        var verified = Signal();
        var onAir = Signal();
        var reported = new TaskCompletionSource<Exception>(TaskCreationOptions.RunContinuationsAsynchronously);
        int checks = 0;
        var work = run.RunAsync(() => ++checks == 1 ? Task.CompletedTask : verified.Task,
            _ => Task.FromResult(child), c => c.End.Task, () => onAir.TrySetResult(), ex => reported.TrySetResult(ex));
        if (checks != 2 || run.Sender != null || onAir.Task.IsCompleted)
            throw new Exception("Qayta tekshiruvsiz kadr yuborildi.");
        verified.SetResult();
        await onAir.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (run.Sender != child) throw new Exception("Tasdiqlangan uzatish kadrni olishi kerak.");
        var error = new IOException("Sinov: media uzildi.");
        child.End.SetException(error);
        if (run.Sender != null || await reported.Task.WaitAsync(TimeSpan.FromSeconds(2)) != error)
            throw new Exception("Uzatish xatosi darhol ko‘rinishi kerak.");
        await child.Closing.Task.WaitAsync(TimeSpan.FromSeconds(2));
        if (work.IsCompleted) throw new Exception("Ulanish yopilishi kutilmadi.");
        child.Closed.SetResult();
        await work.WaitAsync(TimeSpan.FromSeconds(2));
        await run.StopAsync();
        if (child.CloseCount != 1) throw new Exception("Takroriy to‘xtatishda seans ikkinchi marta yopildi.");
    }

    private static async Task DeniedBeforeStartAsync()
    {
        using var lease = new CancellationTokenSource();
        var run = new BroadcastRun<Child>(lease.Token);
        var denied = new UnauthorizedAccessException();
        bool started = false;
        Exception? reported = null;
        await run.RunAsync(() => Task.FromException(denied), _ =>
        {
            started = true;
            return Task.FromResult(new Child());
        }, c => c.End.Task, () => throw new Exception("Ruxsatsiz uzatish."), ex => reported = ex);
        if (started || run.Sender != null || reported != denied)
            throw new Exception("Ruxsat rad etilganda media ishga tushmasligi kerak.");
    }

    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed class Child : IAsyncDisposable
    {
        public TaskCompletionSource End { get; } = Signal();
        public TaskCompletionSource Closing { get; } = Signal();
        public TaskCompletionSource Closed { get; } = Signal();
        public int CloseCount { get; private set; }

        public ValueTask DisposeAsync()
        {
            CloseCount++;
            Closing.TrySetResult();
            End.TrySetResult();
            return new(Closed.Task);
        }
    }
}
