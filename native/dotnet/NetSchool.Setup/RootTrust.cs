using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace NetSchool.Setup;

// `%ProgramData%\NetSchool` ni oddiy foydalanuvchi yoki texnik oldindan yaratgan bo'lishi mumkin. Xizmatdagi `DataDir` qoidasi:
// fayl, reparse point, merosli DACL yoki egasi Administrators/SYSTEM bo'lmagan katalog ishonchsiz. ServiceCheck shu faylni havola
// orqali sinaydi.
internal static class RootTrust
{
    [SupportedOSPlatform("windows")]
    internal static bool Untrusted(string path)
    {
        var root = new DirectoryInfo(path);
        // Katalog o'rnidagi fayl ham begona.
        if (!root.Exists) return File.Exists(path);
        if (root.Attributes.HasFlag(FileAttributes.ReparsePoint)) return true;
        try
        {
            var security = root.GetAccessControl(AccessControlSections.Access | AccessControlSections.Owner);
            return !security.AreAccessRulesProtected || security.GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier owner ||
                !(owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) || owner.IsWellKnown(WellKnownSidType.LocalSystemSid));
        }
        // Egasi ACL'ni ham yopgan: bizniki emas.
        catch (UnauthorizedAccessException) { return true; }
    }
}
