using System.Reflection;
using System.Reflection.Emit;
using NetSchool.Device;

// Hubga ketadigan versiya paketniki (`-p:InformationalVersion`), yig'ma versiyasi (1.0.0.0) emas.
internal static class VersionChecks
{
    public static void Run()
    {
        static Assembly Stamped(string informational) => AssemblyBuilder.DefineDynamicAssembly(new AssemblyName("stamp") { Version = new(1, 0, 0, 0) },
            AssemblyBuilderAccess.RunAndCollect, [new CustomAttributeBuilder(typeof(AssemblyInformationalVersionAttribute).GetConstructor([typeof(string)])!, [informational])]);
        Check.Eq(BuildVersion.Of(Stamped("0.9.4")), "0.9.4", "paket versiyasi aynan");
        Check.Eq(BuildVersion.Of(Stamped("0.9.4+2fdcb5c")), "0.9.4", "manba revi ('+...') kesiladi");
    }
}
