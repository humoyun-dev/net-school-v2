using System.Net;
using System.Text;
using System.Text.Json;
using NetSchool.Client;
using NetSchool.Teacher;

internal static class BroadcastChecks
{
    public static async Task RunAsync()
    {
        await StopDuringStartAsync();
        await StopWhileSharingAsync();
        await DeliveryFailureAsync();
        await DeniedBeforeStartAsync();
        await EncoderStatusAsync(initialHardware: false, stopBeforeRefresh: false);
        await EncoderStatusAsync(initialHardware: true, stopBeforeRefresh: false);
        await EncoderStatusAsync(initialHardware: true, stopBeforeRefresh: true);
        await ClockSkewAsync();
        Console.WriteLine("Ulashish tasdig‘i, kech kelgan boshlash javobi va uzatish xatosi tekshirildi.");
        Console.WriteLine("Faol enkoder, dasturiy rejimga o‘tish va Stop dan keyingi kechikkan xabarnoma tekshirildi.");
    }

    // O‘qituvchi kompyuterining soati hubdan 5 soniya va 5 daqiqa orqada: Media.exe hubning 600 soniyalik tokenini qabul qilishi kerak.
    // Qoida Go tomonidagi bilan bir xil (`hello.valid`, sinovi `TestClockSkew`): hozir = mahalliy vaqt + clockOffsetMs.
    private static async Task ClockSkewAsync()
    {
        foreach (var behind in new[] { 5_000L, 300_000L })
        {
            var fake = new SkewedHub(behind);
            using var http = new HttpClient(fake) { BaseAddress = new Uri("https://hub.test") };
            var grant = await new ClassroomClient(http).StartTeacherShowAsync(Guid.NewGuid());
            using var hello = JsonDocument.Parse(BroadcastProfile.Choices[0].PublishHello(http.BaseAddress!, grant));
            var offset = hello.RootElement.TryGetProperty("clockOffsetMs", out var value) ? value.GetInt64() : 0;
            var now = (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + offset) / 1000;
            long nbf = fake.Minted, exp = fake.Minted + 600;
            if (nbf > now || exp <= now || exp > now + 600 || offset > behind + 1_000)
                throw new Exception($"Soati {behind / 1000} s orqada qolgan kompyuterda nashr tokeni rad etiladi (clockOffsetMs={offset}).");
        }
        Console.WriteLine("Soati orqada qolgan o‘qituvchi kompyuterida Media.exe ga hub vaqti farqi berilishi tekshirildi.");
    }

    // Hub soati kompyuternikidan oldinda; `Date` haqiqiy HTTP dagidek soniyagacha kesilgan.
    private sealed class SkewedHub(long aheadMs) : HttpMessageHandler
    {
        public long Minted { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Minted = DateTimeOffset.UtcNow.AddMilliseconds(aheadMs).ToUnixTimeSeconds();
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(
                $$"""{"showId":"{{Guid.NewGuid()}}","url":"wss://hub.test/","token":"fixture","role":"publish"}""",
                Encoding.UTF8, "application/json") };
            response.Headers.Date = DateTimeOffset.FromUnixTimeSeconds(Minted);
            return Task.FromResult(response);
        }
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

    private static async Task EncoderStatusAsync(bool initialHardware, bool stopBeforeRefresh)
    {
        using var lease = new CancellationTokenSource();
        var run = new BroadcastRun<Child>(lease.Token);
        var child = new Child();
        var verified = Signal();
        var onAir = Signal();
        var displayed = new List<string>();
        var posted = new Queue<Action>();
        EncoderBackendStatus? backend = null;
        void Refresh()
        {
            if (run.Sender == child && backend?.Label is { } label) displayed.Add(label);
        }
        int checks = 0;
        var sharing = run.RunAsync(() => ++checks == 1 ? Task.CompletedTask : verified.Task, token =>
        {
            backend = new EncoderBackendStatus(token, () => posted.Enqueue(Refresh));
            backend.Observe(initialHardware);
            return Task.FromResult(child);
        }, c => c.End.Task, () => { Refresh(); onAir.SetResult(); }, ex => throw new InvalidOperationException("Sinov namoyishi uzildi.", ex));
        if (backend == null || displayed.Count != 0 || posted.Count != 0 || run.Sender != null)
            throw new Exception("Qayta tasdiqdan oldin enkoder ko‘rsatildi.");
        verified.SetResult();
        await onAir.Task.WaitAsync(TimeSpan.FromSeconds(2));
        var initial = initialHardware ? "H.264 apparat enkoderi" : "H.264 dasturiy enkoderi";
        if (!displayed.SequenceEqual([initial])) throw new Exception("Boshlang‘ich enkoder noto‘g‘ri ko‘rsatildi.");
        await Task.Run(() => { backend.Observe(false); backend.Observe(false); });
        if (posted.Count != (initialHardware ? 1 : 0)) throw new Exception("Enkoder o‘zgarishi takrorlandi yoki yo‘qoldi.");
        if (stopBeforeRefresh) lease.Cancel();
        while (posted.TryDequeue(out var update)) update();
        if (initialHardware && !stopBeforeRefresh)
        {
            if (!displayed.SequenceEqual([initial, "H.264 dasturiy enkoderi"]))
                throw new Exception("Faol namoyishda dasturiy enkoder ko‘rsatilmadi.");
        }
        else if (!displayed.SequenceEqual([initial])) throw new Exception("Ortiqcha xabarnoma ko‘rsatildi.");
        lease.Cancel();
        child.Closed.TrySetResult();
        await sharing.WaitAsync(TimeSpan.FromSeconds(2));
        backend.Observe(true);
        if (backend.Label != null || posted.Count != 0 || run.Sender != null)
            throw new Exception("Bekor qilingan namoyish enkoder holatini yangiladi.");
    }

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
