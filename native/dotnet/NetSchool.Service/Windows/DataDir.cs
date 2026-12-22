using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace NetSchool.Service;

// Xizmatning holat katalogi (`%ProgramData%\NetSchool\service`) va ishonch tekshiruvi (Go `fsacl` Private/Readable va
// `IsTrustedDir`). Hamma tekshiruv havolani kuzatmasdan ochilgan dastak orqali: reparse point ishonchli hisoblanmaydi.
[SupportedOSPlatform("windows")]
internal static partial class DataDir
{
    // Faqat SYSTEM va Administrators (o'qish ham), meros olinmaydi, egasi BA.
    public const string PrivateDir = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
    private const string PrivateFile = "O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)";
    // `%ProgramData%\NetSchool`: foydalanuvchilar faqat o'qiydi va ishga tushiradi (0x1200a9).
    public const string ReadableDir = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";

    private const uint ReadControl = 0x0002_0000, WriteDac = 0x0004_0000, WriteOwner = 0x0008_0000;
    private const uint ShareAll = 0x7;
    private const uint OpenReparsePoint = 0x0020_0000, BackupSemantics = 0x0200_0000;
    private const uint AttributeDirectory = 0x10, AttributeReparsePoint = 0x400;
    private const ushort DaclProtected = 0x1000;

    // Ota katalog ishonchli bo'lishi shart (yo'q bo'lsa Readable bilan yaratiladi): oddiy foydalanuvchi unda `service` ni
    // almashtira olmaydi. Katalog yo'q bo'lsa Private bilan yaratiladi, ishonchli bo'lsa DACL qayta qo'yiladi.
    // Ishonchsiz katalog (reparse point, fayl, begona ega yoki merosli DACL) havolani kuzatmasdan chetga qayta nomlanadi
    // va o'rniga yangisi yaratiladi. Begona daraxt SYSTEM nomidan rekursiv o'chirilmaydi: junction almashtirish poygasida
    // boshqa joydagi fayllar o'chib ketishi mumkin edi; bo'sh bo'lsa o'chiriladi, aks holda chetda qoladi (`Moved`).
    // `sddl`: katalogning o'z DACL'i (standart Private).
    public static string? EnsureProtected(string path, string sddl = PrivateDir)
    {
        path = Path.GetFullPath(path);
        var parent = Path.GetDirectoryName(path) ?? throw new ArgumentException("ota katalog yo'q", nameof(path));
        switch (Trust(parent))
        {
            case null: Create(parent, ReadableDir); break;
            case false: throw new UnauthorizedAccessException($"{parent} ishonchsiz: egasi Administrators/SYSTEM emas yoki DACL meros oladi");
        }
        switch (Trust(path))
        {
            case null:
                Create(path, sddl);
                return null;
            case true:
                Apply(path, sddl);
                return null;
        }
        var moved = MoveAside(path);
        Create(path, sddl);
        return moved;
    }

    // `%ProgramData%\NetSchool` ning o'zi. Otasi tizim ProgramData'si va tekshirilmaydi (Go `HardenHelperData` kabi). Oddiy
    // foydalanuvchi (standart ProgramData DACL'i ruxsat beradi) yoki texnik qo'lda oldindan yaratishi mumkin: ishonchsiz bo'lsa
    // chetga olinadi (ichidagiga ishonilmaydi) va yangisi yaratiladi. Faqat eski stek yo'qligi ma'lum bo'lganda: administrator buyruqlaridan va xizmatning agent/yozuv yo'lidan.
    // Chetga olingan yo'lni qaytaradi (bo'sh katalog o'chiriladi: null).
    public static string? EnsureRoot(string path)
    {
        // Egasi o'quvchi bo'lgan katalog DACL'i bilan administratorni ham to'sishi mumkin (Go `EnablePrivileges`).
        ProcessSecurity.EnablePrivilege("SeBackupPrivilege");
        ProcessSecurity.EnablePrivilege("SeRestorePrivilege");
        string? moved = null;
        switch (Trust(path))
        {
            case true: return null;
            case false: moved = MoveAside(path); break;
        }
        Create(path, ReadableDir);
        return moved;
    }

    // Katalogni (yoki uning o'rnidagi havola/faylni) havolani kuzatmasdan chetga qayta nomlaydi. Bo'sh bo'lsa o'chiriladi
    // (null), aks holda DACL'i yopilib chetda qoladi.
    public static string? MoveAside(string path)
    {
        var aside = $"{path}.untrusted-{DateTime.UtcNow:yyyyMMddHHmmss}-{Guid.NewGuid():N}";
        if (!MoveFileExW(path, aside, 0)) throw new Win32Exception(Marshal.GetLastPInvokeError(), $"ishonchsiz {path} chetga olinmadi");
        if (RemoveDirectoryW(aside) || DeleteFileW(aside)) return null;
        Seal(aside);
        return aside;
    }

    // Hajm ildizi (`D:\`) ostidagi to'liq yo'l: yo'q daraja Private bilan yaratiladi (ota yuqoridagi tekshirilgan yoki o'zimiz yaratgan daraja),
    // mavjud daraja ishonchli bo'lishi shart va uning DACL'i Private'ga qayta qo'yiladi (ega va himoya to'g'ri bo'lsa ham
    // tarkibi begona bo'lishi mumkin). Ishonchsiz mavjud daraja (masalan, eski Companion o'quvchi sifatida yaratgan `D:\NetSchool\yozuvlar`)
    // UnauthorizedAccessException beradi: bu daraja o'zgartirilmaydi, chetga olinmaydi va qayta egallanmaydi (ichida eski yozuvlar bor).
    // Chaqiruvchi ProgramData'ga o'tadi.
    public static void EnsureTree(string path)
    {
        path = Path.GetFullPath(path);
        var root = Path.GetPathRoot(path) ?? throw new ArgumentException("ildiz yo'q", nameof(path));
        var levels = new Stack<string>();
        for (var dir = path; dir.Length > root.Length; dir = Path.GetDirectoryName(dir)!) levels.Push(dir);
        foreach (var level in levels)
            switch (Trust(level))
            {
                case null: Create(level, PrivateDir); break;
                case false: throw new UnauthorizedAccessException($"{level} ishonchsiz: egasi Administrators/SYSTEM emas yoki DACL meros oladi");
                case true: Apply(level, PrivateDir); break;
            }
    }

    // Companion profili (Go `fsacl` Readable: ega Administrators/SYSTEM, boshqalar faqat o'qiydi) o'chirilmasdan va baytlari
    // o'zgarmasdan Private'ga o'tkaziladi. Boshqa holat (yozish huquqi, begona ega, reparse point, ko'p nomli fayl) da hech
    // narsa o'zgartirilmaydi va false (ADR 0014 §7: ishonchsiz, qayta ro'yxatdan o'tiladi).
    // `readOnly` — sinov uchun (Wine fayl DACL'ini saqlamaydi); ishlab chiqarishda `ReadOnlyForUsers`.
    // `apply: false` — faqat tekshiruv (o'qish dastagi, hech narsa yozilmaydi).
    public static bool TightenInPlace(string path, Func<RawSecurityDescriptor?, bool>? readOnly = null, bool apply = true)
    {
        readOnly ??= ReadOnlyForUsers;
        path = Path.GetFullPath(path);
        // Avval hammasi ochilib tekshiriladi, keyin o'sha dastaklarga yoziladi: tekshirilgan obyektning o'zi o'zgaradi.
        var held = new List<(KernelHandle Handle, bool Directory, string Path)>();
        try
        {
            var pending = new Stack<string>([path]);
            while (pending.TryPop(out var item))
            {
                if (Open(item, apply ? ReadControl | WriteDac | WriteOwner : ReadControl) is not { } handle) return false;
                held.Add((handle, false, item));
                if (!GetFileInformationByHandle(handle, out var info)) throw new Win32Exception(Marshal.GetLastPInvokeError(), item);
                var directory = (info.Attributes & AttributeDirectory) != 0;
                held[^1] = (handle, directory, item);
                // Havola yo'l bo'yicha ham so'raladi: Wine dastakni havola nishoniga ochadi (Windows'da ikkalasi bir xil javob).
                if ((info.Attributes & AttributeReparsePoint) != 0 || File.GetAttributes(item).HasFlag(FileAttributes.ReparsePoint) ||
                    (!directory && info.Links > 1) || (held.Count == 1 && !directory) || !readOnly(Security(handle))) return false;
                if (directory)
                    foreach (var child in Directory.EnumerateFileSystemEntries(item)) pending.Push(child);
            }
            if (!apply) return true;
            // Birinchi bo'lib katalogning o'zi yopiladi.
            foreach (var (handle, directory, item) in held) Set(handle, directory ? PrivateDir : PrivateFile, item);
            return true;
        }
        finally
        {
            foreach (var (handle, _, _) in held) handle.Dispose();
        }
    }

    // Ega Administrators/SYSTEM va ulardan boshqaga faqat o'qish/ishga tushirish ruxsati bor.
    internal static bool ReadOnlyForUsers(RawSecurityDescriptor? security)
    {
        // FILE_GENERIC_READ | FILE_GENERIC_EXECUTE, GENERIC_READ, GENERIC_EXECUTE.
        const uint read = 0x0012_00a9 | 0x8000_0000 | 0x2000_0000;
        if (security is not { Owner: { } owner, DiscretionaryAcl: { } dacl } || !Administrative(owner)) return false;
        foreach (var ace in dacl)
        {
            if (ace is not CommonAce common) return false;
            if (common.AceQualifier == AceQualifier.AccessAllowed && !Administrative(common.SecurityIdentifier) &&
                (unchecked((uint)common.AccessMask) & ~read) != 0) return false;
        }
        return true;
    }

    private static bool Administrative(SecurityIdentifier sid) =>
        sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) || sid.IsWellKnown(WellKnownSidType.LocalSystemSid);

    private static RawSecurityDescriptor? Security(KernelHandle handle)
    {
        if (GetSecurityInfo(handle, 1 /* SE_FILE_OBJECT */, 0x1 | 0x4, out _, out _, out _, out _, out var sd) != 0) return null;
        try
        {
            var bytes = new byte[GetSecurityDescriptorLength(sd)];
            Marshal.Copy(sd, bytes, 0, bytes.Length);
            return new RawSecurityDescriptor(bytes, 0);
        }
        finally { LocalFree(sd); }
    }

    // Yangilanishning qaytish nuqtasi shu fayldan olinadi va keyin SYSTEM nomidan o'rnatiladi. Qoida: yo'l tizim hajmida
    // (ko'chma yoki boshqa diskdagi ega va ACL'ni o'quvchi boshqa kompyuterda o'zi qo'ya oladi, HKLM'dagi yo'l esa har ishga
    // tushishda qayta o'qiladi); yo'lda havola yo'q
    // (ochilgan dastakning yakuniy yo'li so'ralgani bilan bir xil: istalgan darajadagi junction uni o'zgartiradi); fayl oddiy (bitta nomli) fayl, va u ham, uni saqlayotgan katalog ham `ReadOnlyForUsers` (egasi Administrators/SYSTEM,
    // boshqalar faqat o'qiydi). Yuqoriroq darajalarning ACL'i talab qilinmaydi (ProgramData'da Users yarata oladi): hal
    // qiluvchisi ochilgan faylning o'z ACL'i. O'sha dastak qaytariladi: yozishga ulashilmaydi (nusxa davomida o'zgarmaydi),
    // o'chirishga ulashiladi (Go helper yoki Setup manbani o'chira oladi). null: ishonchsiz yoki yo'q.
    public static FileStream? OpenTrustedSource(string path, Func<string, RawSecurityDescriptor?, bool>? readOnly = null, string? systemRoot = null)
    {
        readOnly ??= (_, security) => ReadOnlyForUsers(security);
        path = Path.GetFullPath(path);
        if (!string.Equals(Path.GetPathRoot(path), systemRoot ?? Path.GetPathRoot(Environment.SystemDirectory), StringComparison.OrdinalIgnoreCase)) return null;
        if (Path.GetDirectoryName(path) is not { } directory) return null;
        using (var parent = Open(directory, ReadControl))
            if (parent == null || !Is(parent, directory: true) || !readOnly(directory, Security(parent))) return null;

        const uint genericRead = 0x8000_0000, shareRead = 0x1, shareDelete = 0x4;
        var file = Open(path, genericRead | ReadControl, shareRead | shareDelete);
        if (file == null) return null;
        if (!Is(file, directory: false) || !string.Equals(FinalPath(file), path, StringComparison.OrdinalIgnoreCase) || !readOnly(path, Security(file)))
        {
            file.Dispose();
            return null;
        }
        var stream = new FileStream(new SafeFileHandle(file.DangerousGetHandle(), ownsHandle: true), FileAccess.Read);
        file.SetHandleAsInvalid();
        return stream;
    }

    // Ochilgan obyektning haqiqiy DOS yo'li (`\\?\` siz); bo'sh: aniqlanmadi.
    private static unsafe string FinalPath(KernelHandle handle)
    {
        var buffer = stackalloc char[1024];
        var length = GetFinalPathNameByHandleW(handle, buffer, 1024, 0 /* FILE_NAME_NORMALIZED | VOLUME_NAME_DOS */);
        if (length is 0 or >= 1024) return "";
        var final = new string(buffer, 0, (int)length);
        return final.StartsWith(@"\\?\", StringComparison.Ordinal) ? final[4..] : final;
    }

    // Reparse point emas; katalog yoki bitta nomli oddiy fayl.
    private static bool Is(KernelHandle handle, bool directory) =>
        GetFileInformationByHandle(handle, out var info) && (info.Attributes & AttributeReparsePoint) == 0 &&
        ((info.Attributes & AttributeDirectory) != 0) == directory && (directory || info.Links == 1);

    // Hajm ildizining egasi administrator, SYSTEM yoki TrustedInstaller (aks holda egasi DACL'ni istagancha o'zgartiradi).
    public static bool RootOwnerTrusted(string root)
    {
        using var handle = Open(root, ReadControl);
        return handle != null && Security(handle)?.Owner is { } owner &&
            (Administrative(owner) || owner.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464");
    }

    private static void Apply(string path, string sddl)
    {
        using var dir = Open(path, ReadControl | WriteDac | WriteOwner) ?? throw new IOException($"{path} yo'qoldi");
        Set(dir, sddl, path);
    }

    private static void Set(KernelHandle handle, string sddl, string path)
    {
        using var sd = ProcessSecurity.Descriptor(sddl);
        if (!SetKernelObjectSecurity(handle, 0x1 | 0x4 /* OWNER | DACL */, sd))
            throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{path} ACL o'rnatilmadi");
    }

    // Katalogning o'zini (bolalar ACL'i o'zgarmaydi, havola kuzatilmaydi) Private'ga o'tkazadi: chetga olingan katalog va D:
    // dagi eski yozuv darajalari. Havola yoki fayl bo'lsa tegilmaydi va false: qayta nomlash bilan yopish orasida qo'yilgan
    // hard link boshqa joydagi faylni SYSTEM/Administrators ga qulflardi.
    internal static bool Seal(string path)
    {
        using var dir = Open(path, ReadControl | WriteDac | WriteOwner);
        if (dir == null || !GetFileInformationByHandle(dir, out var info) ||
            (info.Attributes & (AttributeDirectory | AttributeReparsePoint)) != AttributeDirectory) return false;
        Set(dir, PrivateDir, path);
        return true;
    }

    // Hajm ildizi DACL'idagi ruxsat yozuvlari (`RecordingDirs.RootAllowsStudents` uchun): faqat Allow, ildizning o'ziga ta'sir qiladiganlari belgilanadi.
    public static IReadOnlyList<RootAce> RootAces(string root)
    {
        const System.Security.AccessControl.FileSystemRights deleteChild = System.Security.AccessControl.FileSystemRights.DeleteSubdirectoriesAndFiles;
        var security = new DirectoryInfo(root).GetAccessControl(System.Security.AccessControl.AccessControlSections.Access);
        var list = new List<RootAce>();
        foreach (System.Security.AccessControl.FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            // GENERIC_ALL alohida bit: fayl huquqlariga yoyilmagan yozuvda ham hammasi demak.
            var all = ((uint)rule.FileSystemRights & 0x1000_0000) != 0;
            list.Add(new RootAce(rule.IdentityReference.Value, rule.AccessControlType == System.Security.AccessControl.AccessControlType.Allow,
                (rule.PropagationFlags & System.Security.AccessControl.PropagationFlags.InheritOnly) == 0,
                all || (rule.FileSystemRights & deleteChild) != 0,
                all || (rule.FileSystemRights & System.Security.AccessControl.FileSystemRights.ChangePermissions) != 0,
                all || (rule.FileSystemRights & System.Security.AccessControl.FileSystemRights.TakeOwnership) != 0));
        }
        return list;
    }

    // Katalog ishonchlimi: reparse point emas, egasi Administrators yoki SYSTEM, DACL himoyalangan (meros olinmaydi).
    public static bool IsTrusted(string path) => Trust(path) == true;

    // null: yo'q.
    private static bool? Trust(string path)
    {
        using var h = Open(path, ReadControl);
        if (h == null) return null;
        if (!GetFileInformationByHandle(h, out var info)) throw new Win32Exception(Marshal.GetLastPInvokeError(), path);
        if ((info.Attributes & AttributeDirectory) == 0 || (info.Attributes & AttributeReparsePoint) != 0) return false;
        var error = GetSecurityInfo(h, 1 /* SE_FILE_OBJECT */, 0x1 | 0x4, out var owner, out _, out _, out _, out var sd);
        if (error != 0) return false;
        try
        {
            if (!GetSecurityDescriptorControl(sd, out var control, out _) || (control & DaclProtected) == 0) return false;
            var sid = new SecurityIdentifier(owner);
            return sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) || sid.IsWellKnown(WellKnownSidType.LocalSystemSid);
        }
        finally
        {
            LocalFree(sd);
        }
    }

    private static KernelHandle? Open(string path, uint access, uint share = ShareAll)
    {
        const uint readAttributes = 0x80, synchronize = 0x0010_0000;
        var h = CreateFileW(path, access | readAttributes | synchronize, share, 0, 3 /* OPEN_EXISTING */, OpenReparsePoint | BackupSemantics, 0);
        if (h != -1) return new KernelHandle(h);
        var error = Marshal.GetLastPInvokeError();
        if (error is 2 or 3) return null;
        throw new Win32Exception(error, $"{path} ochilmadi");
    }

    private static unsafe void Create(string path, string sddl)
    {
        using var sd = ProcessSecurity.Descriptor(sddl);
        var sa = new SecurityAttributes { Length = sizeof(SecurityAttributes), Descriptor = sd.DangerousGetHandle() };
        if (!CreateDirectoryW(path, &sa)) throw new Win32Exception(Marshal.GetLastPInvokeError(), $"{path} yaratilmadi");
    }

    private struct SecurityAttributes
    {
        public int Length;
        public nint Descriptor;
        public int Inherit;
    }

    private struct FileInformation
    {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint VolumeSerialNumber, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint CreateFileW(string path, uint access, uint share, nint security, uint disposition, uint flags, nint template);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool CreateDirectoryW(string path, SecurityAttributes* security);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetFileInformationByHandle(KernelHandle file, out FileInformation info);

    [LibraryImport("advapi32.dll")]
    private static partial uint GetSecurityInfo(KernelHandle handle, int type, uint info, out nint owner, out nint group, out nint dacl, out nint sacl, out nint sd);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetSecurityDescriptorControl(nint sd, out ushort control, out uint revision);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetKernelObjectSecurity(KernelHandle handle, uint info, LocalAllocHandle sd);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool MoveFileExW(string from, string to, uint flags);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool RemoveDirectoryW(string path);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DeleteFileW(string path);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static unsafe partial uint GetFinalPathNameByHandleW(KernelHandle file, char* path, uint length, uint flags);

    [LibraryImport("advapi32.dll")]
    private static partial int GetSecurityDescriptorLength(nint sd);

    [LibraryImport("kernel32.dll")]
    private static partial nint LocalFree(nint memory);
}
