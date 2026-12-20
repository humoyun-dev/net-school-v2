namespace NetSchool.Student.Unix;

internal sealed record HubStatus(string Configuration, string Connection)
{
    internal static readonly HubStatus Unknown = new("noma’lum", "noma’lum");

    internal static HubStatus FromOutput(string output) => output switch
    {
        "online\n" => new("yuklangan", "so‘nggi hisobot qabul qilindi"),
        "report_failed\n" => new("yuklangan", "so‘nggi hisobot muvaffaqiyatsiz"),
        "config_unavailable\n" => new("topilmadi yoki o‘qib bo‘lmadi", "noma’lum"),
        _ => Unknown
    };
}
