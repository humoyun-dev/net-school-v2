using System.Reflection;

namespace NetSchool.Device;

// Hubga yuboriladigan versiya. Windows publish paket versiyasini faqat InformationalVersion ga yozadi: fayl versiyasi
// o'zgarmaydi, shuning uchun MSI yangilanishi fayllarni "eski" deb tashlab ketmaydi. SDK qo'shgan '+rev' kesiladi.
public static class BuildVersion
{
    public static string Of(Assembly assembly) =>
        assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] ?? "0";
}
