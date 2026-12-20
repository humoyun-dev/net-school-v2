using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace NetSchool.Setup;

internal static class PackageMsi
{
    internal static void CheckIdentity(string path, Release release)
    {
        Check(MsiOpenDatabaseW(path, 0, out uint db));
        try
        {
            if (Property(db, "ProductName") != PackageRole.Product || Property(db, "Manufacturer") != "NetSchool" ||
                Property(db, "UpgradeCode") != PackageRole.Family || Property(db, "ProductCode") != release.ProductCode ||
                Property(db, "ProductVersion") != release.Version || Property(db, "ALLUSERS") != PackageRole.AllUsers)
                throw new InvalidDataException("MSI mahsuloti, oilasi, versiyasi yoki foydalanuvchi doirasi mos kelmadi.");
#if STUDENT_SETUP
            CheckMachinePackage(db);
#endif
        }
        finally { MsiCloseHandle(db); }
    }

    private static string? Property(uint db, string name) =>
        Column(db, $"SELECT `Value` FROM `Property` WHERE `Property`='{name}'").SingleOrDefault();

    private static IEnumerable<string> Column(uint db, string query)
    {
        Check(MsiDatabaseOpenViewW(db, query, out uint view));
        try
        {
            Check(MsiViewExecute(view, 0));
            while (true)
            {
                uint result = MsiViewFetch(view, out uint record);
                if (result == 259) yield break;
                Check(result);
                try
                {
                    var value = new StringBuilder(256);
                    uint length = (uint)value.Capacity;
                    Check(MsiRecordGetStringW(record, 1, value, ref length));
                    yield return value.ToString();
                }
                finally { MsiCloseHandle(record); }
            }
        }
        finally { MsiCloseHandle(view); }
    }

#if STUDENT_SETUP
    private static void CheckMachinePackage(uint db)
    {
        // Mashina o‘rnatishi faqat imzolangan MSI ichidagi CAB fayllaridan foydalanadi.
        Check(MsiGetSummaryInformationW(db, null, 0, out uint summary));
        try
        {
            uint length = 0;
            Check(MsiSummaryInfoGetPropertyW(summary, 15, out _, out int flags, 0, null, ref length));
            if ((flags & 2) == 0 || (flags & 8) != 0)
                throw new InvalidDataException("Mashina MSI si siqilgan va administrator tasdig‘iga mos bo‘lishi kerak.");
        }
        finally { MsiCloseHandle(summary); }

        var cabinets = Column(db, "SELECT `Cabinet` FROM `Media`").ToArray();
        if (cabinets.Length == 0 || cabinets.Any(c => c.Length < 2 || c[0] != '#') ||
            Column(db, "SELECT `Attributes` FROM `File`").Any(a => a.Length != 0 && (int.Parse(a) & 8192) != 0))
            throw new InvalidDataException("Tashqi MSI manbalariga ruxsat berilmaydi.");
        if (Column(db, "SELECT `Name` FROM `_Tables` WHERE `Name`='CustomAction'").Any() &&
            Column(db, "SELECT `Action` FROM `CustomAction`").Any())
            throw new InvalidDataException("Talaba MSI sida CustomAction mavjud.");
        if (!Column(db, "SELECT `DefaultDir` FROM `Directory` WHERE `Directory_Parent`='ProgramFiles64Folder'")
                .Any(name => name.Split('|')[^1] == PackageRole.Product))
            throw new InvalidDataException("MSI ning x64 dasturlar katalogi mos kelmadi.");
    }

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiGetSummaryInformationW(uint database, string? path, uint updateCount, out uint summary);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiSummaryInfoGetPropertyW(uint summary, uint property, out uint type, out int number,
        nint fileTime, StringBuilder? text, ref uint length);
#endif

    internal static int Install(string path, Release release)
    {
        MsiSetInternalUI(3, 0);
        uint result = MsiInstallProductW(path, PackageRole.InstallProperties);
#if STUDENT_SETUP
        if (result == 1602) return (int)result;
#endif
        if (result != 3010) Check(result);
        if (RegisteredProperty(release.ProductCode, "VersionString") != release.Version)
            throw new InvalidDataException("Windows Installer qaydidagi versiya mos kelmadi.");
#if STUDENT_SETUP
        if (RegisteredProperty(release.ProductCode, "State") != "5")
            throw new InvalidDataException("Windows Installer mashina doirasidagi o‘rnatishni tasdiqlamadi.");
#endif
        release.CheckFiles();
        return (int)result;
    }

    private static string RegisteredProperty(string productCode, string name)
    {
        var value = new StringBuilder(64);
        uint length = (uint)value.Capacity;
        Check(MsiGetProductInfoExW(productCode, null, PackageRole.Context, name, value, ref length));
        return value.ToString();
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
