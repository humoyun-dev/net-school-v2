using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Principal;
using Microsoft.Win32;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Go `accounts/system_windows.go`: lokal SAM (NetAPI) va sessiya tokeni. Guruhlar SID bo'yicha topiladi (nomi tilga bog'liq).
[SupportedOSPlatform("windows")]
internal sealed partial class LocalAccounts : IAccountSystem
{
    private const int UserNotFound = 2221, NoneMapped = 1332, MemberInAlias = 1378, MemberNotInAlias = 1377;

    // Birorta lokal a'zoning holati o'qilmasa butun so'rov yiqiladi: "adminlar noma'lum" bo'lsa hech kim olinmaydi.
    public unsafe IReadOnlyList<AdminMember> Admins()
    {
        var error = NetLocalGroupGetMembers(null, GroupName(WellKnownSidType.BuiltinAdministratorsSid), 2, out var buffer, -1, out var read, out var total, 0);
        if (error != 0) throw new Win32Exception(error, "guruh a'zolari o'qilmadi");
        try
        {
            if (read != total) throw new IOException("guruh a'zolari to'liq o'qilmadi");
            var members = new List<AdminMember>(read);
            for (var i = 0; i < read; i++)
            {
                var entry = ((GroupMember*)buffer)[i];
                var sid = new SecurityIdentifier(entry.Sid).Value;
                var (kind, name) = AccountRules.Classify(Environment.MachineName, Marshal.PtrToStringUni(entry.Name) ?? "", entry.Use);
                // Yoqilganlik faqat lokal hisobda tekshiriladi: domen hisobi uchun DC kerak, u yoqilgan deb olinadi.
                var local = kind == AdminMember.Local;
                var enabled = !local || (entry.Use == AccountRules.SidTypeUser && (UserEnabled(name) ?? throw new IOException($"{name} hisobi topilmadi")));
                members.Add(new(sid, name, kind, enabled, local && sid.EndsWith("-500", StringComparison.Ordinal)));
            }
            return members;
        }
        finally { NetApiBufferFree(buffer); }
    }

    // Avval lokal SAM'dan foydalanuvchi; topilmasa nom guruh yoki domen hisobi ekani aniqlanadi (ular o'zgartirilmaydi,
    // lekin "topilmadi" ham deyilmaydi).
    public AdminMember? Lookup(string name)
    {
        var computer = Environment.MachineName;
        if (UserEnabled(name) is { } enabled)
        {
            var (sid, _, use) = Account($@"{computer}\{name}") ?? throw new IOException($"{name} hisobining SID'i topilmadi");
            return use == AccountRules.SidTypeUser
                ? new(sid, name, AdminMember.Local, enabled, sid.EndsWith("-500", StringComparison.Ordinal))
                : throw new IOException($"{name} foydalanuvchi emas (SID turi {use})");
        }
        if (Account(name) is not { } other) return null;
        var (kind, full) = AccountRules.Classify(computer, $@"{other.Domain}\{name}", other.Use);
        // Lokal SAM'da bunday foydalanuvchi yo'q (masalan, kompyuter nomining o'zi).
        return kind == AdminMember.Local ? null : new(other.Sid, full, kind, false, false);
    }

    public void AddUser(string sid) => Member(true, WellKnownSidType.BuiltinUsersSid, sid);

    public void AddAdmin(string sid) => Member(true, WellKnownSidType.BuiltinAdministratorsSid, sid);

    public void RemoveAdmin(string sid) => Member(false, WellKnownSidType.BuiltinAdministratorsSid, sid);

    public ConsoleUser Console(uint session)
    {
        var user = StandardUserCheck.Read(session);
        return user with { Name = AccountRules.Classify(Environment.MachineName, user.Name, AccountRules.SidTypeUser).Name };
    }

    // DomainJoined faqat klassik domen (Entra'ga ulanish bu yerda ko'rinmaydi).
    public (bool DomainJoined, string Edition, int Build) Host()
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var key = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion") ?? throw new IOException("Windows nashri o'qilmadi");
        return (AppLockerBridge.IsDomainJoined(), key.GetValue("EditionID") as string ?? "", Environment.OSVersion.Version.Build);
    }

    // "BUILTIN\Administrators" dan guruh nomi.
    private static string GroupName(WellKnownSidType type)
    {
        var account = new SecurityIdentifier(type, null).Translate(typeof(NTAccount)).Value;
        return account[(account.LastIndexOf('\\') + 1)..];
    }

    // null: lokal SAM'da bunday foydalanuvchi yo'q.
    private static unsafe bool? UserEnabled(string name)
    {
        var error = NetUserGetInfo(null, name, 2, out var buffer);
        if (error == UserNotFound) return null;
        if (error != 0) throw new Win32Exception(error, $"{name} hisobi o'qilmadi");
        try
        {
            var info = (UserInfo2*)buffer;
            return AccountRules.Enabled(info->Flags, info->AcctExpires, DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        }
        finally { NetApiBufferFree(buffer); }
    }

    // null: nom hech narsaga mos emas.
    private static unsafe (string Sid, string Domain, int Use)? Account(string name)
    {
        var sid = stackalloc byte[68 /* SECURITY_MAX_SID_SIZE */];
        var domain = stackalloc char[256];
        int sidSize = 68, domainSize = 256;
        if (!LookupAccountNameW(null, name, sid, ref sidSize, domain, ref domainSize, out var use))
        {
            var error = Marshal.GetLastPInvokeError();
            return error == NoneMapped ? null : throw new Win32Exception(error, $"{name} nomi aniqlanmadi");
        }
        return (new SecurityIdentifier((nint)sid).Value, new string(domain), use);
    }

    // Bitta SID'ni lokal guruhga qo'shadi yoki chiqaradi (LOCALGROUP_MEMBERS_INFO_0); allaqachon o'sha holat xato emas.
    private static unsafe void Member(bool add, WellKnownSidType group, string sid)
    {
        var member = new SecurityIdentifier(sid);
        var binary = new byte[member.BinaryLength];
        member.GetBinaryForm(binary, 0);
        fixed (byte* bytes = binary)
        {
            var info = (nint)bytes;
            var error = add
                ? NetLocalGroupAddMembers(null, GroupName(group), 0, &info, 1)
                : NetLocalGroupDelMembers(null, GroupName(group), 0, &info, 1);
            if (error != 0 && error != (add ? MemberInAlias : MemberNotInAlias))
                throw new Win32Exception(error, $"{sid} a'zoligi o'zgartirilmadi");
        }
    }

// Tizim yozgan xotiradan o'qiladi.
#pragma warning disable CS0649
    // LOCALGROUP_MEMBERS_INFO_2.
    private struct GroupMember
    {
        public nint Sid;
        public int Use;
        public nint Name;
    }

    // USER_INFO_2 ning acct_expires gacha bo'lgan qismi (faqat o'qiladi).
    internal struct UserInfo2
    {
        public nint Name, Password;
        public uint PasswordAge, Priv;
        public nint HomeDir, Comment;
        public uint Flags;
        public nint ScriptPath;
        public uint AuthFlags;
        public nint FullName, UsrComment, Parms, Workstations;
        public uint LastLogon, LastLogoff, AcctExpires;
    }
#pragma warning restore CS0649

    [LibraryImport("netapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int NetLocalGroupGetMembers(string? server, string group, int level, out nint buffer, int preferred, out int read, out int total, nint resume);

    [LibraryImport("netapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static unsafe partial int NetLocalGroupAddMembers(string? server, string group, int level, nint* members, int count);

    [LibraryImport("netapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static unsafe partial int NetLocalGroupDelMembers(string? server, string group, int level, nint* members, int count);

    [LibraryImport("netapi32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int NetUserGetInfo(string? server, string user, int level, out nint buffer);

    [LibraryImport("netapi32.dll")]
    private static partial int NetApiBufferFree(nint buffer);

    [LibraryImport("advapi32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool LookupAccountNameW(string? system, string account, byte* sid, ref int sidSize, char* domain, ref int domainSize, out int use);
}
