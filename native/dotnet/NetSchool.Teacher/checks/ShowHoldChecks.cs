using System.Net;
using System.Net.Http;
using NetSchool.Client;
using NetSchool.Teacher;

// Panel `hold-show.ts` sinovlari bilan bir xil holatlar, soxta hub, media va soat bilan.
internal static class ShowHoldChecks
{
    private sealed class Rig
    {
        public readonly List<string> Calls = [];
        public readonly List<(TaskCompletionSource Run, Action OnAir)> Media = [];
        public readonly CancellationTokenSource Stop = new();
        private readonly List<Guid> shows = [];
        private (TimeSpan For, TaskCompletionSource Done) wait;
        public Func<int, Exception?> StartFails = _ => null;
        public Func<Exception?> RenewFails = () => null;
        public TaskCompletionSource? StartGate;
        public Task Run = Task.CompletedTask;

        public Rig Begin()
        {
            Run = ShowHold.RunAsync(StartAsync, (show, onAir, token) =>
            {
                var media = new TaskCompletionSource();
                token.Register(() => media.TrySetCanceled(token));
                Calls.Add($"publish{Number(show.ShowId)}");
                Media.Add((media, onAir));
                return media.Task;
            }, (id, _) =>
            {
                Calls.Add($"renew{Number(id)}");
                return RenewFails() is { } error ? Task.FromException(error) : Task.CompletedTask;
            }, id =>
            {
                Calls.Add($"close{Number(id)}");
                return Task.CompletedTask;
            }, (time, token) =>
            {
                var done = new TaskCompletionSource();
                token.Register(() => done.TrySetCanceled(token));
                wait = (time, done);
                return done.Task;
            }, Stop.Token);
            return this;
        }

        private int Number(Guid id) => shows.IndexOf(id) + 1;

        private async Task<TeacherShow> StartAsync(CancellationToken token)
        {
            var id = Guid.NewGuid();
            shows.Add(id);
            var number = shows.Count;
            Calls.Add($"start{number}");
            // Qayta ulanishdagi so'rov bekor qilinmaydi: aks holda hubda ochilgan ko'rsatuv yopilmay qolardi.
            if (number > 1 && token.CanBeCanceled) throw new Exception("Qayta ulanishdagi start bekor qilinmasin.");
            if (number > 1 && StartGate != null) await StartGate.Task;
            if (StartFails(number) is { } error) throw error;
            return new(id, new Uri("wss://hub.test/"), "token", "publish");
        }

        public void Tick(TimeSpan expected, string name)
        {
            if (wait.For != expected || !wait.Done.TrySetResult()) Fail($"{name}: {expected.TotalSeconds} s kutish yo‘q ({Log})");
        }

        public void OnAir() => Media[^1].OnAir();
        public void Lose() => Media[^1].Run.SetException(new IOException("uzildi"));
        public string Log => string.Join(' ', Calls);

        public void Expect(string calls, string name)
        {
            if (Log != calls) Fail($"{name}: kutilgan '{calls}', olingan '{Log}'");
        }

        public async Task<Exception> EndAsync(string name)
        {
            try { await Run.WaitAsync(TimeSpan.FromSeconds(2)); }
            catch (TimeoutException) { Fail($"{name}: tugamadi ({Log})"); }
            catch (Exception e) { return e; }
            throw new Exception($"{name}: xatosiz tugadi ({Log})");
        }

        public void Running(string name)
        {
            if (Run.IsCompleted) Fail($"{name}: ulashish tugab qoldi ({Log}) {Run.Exception?.InnerException?.Message}");
        }

        private static void Fail(string message) => throw new Exception(message);
    }

    private static HubRequestException Hub(HttpStatusCode status) => new(status, "sinov", "sinov", null, null);

    public static async Task RunAsync()
    {
        var renew = ShowHold.RenewEvery;
        var retry = ShowHold.RetryAfter;

        // Media butunlay uzildi, hub ko'rsatuvni hali biladi: yangi ko'rsatuv va qayta nashr.
        var rig = new Rig().Begin();
        rig.OnAir();
        rig.Lose();
        rig.Running("media uzildi");
        rig.Tick(retry, "media uzildi");
        rig.Expect("start1 publish1 renew1 start2 publish2", "media uzildi: yangi showId bilan qayta nashr");
        rig.Tick(renew, "yangi ko'rsatuv");
        rig.Stop.Cancel();
        if (await rig.EndAsync("to'xtatish") is not OperationCanceledException) throw new Exception("To'xtatish bekor qilish bo'lib tugamadi.");
        rig.Expect("start1 publish1 renew1 start2 publish2 renew2 close2", "to'xtatish joriy ko'rsatuvni yopadi");

        // Hub ko'rsatuvni yopgan yoki almashtirgan: qayta ochilmaydi (aks holda ikki sahifa bir-birinikini tortib oladi).
        rig = new Rig { RenewFails = () => Hub(HttpStatusCode.Conflict) }.Begin();
        rig.OnAir();
        rig.Lose();
        rig.Tick(retry, "yopilgan ko'rsatuv");
        if (await rig.EndAsync("yopilgan ko'rsatuv") is not HubRequestException { StatusCode: HttpStatusCode.Conflict }) throw new Exception("409 yetib kelmadi.");
        rig.Expect("start1 publish1 renew1 close1", "yopilgan ko'rsatuv qayta ochilmaydi");

        // Yangilash vaqtincha o'tmaydi (tarmoq, 5xx, 5 s muddat): media to'xtamaydi; hub rad etsa to'xtaydi.
        var errors = new Queue<Exception>([new HttpRequestException("tarmoq"), Hub(HttpStatusCode.BadGateway), new TaskCanceledException()]);
        rig = new Rig { RenewFails = () => errors.TryDequeue(out var e) ? e : null }.Begin();
        rig.OnAir();
        for (var i = 0; i < 4; i++)
        {
            rig.Tick(renew, "vaqtincha xato");
            rig.Running("vaqtincha xato");
        }
        rig.Expect("start1 publish1 renew1 renew1 renew1 renew1", "vaqtincha yangilash xatosi ulashishni uzmaydi");
        rig.RenewFails = () => Hub(HttpStatusCode.Conflict);
        rig.Tick(renew, "rad javobi");
        await rig.EndAsync("rad javobi");
        if (!rig.Media[0].Run.Task.IsCanceled || !rig.Log.EndsWith("renew1 close1", StringComparison.Ordinal)) throw new Exception("Rad javobida media to'xtab, ijara yopilishi kerak.");

        // Birinchi nashr ochilmadi: qayta urinilmaydi, o'qituvchi xatoni ko'radi.
        rig = new Rig().Begin();
        rig.Lose();
        if (await rig.EndAsync("birinchi nashr") is not IOException) throw new Exception("Birinchi nashr xatosi yetib kelmadi.");
        rig.Expect("start1 publish1 close1", "birinchi nashr qayta urinilmaydi");

        // Media server qaytmaydi: 30 urinishdan keyin taslim.
        rig = new Rig { StartFails = n => n > 1 ? Hub(HttpStatusCode.ServiceUnavailable) : null }.Begin();
        rig.OnAir();
        rig.Lose();
        for (var i = 0; i < ShowHold.MaxAttempts; i++)
        {
            rig.Running($"{i}-urinish");
            rig.Tick(retry, $"{i}-urinish");
        }
        if (await rig.EndAsync("taslim") is not IOException) throw new Exception("Taslim bo'lganda uzilish sababi qaytadi.");
        if (rig.Calls.Count(c => c.StartsWith("start", StringComparison.Ordinal)) != ShowHold.MaxAttempts + 1 || rig.Calls[^1] != "close1")
            throw new Exception($"Urinishlar chegarasi: {rig.Log}");

        // Muvaffaqiyatli yangilash hisobni nolga qaytaradi: uzilishlar yig'ilib ulashishni tugatmaydi.
        rig = new Rig().Begin();
        for (var i = 0; i < ShowHold.MaxAttempts + 5; i++)
        {
            rig.OnAir();
            rig.Tick(renew, "tirik nashr");
            rig.Lose();
            rig.Tick(retry, "keyingi uzilish");
            rig.Running("takroriy uzilish");
        }
        rig.Stop.Cancel();
        await rig.EndAsync("takroriy uzilish");

        // Dars tugagan: yangi ko'rsatuv so'rovi 4xx beradi.
        rig = new Rig { StartFails = n => n > 1 ? Hub(HttpStatusCode.Conflict) : null }.Begin();
        rig.OnAir();
        rig.Lose();
        rig.Tick(retry, "dars tugagan");
        if (await rig.EndAsync("dars tugagan") is not HubRequestException) throw new Exception("lesson_ended yetib kelmadi.");

        // Qayta ulanish paytida to'xtatildi: endigina ochilgan ko'rsatuv ham yopiladi va nashr qilinmaydi.
        rig = new Rig { StartGate = new TaskCompletionSource() }.Begin();
        rig.OnAir();
        rig.Lose();
        rig.Tick(retry, "ulanish paytida");
        rig.Stop.Cancel();
        rig.StartGate!.SetResult();
        await rig.EndAsync("ulanish paytida");
        rig.Expect("start1 publish1 renew1 start2 close2", "yangi ko'rsatuv ham yopiladi");

        Console.WriteLine("Ulashishni ushlab turish: qayta ulanish, rad javobi, yangilash xatolari va urinishlar chegarasi tekshirildi.");
    }
}
