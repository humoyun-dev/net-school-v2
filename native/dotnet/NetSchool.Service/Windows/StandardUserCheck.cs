using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Konsol foydalanuvchisi administratormi (Go `accounts.tokenIsAdmin`): token guruhlarida Administrators atributidan qat'i nazar
// (UAC filtrlangan tokenda u deny-only), filtrlangan tokenning to'liq juftligi ham qaraladi. Domen guruhlarida DC'ni kutishi
// mumkin: xizmat sikli uni fonda chaqiradi.
[SupportedOSPlatform("windows")]
internal static partial class StandardUserCheck
{
    private const int TokenGroups = 2, TokenElevationType = 18, TokenLinkedToken = 19, ElevationLimited = 3;

    public static ConsoleUser Read(uint session)
    {
        if (!ConsoleSessions.TryUserToken(session, out var token, out var error))
        {
            token.Dispose();
            throw new Win32Exception(error, "konsol foydalanuvchisining tokeni olinmadi");
        }
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
        {
            var sid = identity.User?.Value ?? throw new IOException("tokenda foydalanuvchi SID'i yo'q");
            string name;
            try { name = identity.Name; }
            catch (Exception e) when (e is IdentityNotMappedException or System.Security.SecurityException) { name = sid; }
            var admin = IsAdmin(token);
            if (!admin && Information(token, TokenElevationType) == ElevationLimited)
            {
                using var linked = new KernelHandle(Information(token, TokenLinkedToken));
                admin = IsAdmin(linked);
            }
            return new ConsoleUser(sid, name, admin);
        }
    }

    // Go kabi `TokenGroups` to'liq o'qiladi (`WindowsIdentity.Groups` deny-only guruhlarni bermaydi).
    private static unsafe bool IsAdmin(KernelHandle token)
    {
        GetTokenInformation(token, TokenGroups, null, 0, out var size);
        var buffer = new byte[Math.Max(size, sizeof(int))];
        fixed (byte* data = buffer)
        {
            if (!GetTokenInformation(token, TokenGroups, data, buffer.Length, out _)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "token guruhlari o'qilmadi");
            // TOKEN_GROUPS: DWORD GroupCount, keyin {PSID, DWORD} juftlari; hammasi ko'rsatkich o'lchamiga tekislangan.
            var words = (nint*)data;
            for (var i = 0; i < *(int*)data; i++)
                if (new SecurityIdentifier(words[1 + 2 * i]).IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) return true;
        }
        return false;
    }

    // Qiymati bitta int yoki bitta HANDLE bo'lgan token ma'lumoti.
    private static unsafe nint Information(KernelHandle token, int kind)
    {
        nint value = 0;
        var size = kind == TokenElevationType ? sizeof(int) : sizeof(nint);
        if (!GetTokenInformation(token, kind, &value, size, out _)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "token ma'lumoti olinmadi");
        return value;
    }

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool GetTokenInformation(KernelHandle token, int kind, void* buffer, int size, out int needed);
}
