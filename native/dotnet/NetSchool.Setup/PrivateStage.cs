using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace NetSchool.Setup;

internal sealed class PrivateStage : IDisposable
{
    private const uint ReadAttributes = 0x80, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
    private readonly List<SafeFileHandle> parents = [];
    private SafeFileHandle? stageHandle;
    private bool created;
    internal string DirectoryPath { get; }
    internal string MsiPath => Path.Combine(DirectoryPath, PackageRole.MsiName);

    internal unsafe PrivateStage()
    {
        var local = Environment.GetFolderPath(PackageRole.StageParent);
        if (!Path.IsPathFullyQualified(local) || local.StartsWith(@"\\"))
            throw new IOException("Mahalliy staging katalogi kerak.");
#if STUDENT_SETUP
        if (new DriveInfo(Path.GetPathRoot(local)!).DriveType != DriveType.Fixed)
            throw new IOException("Mashina MSI fayli uchun mahalliy doimiy disk kerak.");
#endif
        DirectoryPath = Path.Combine(local, "NetSchool-Setup-" + Guid.NewGuid().ToString("N"));
        try
        {
            // MSI qayta yo‘l bilan ochilganda ota katalogni almashtirishga ruxsat bermaymiz.
            var ancestors = new Stack<DirectoryInfo>();
            for (var dir = new DirectoryInfo(local); dir != null; dir = dir.Parent) ancestors.Push(dir);
            while (ancestors.TryPop(out var dir)) parents.Add(LockDirectory(dir.FullName));

            using var identity = WindowsIdentity.GetCurrent();
            var sid = identity.User ?? throw new IOException("Foydalanuvchi SID aniqlanmadi.");
            var acl = new DirectorySecurity();
            var rules = $"D:P(A;OICI;FA;;;{sid.Value})(A;OICI;FA;;;SY)";
#if STUDENT_SETUP
            // Windows Installer boshqa administrator roziligi bilan ham ayni MSI ni o‘qiy oladi.
            rules += "(A;OICI;GRGX;;;BA)";
            // Xizmat shu MSI ni keyingi yangilanishning qaytish nuqtasi qilib saqlaydi va faqat administrator yoza oladigan faylni oladi
            // (`DataDir.ReadOnlyForUsers`): hisobning o'z SID'i bo'lsa, birinchi masofaviy yangilanish `no_rollback_package` berardi.
            if (Program.IsAdministrator()) rules = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
#endif
            acl.SetSecurityDescriptorSddlForm(rules);
            fixed (byte* descriptor = acl.GetSecurityDescriptorBinaryForm())
            {
                var sa = new SecurityAttributes { Size = (uint)sizeof(SecurityAttributes), Descriptor = descriptor };
                if (!CreateDirectoryW(DirectoryPath, ref sa)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            created = true;
            stageHandle = LockDirectory(DirectoryPath, FileShare.Read);
        }
        catch { Dispose(); throw; }
    }

    // Ichki hub sertifikati xizmatning `setup --ca` buyrug'iga fayl qilib beriladi.
    internal string WriteCa(byte[] pem)
    {
        var path = Path.Combine(DirectoryPath, "hub-ca.pem");
        using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        file.Write(pem);
        return path;
    }

    // Yangi fayl egasi token sozlamasiga bog'liq: aniq qo'yiladi.
    internal static void OwnByAdministrators(string path)
    {
        var security = new FileSecurity();
        security.SetOwner(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
        new FileInfo(path).SetAccessControl(security);
    }

    private static SafeFileHandle OpenOrdinary(string path, bool directory, uint access, FileShare share)
    {
        var handle = CreateFileW(path, access, share, 0, FileMode.Open,
            OpenReparsePoint | (directory ? BackupSemantics : 0), 0);
        try
        {
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var kind = info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint);
            if (kind != (directory ? FileAttributes.Directory : 0) || (!directory && info.Links != 1))
                throw new IOException("MSI mahalliy oddiy fayl bo‘lishi va uning yo‘li qayta yo‘naltirilmasligi kerak.");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    private static SafeFileHandle LockDirectory(string path, FileShare share = FileShare.ReadWrite) =>
        OpenOrdinary(path, true, ReadAttributes, share);

    internal static FileStream LockMsi(string path) =>
        new(OpenOrdinary(path, false, 0x80000000, FileShare.Read), FileAccess.Read);

    public void Dispose()
    {
        try
        {
            try
            {
                if (stageHandle != null)
                    foreach (var file in Directory.GetFiles(DirectoryPath)) File.Delete(file);
            }
            finally { stageHandle?.Dispose(); }
            if (created) Directory.Delete(DirectoryPath);
        }
        // Xizmat MSI dan nusxa olayotgan bo'lishi mumkin: qolib ketgan vaqtinchalik papka tayyor o'rnatishni xatoga aylantirmasin.
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"Vaqtinchalik papka o‘chirilmadi: {DirectoryPath}: {e.Message}");
        }
        finally
        {
            for (int i = parents.Count - 1; i >= 0; i--) parents[i].Dispose();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public FileAttributes Attributes;
        public FILETIME Created, Accessed, Modified;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct SecurityAttributes { public uint Size; public void* Descriptor; public int Inherit; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share, nint security,
        FileMode mode, uint flags, nint template);
}
