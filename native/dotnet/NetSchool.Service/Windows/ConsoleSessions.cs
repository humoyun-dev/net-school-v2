using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.ServiceProcess;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace NetSchool.Service;

// Faol konsol sessiyasi va unga kirgan foydalanuvchi.
internal sealed record Session(uint Id, string UserSid);

[SupportedOSPlatform("windows")]
internal static partial class ConsoleSessions
{
    private const uint NoSession = 0xFFFF_FFFF;

    private static int _changed = 1;
    private static uint _id = NoSession;
    private static Session? _last;

    // SCM SessionChange (logon, logoff, ulanish, uzilish): keyingi `Active` tokenni qayta so'raydi.
    public static void MarkChanged() => Volatile.Write(ref _changed, 1);

    // Kirish ekranida yoki sessiya almashayotganda null. Sessiya raqami har chaqiriqda o'qiladi (arzon). Foydalanuvchi
    // topilgach token faqat raqam o'zgarganda yoki SessionChange'dan keyin qayta so'raladi (o'tkinchi xato quvurni yopib,
    // nomni bo'shatmasin); foydalanuvchi yo'q paytida esa har chaqiriqda: kirish odatda sessiya raqamini o'zgartirmaydi va
    // faqat SessionChange hodisasiga tayanilmaydi. Xizmat sikli chaqiradi (bitta oqim).
    public static Session? Active()
    {
        var id = WTSGetActiveConsoleSessionId();
        var changed = Interlocked.Exchange(ref _changed, 0) == 1;
        if (id == _id && !changed && _last != null) return _last;
        _id = id;
        _last = null;
        if (id == NoSession) return null;
        // Foydalanuvchi yo'q (ERROR_NO_TOKEN) yoki sessiya shu orada yo'qoldi: keyingi chaqiriq qayta so'raydi.
        if (!TryUserToken(id, out var token, out _)) return null;
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            _last = identity.User is { } sid ? new Session(id, sid.Value) : null;
        return _last;
    }

    // WTSQueryUserToken SeTcbPrivilege talab qiladi (LocalSystem).
    public static bool TryUserToken(uint session, out KernelHandle token, out int error)
    {
        var ok = WTSQueryUserToken(session, out var raw);
        error = ok ? 0 : Marshal.GetLastPInvokeError();
        token = new KernelHandle(ok ? raw : 0);
        return ok;
    }

    [LibraryImport("kernel32.dll")]
    private static partial uint WTSGetActiveConsoleSessionId();

    [LibraryImport("wtsapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WTSQueryUserToken(uint session, out nint token);
}

// `WTSRegisterSessionNotification` o'rniga SCM SessionChange: xizmat sessiya almashishini darhol sezadi.
[SupportedOSPlatform("windows")]
internal sealed class SessionAwareLifetime : WindowsServiceLifetime
{
    public SessionAwareLifetime(IHostEnvironment environment, IHostApplicationLifetime application, ILoggerFactory logs,
        IOptions<HostOptions> host, IOptions<WindowsServiceLifetimeOptions> service)
        : base(environment, application, logs, host, service) => CanHandleSessionChangeEvent = true;

    // Standart kutish (30 s) Ctrl+Alt+Del'ni qaytarishga yetmasligi mumkin.
    protected override void OnStop()
    {
        RequestAdditionalTime(TimeSpan.FromSeconds(45));
        base.OnStop();
    }

    protected override void OnSessionChange(SessionChangeDescription change)
    {
        ConsoleSessions.MarkChanged();
        base.OnSessionChange(change);
    }
}
