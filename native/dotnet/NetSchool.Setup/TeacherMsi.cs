using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace NetSchool.Setup;

internal static class TeacherMsi
{
    private const string Family = "{AE87A798-D48C-4A9F-8721-3439D59AFE59}";

    internal static void CheckIdentity(string path, Release release)
    {
        Check(MsiOpenDatabaseW(path, 0, out uint db));
        try
        {
            if (Property(db, "ProductName") != "NetSchool Teacher" || Property(db, "Manufacturer") != "NetSchool" ||
                Property(db, "UpgradeCode") != Family || Property(db, "ProductCode") != release.ProductCode ||
                Property(db, "ProductVersion") != release.Version || Property(db, "ALLUSERS") != null)
                throw new InvalidDataException("MSI mahsuloti, oilasi, versiyasi yoki foydalanuvchi doirasi mos kelmadi.");
        }
        finally { MsiCloseHandle(db); }
    }

    private static string? Property(uint db, string name)
    {
        Check(MsiDatabaseOpenViewW(db, $"SELECT `Value` FROM `Property` WHERE `Property`='{name}'", out uint view));
        try
        {
            Check(MsiViewExecute(view, 0));
            uint result = MsiViewFetch(view, out uint record);
            if (result == 259) return null;
            Check(result);
            try
            {
                var value = new StringBuilder(256);
                uint length = (uint)value.Capacity;
                Check(MsiRecordGetStringW(record, 1, value, ref length));
                return value.ToString();
            }
            finally { MsiCloseHandle(record); }
        }
        finally { MsiCloseHandle(view); }
    }

    internal static int Install(string path, Release release)
    {
        MsiSetInternalUI(3, 0);
        uint result = MsiInstallProductW(path, "ALLUSERS=\"\" REBOOT=ReallySuppress");
        if (result != 3010) Check(result);
        var version = new StringBuilder(64);
        uint length = (uint)version.Capacity;
        // USERUNMANAGED va bo‘sh SID joriy foydalanuvchining aynan shu mahsulotini tekshiradi.
        Check(MsiGetProductInfoExW(release.ProductCode, null, 2, "VersionString", version, ref length));
        if (version.ToString() != release.Version)
            throw new InvalidDataException("Windows Installer qaydidagi versiya mos kelmadi.");
        release.CheckFiles();
        return (int)result;
    }

    private static void Check(uint result)
    {
        if (result != 0) throw new Win32Exception((int)result, $"Windows Installer kodi: {result}.");
    }

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiOpenDatabaseW(string path, nint mode, out uint database);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiDatabaseOpenViewW(uint db, string sql, out uint view);
    [DllImport("msi.dll")] private static extern uint MsiViewExecute(uint view, uint record);
    [DllImport("msi.dll")] private static extern uint MsiViewFetch(uint view, out uint record);
    [DllImport("msi.dll")] private static extern uint MsiCloseHandle(uint handle);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiRecordGetStringW(uint record, uint field, StringBuilder value, ref uint length);
    [DllImport("msi.dll")] private static extern uint MsiSetInternalUI(uint level, nint parent);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiInstallProductW(string path, string properties);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiGetProductInfoExW(string code, string? sid, uint context, string property,
        StringBuilder value, ref uint length);
}
