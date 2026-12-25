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
        CheckRestoreAction(db);
        if (!Column(db, "SELECT `DefaultDir` FROM `Directory` WHERE `Directory_Parent`='ProgramFiles64Folder'")
                .Any(name => name.Split('|')[^1] == PackageRole.Product))
            throw new InvalidDataException("MSI ning x64 dasturlar katalogi mos kelmadi.");
    }

    // Yagona ruxsat etilgan amal: o'chirishda (yangilashda emas) o'rnatilgan xizmat exe'sining `uninstall` i, SYSTEM
    // nomidan, xizmat to'xtagandan keyin va fayllar o'chishidan oldin; xatosi o'chirishni bekor qiladi.
    // Type 3090 = 18 (o'rnatilgan exe) + 1024 (deferred) + 2048 (impersonate'siz); davom etish (64) biti yo'q.
    private static void CheckRestoreAction(uint db)
    {
        const string action = "RestoreRestrictions";
        string? One(string query) => Column(db, query).ToArray() is [var value] ? value : null;
        int Sequence(string name) => int.TryParse(One($"SELECT `Sequence` FROM `InstallExecuteSequence` WHERE `Action`='{name}'"), out var n) ? n : -1;
        var service = One("SELECT `Component_` FROM `ServiceInstall`");
        if (service == null || One("SELECT `Action` FROM `CustomAction`") != action || One("SELECT `Type` FROM `CustomAction`") != "3090" ||
            One("SELECT `Target` FROM `CustomAction`") != "uninstall" ||
            One("SELECT `Source` FROM `CustomAction`") is not { } source || source != One($"SELECT `File` FROM `File` WHERE `Component_`='{service}'") ||
            One($"SELECT `Condition` FROM `InstallExecuteSequence` WHERE `Action`='{action}'") != "REMOVE=\"ALL\" AND NOT UPGRADINGPRODUCTCODE" ||
            Sequence("StopServices") < 0 || Sequence("StopServices") >= Sequence(action) ||
            Sequence(action) >= Sequence("DeleteServices") || Sequence(action) >= Sequence("RemoveFiles"))
            throw new InvalidDataException("Talaba MSI sida cheklovlarni qaytarish amali yo‘q yoki begona amal bor.");
    }

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiGetSummaryInformationW(uint database, string? path, uint updateCount, out uint summary);
    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiSummaryInfoGetPropertyW(uint summary, uint property, out uint type, out int number,
        nint fileTime, StringBuilder? text, ref uint length);
#endif

#if STUDENT_SETUP
    // Aynan shu reliz mashina doirasida o'rnatilganmi.
    internal static bool Installed(Release release)
    {
        var value = new StringBuilder(64);
        uint length = (uint)value.Capacity;
        return MsiGetProductInfoExW(release.ProductCode, null, PackageRole.Context, "State", value, ref length) == 0 &&
            value.ToString() == "5" && RegisteredProperty(release.ProductCode, "VersionString") == release.Version;
    }
#endif

    // quiet: oynasiz (INSTALLUILEVEL_NONE).
    internal static int Install(string path, Release release, bool quiet)
    {
        MsiSetInternalUI(quiet ? 2u : 3u, 0);
        uint result;
        // 1618: Windows ayni damda boshqa dasturni o'rnatmoqda (ko'pincha Windows Update). Tugashi ko'pi bilan 10 daqiqa kutiladi.
        for (var waited = 0; (result = MsiInstallProductW(path, PackageRole.InstallProperties)) == 1618 && waited < 60; waited++)
        {
            if (waited == 0) Console.WriteLine("Windows boshqa dasturni o‘rnatmoqda, tugashi kutilmoqda…");
            Thread.Sleep(10_000);
        }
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
