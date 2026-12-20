using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace NetSchool.Setup;

internal sealed class PrivateStage : IDisposable
{
    private readonly List<SafeFileHandle> parents = [];
    private SafeFileHandle? stageHandle;
    private bool created;
    internal string DirectoryPath { get; }
    internal string MsiPath => Path.Combine(DirectoryPath, "NetSchool-Teacher.msi");

    internal unsafe PrivateStage()
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!Path.IsPathFullyQualified(local) || local.StartsWith(@"\\"))
            throw new IOException("Mahalliy profil katalogi kerak.");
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
            acl.SetSecurityDescriptorSddlForm($"D:P(A;OICI;FA;;;{sid.Value})(A;OICI;FA;;;SY)");
            fixed (byte* descriptor = acl.GetSecurityDescriptorBinaryForm())
            {
                var sa = new SecurityAttributes { Size = (uint)sizeof(SecurityAttributes), Descriptor = descriptor };
                if (!CreateDirectoryW(DirectoryPath, ref sa)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            created = true;
            stageHandle = LockDirectory(DirectoryPath);
        }
        catch { Dispose(); throw; }
    }

    private static SafeFileHandle LockDirectory(string path)
    {
        const uint readAttributes = 0x80, backupSemantics = 0x02000000, openReparsePoint = 0x00200000;
        var handle = CreateFileW(path, readAttributes, FileShare.ReadWrite, 0, FileMode.Open,
            backupSemantics | openReparsePoint, 0);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Vaqtinchalik katalog yo‘lida qayta yo‘naltirish mavjud.");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    public void Dispose()
    {
        try
        {
            try { if (stageHandle != null) File.Delete(MsiPath); }
            finally { stageHandle?.Dispose(); }
            if (created) Directory.Delete(DirectoryPath);
        }
        finally
        {
            for (int i = parents.Count - 1; i >= 0; i--) parents[i].Dispose();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct SecurityAttributes { public uint Size; public void* Descriptor; public int Inherit; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share, nint security,
        FileMode mode, uint flags, nint template);
}
