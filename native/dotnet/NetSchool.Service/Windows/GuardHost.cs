using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.Principal;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

internal interface IKeyboardHook
{
    // O'rnatilgan bo'lsa yangisini qo'yib eskisini oladi (Windows jimgina olib tashlagan hook qaytadi). Yiqilsa istisno.
    void Install();
    void Uninstall();
}

// Guard jarayonining holat mashinasi (Go `guard.Guard`). Hook faqat `locked:true` paytida turadi va har heartbeat'da yangilanadi.
// Quvur uzilsa, xato xabar kelsa yoki 15 s jimlik bo'lsa hook olinadi: xizmat yo'q paytda o'quvchi bloklanib qolmaydi.
internal sealed class GuardClient(IKeyboardHook hook, IPeerIdentity peers, Func<CancellationToken, Task<PipeStream>> connect,
    TimeSpan? staleAfter = null, TimeSpan? retry = null)
{
    public async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await using var pipe = await connect(ct);
                // Soxta server (nomni egallagan boshqa jarayon) hook'ni boshqara olmaydi.
                if (GuardProtocol.Trusted(peers, pipe.SafePipeHandle)) await ServeAsync(pipe, ct);
            }
            catch (Exception) { }
            try { await Task.Delay(retry ?? GuardProtocol.RetryDelay, ct); }
            catch (OperationCanceledException) { }
        }
    }

    private async Task ServeAsync(PipeStream pipe, CancellationToken ct)
    {
        var installed = false;
        try
        {
            while (true)
            {
                using var quiet = CancellationTokenSource.CreateLinkedTokenSource(ct);
                quiet.CancelAfter(staleAfter ?? GuardProtocol.StaleAfter);
                var state = HelperComponent.Off;
                if (GuardProtocol.DecodeCommand(await GuardProtocol.ReadLineAsync(pipe, quiet.Token)))
                {
                    try
                    {
                        hook.Install();
                        (installed, state) = (true, HelperComponent.Active);
                    }
                    // Avvalgi hook (bo'lsa) turibdi: keyingi heartbeat qayta urinadi.
                    catch (Exception) { state = HelperComponent.Failed; }
                }
                else if (installed)
                {
                    hook.Uninstall();
                    installed = false;
                }
                await pipe.WriteAsync(GuardProtocol.Report(state), quiet.Token);
            }
        }
        finally
        {
            if (installed) hook.Uninstall();
        }
    }
}

// `NetSchool.Service.exe --guard`: xizmat SYSTEM tokeni bilan o'quvchi sessiyasida ochadi. Hook oqimi o'lsa nol bo'lmagan kod bilan
// chiqadi va supervisor qayta ochadi; aks holda xizmat jarayonni o'ldirguncha ishlaydi.
[SupportedOSPlatform("windows")]
internal static class GuardHost
{
    public static async Task<int> RunAsync()
    {
        using (var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query))
            if (identity.User?.IsWellKnown(WellKnownSidType.LocalSystemSid) != true)
            {
                Console.Error.WriteLine("Guard LocalSystem hisobini talab qiladi.");
                return 1;
            }
        using var hook = new KeyboardHook();
        using var stop = new CancellationTokenSource();
        var client = new GuardClient(hook, new ServerProcessPeer(), ct => GuardPipe.ConnectAsync(GuardProtocol.PipeName, ct));
        var run = client.RunAsync(stop.Token);
        await Task.WhenAny(run, hook.Done);
        await stop.CancelAsync();
        await run;
        return 1;
    }
}
