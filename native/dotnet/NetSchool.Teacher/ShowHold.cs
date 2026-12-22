using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.ExceptionServices;
using NetSchool.Client;

namespace NetSchool.Teacher;

// Tasdiqlangan ulashishni ushlab turadi (paneldagi `holdShow` tartibi): hub ijarasini yangilaydi, media butunlay uzilsa hubdan
// yangi ko'rsatuv so'rab qayta nashr qiladi. Tanlangan manba va rozilik bu yerda o'zgarmaydi. WPF'siz: SessionCheck tekshiradi.
internal static class ShowHold
{
    internal static readonly TimeSpan RenewEvery = TimeSpan.FromSeconds(8);
    internal static readonly TimeSpan RetryAfter = TimeSpan.FromSeconds(5);
    // Media server shuncha urinishda qaytmasa taslim bo'linadi: o'quvchida "ulanmoqda" oynasi cheksiz chiqib turmaydi.
    internal const int MaxAttempts = 30;

    // `publish`: media jarayonini shu ruxsat bilan yurgizadi; nashr ishlay boshlagach berilgan amalni chaqiradi; uzilsa tugaydi,
    // token bekor qilinsa to'xtaydi. `close` istisno bermaydi.
    internal static async Task RunAsync(Func<CancellationToken, Task<TeacherShow>> start, Func<TeacherShow, Action, CancellationToken, Task> publish,
        Func<Guid, CancellationToken, Task> renew, Func<Guid, Task> close, Func<TimeSpan, CancellationToken, Task> delay, CancellationToken token)
    {
        var show = await start(token).ConfigureAwait(false);
        try
        {
            var aired = false;
            var attempts = 0;
            while (true)
            {
                var lost = await AirAsync(show.ShowId, media => publish(show, () => aired = true, media), renew, () => attempts = 0, delay, token)
                    .ConfigureAwait(false);
                // Birinchi nashr ochilmagan: qayta urinilmaydi, o'qituvchi xatoni darhol ko'radi.
                if (!aired) ExceptionDispatchInfo.Throw(lost);
                while (true)
                {
                    if (++attempts > MaxAttempts) ExceptionDispatchInfo.Throw(lost);
                    await delay(RetryAfter, token).ConfigureAwait(false);
                    try
                    {
                        // Avval joriy ko'rsatuv so'raladi: hub uni yopgan yoki boshqasiga almashtirgan bo'lsa (4xx) qayta ochilmaydi.
                        await renew(show.ShowId, token).ConfigureAwait(false);
                        // Bekor qilinmaydi: hubda ochilgan ko'rsatuvning id si olinib, pastda yopilsin (HttpClient muddati chegaralaydi).
                        show = await start(CancellationToken.None).ConfigureAwait(false);
                        token.ThrowIfCancellationRequested();
                        break;
                    }
                    catch (Exception e) when (!token.IsCancellationRequested && Transient(e)) { }
                }
            }
        }
        finally { await close(show.ShowId).ConfigureAwait(false); }
    }

    // Bitta nashr. Qaytgani uzilish sababi; hub yangilashni rad etsa (4xx) yoki token bekor qilinsa istisno.
    private static async Task<Exception> AirAsync(Guid showId, Func<CancellationToken, Task> publish, Func<Guid, CancellationToken, Task> renew,
        Action renewed, Func<TimeSpan, CancellationToken, Task> delay, CancellationToken token)
    {
        using var media = CancellationTokenSource.CreateLinkedTokenSource(token);
        var running = publish(media.Token);
        try
        {
            while (true)
            {
                var tick = delay(RenewEvery, media.Token);
                if (await Task.WhenAny(running, tick).ConfigureAwait(false) == running) break;
                await tick.ConfigureAwait(false);
                try
                {
                    await renew(showId, token).ConfigureAwait(false);
                    renewed();
                }
                // Hub ijarasi 30 s: keyingi yangilashda qayta urinamiz; muddati o'tgan bo'lsa hub 409 beradi.
                catch (Exception e) when (!token.IsCancellationRequested && Transient(e)) { }
            }
        }
        finally
        {
            media.Cancel();
            await running.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
        token.ThrowIfCancellationRequested();
        return running.Exception?.InnerException ?? new IOException("Namoyish media jarayoni bilan aloqani yo‘qotdi.");
    }

    // Tarmoq uzildi yoki hub vaqtincha javob bermayapti (rad javobi emas).
    private static bool Transient(Exception e) => e is OperationCanceledException or
        HttpRequestException { StatusCode: null or >= HttpStatusCode.InternalServerError or HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests };
}
