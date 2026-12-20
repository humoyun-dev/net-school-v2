namespace NetSchool.Setup;

internal static class PackageRole
{
#if STUDENT_SETUP
    internal const string Name = "Student";
    internal const string Family = "{A0AF4B52-604D-4CE8-BAEE-00CE3F927D38}";
    internal const string AllUsers = "1";
    internal const uint Context = 4; // MSIINSTALLCONTEXT_MACHINE
    internal const string InstallProperties = "ALLUSERS=1 REBOOT=ReallySuppress";
    internal const string Scope = "shu kompyuterdagi barcha foydalanuvchilar uchun";
    internal const Environment.SpecialFolder StageParent = Environment.SpecialFolder.CommonApplicationData;
    internal static string InstallRoot => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Product);
    internal static readonly string[] RequiredFiles =
        ["NetSchool.Student.exe", "NetSchool.Watch.exe", "NetSchool.Media.exe", "Service/NetSchool.Service.exe"];
#else
    internal const string Name = "Teacher";
    internal const string Family = "{AE87A798-D48C-4A9F-8721-3439D59AFE59}";
    internal const string? AllUsers = null;
    internal const uint Context = 2; // MSIINSTALLCONTEXT_USERUNMANAGED
    internal const string InstallProperties = "ALLUSERS=\"\" REBOOT=ReallySuppress";
    internal const string Scope = "joriy foydalanuvchi uchun";
    internal const Environment.SpecialFolder StageParent = Environment.SpecialFolder.LocalApplicationData;
    internal static string InstallRoot => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Product);
    internal static readonly string[] RequiredFiles = ["NetSchool.Teacher.exe", "NetSchool.Media.exe"];
#endif
    internal const string Product = "NetSchool " + Name;
    internal const string MsiName = "NetSchool-" + Name + ".msi";
    internal const string Resource = Name + ".msi";
    internal const string SetupName = "NetSchool-" + Name + "-Setup.exe";
}
