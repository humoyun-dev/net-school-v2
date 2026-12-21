using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using NetSchool.Client;
using NetSchool.Device;

namespace NetSchool.Teacher;

// Xona hodisalarini long-poll bilan kuzatadi (GET /events?after=<seq>&wait=25). Uzilsa shu kursordan davom etadi.
internal static class LiveFollower
{
    private static readonly TimeSpan MinPoll = TimeSpan.FromMilliseconds(250);

    internal static Backoff NewBackoff() => new(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(30), Random.Shared);

    internal static async Task RunAsync(ClassroomClient hub, Guid roomId, RoomLiveState state, Action changed,
        Action sessionExpired, Backoff backoff, Func<TimeSpan, CancellationToken, Task> delay, CancellationToken token)
    {
        try
        {
            while (!token.IsCancellationRequested)
            {
                try
                {
                    if (state.MissingCommands.Count > 0)
                    {
                        var id = state.MissingCommands[0];
                        try
                        {
                            state.Apply(await hub.GetCommandAsync(id, token));
                            changed();
                        }
                        // Hub bu buyruqni bermaydi: u butun kuzatuvni to‘xtatib turmasin.
                        catch (HubRequestException ex) when ((int)ex.StatusCode! is >= 400 and < 500 &&
                            ex.StatusCode is not (HttpStatusCode.Unauthorized or HttpStatusCode.RequestTimeout or HttpStatusCode.TooManyRequests))
                        {
                            state.Forget(id);
                        }
                        backoff.Reset();
                        continue;
                    }

                    var before = state.Cursor;
                    var started = Stopwatch.GetTimestamp();
                    var page = await hub.GetRoomEventsAsync(roomId, before, before == null ? 0 : 25, token);
                    state.Apply(page);
                    backoff.Reset();
                    if (page.Resync || page.Events.Length > 0) changed();
                    // Hub ayni kursor bilan to‘liq holatni qaytaraversa, uni qattiq aylanishga aylantirmaymiz.
                    if (page.Resync && before == page.Cursor) await delay(TimeSpan.FromSeconds(1), token);
                    // Hub wait ni e’tiborsiz qoldirib bo‘sh javobni darhol qaytarsa, qattiq aylanish bo‘lmasin.
                    else if (!page.Resync && page.Events.Length == 0 && Stopwatch.GetElapsedTime(started) < MinPoll)
                        await delay(MinPoll, token);
                }
                catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
                {
                    sessionExpired();
                    return;
                }
                catch (Exception ex) when (!token.IsCancellationRequested)
                {
                    // Kutilmagan istisno (UI qayta chizish, noto‘g‘ri javob) kuzatuvni o‘ldirmasin. Sir yozilmaydi: faqat tur nomi.
                    Trace.TraceWarning($"LiveFollower: {ex.GetType().Name}");
                    await delay(backoff.Next(), token);
                }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }
}
