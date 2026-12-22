namespace NetSchool.Service;

// O'quvchi oynasining muhit bloki (Go `session/env.go`). CreateEnvironmentBlock foydalanuvchi tokeni bilan
// `HKCU\Environment` ni ham qo'shadi, unga o'quvchi `setx` bilan yoza oladi. Himoyalangan UI ga o'tsa:
// `DOTNET_STARTUP_HOOKS` va CLR profiler (`CORECLR_*`, `COMPlus_*`) o'quvchi kodini UI ichida ishlatadi (Electron'dagi
// `ELECTRON_RUN_AS_NODE` xavfi), `ProgramData` soxta profilga yo'naltiradi. Shuning uchun xavfli nomlar tashlanadi,
// katalog o'zgaruvchilari Known Folders'dan, `Path`/`PATHEXT`/`ComSpec` esa tizim blokidan (tokensiz) majburan qo'yiladi.
internal static class EnvironmentFilter
{
    // Harf kattaligidan qat'i nazar. `DOTNET_`, `COMPlus_`, `COREHOST_`, `CORECLR_`, `CORE_LIBRARIES`: .NET xosti va runtime
    // sozlamalari; `WEBVIEW2_`: brauzer komponentiga argument va boshqa binar.
    private static readonly string[] DroppedPrefixes =
        ["ELECTRON_", "NODE_", "NETSCHOOL_", "NPM_CONFIG_", "CHROME_", "OPENSSL_", "DOTNET_", "COMPLUS_", "COREHOST_", "CORECLR_", "CORE_LIBRARIES", "WEBVIEW2_"];
    private static readonly string[] DroppedNames = ["SSLKEYLOGFILE", "__COMPAT_LAYER"];
    private static readonly string[] SystemNames = ["Path", "PATHEXT", "ComSpec"];

    // Natija nom bo'yicha katta-kichik harfsiz tartiblangan (CreateProcess bloki shuni talab qiladi), har nom bir marta.
    // Bo'sh majburiy qiymat o'zgaruvchini butunlay olib tashlaydi (foydalanuvchi qiymati ham qolmaydi).
    public static IReadOnlyDictionary<string, string> ForStudentUi(
        IReadOnlyDictionary<string, string> userBlock, IReadOnlyDictionary<string, string> systemBlock, IReadOnlyDictionary<string, string> knownFolders)
    {
        var forced = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, value) in knownFolders) forced[name] = value;
        foreach (var name in SystemNames) forced[name] = Lookup(systemBlock, name) ?? "";

        var result = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, value) in userBlock)
            if (!Dropped(name) && !forced.ContainsKey(name)) result.TryAdd(name, value);
        foreach (var (name, value) in forced)
            if (value.Length > 0) result.TryAdd(name, value);
        return result;
    }

    private static bool Dropped(string name) =>
        DroppedPrefixes.Any(p => name.StartsWith(p, StringComparison.OrdinalIgnoreCase)) ||
        DroppedNames.Any(n => name.Equals(n, StringComparison.OrdinalIgnoreCase));

    private static string? Lookup(IReadOnlyDictionary<string, string> vars, string name) =>
        vars.FirstOrDefault(p => p.Key.Equals(name, StringComparison.OrdinalIgnoreCase)).Value;

    // `NOM=QIYMAT\0...\0\0` blokini o'qiydi. Yashirin `=C:=C:\` satrlarida nom `=` bilan boshlanadi, shuning uchun `=`
    // birinchi belgidan keyin qidiriladi; `=`siz satr tashlanadi, takroriy nomdan birinchisi qoladi. Bo'sh satr blok oxiri.
    public static IReadOnlyDictionary<string, string> ParseBlock(string block)
    {
        var vars = new OrderedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in block.Split('\0'))
        {
            if (entry.Length == 0) break;
            var eq = entry.IndexOf('=', 1);
            if (eq > 0) vars.TryAdd(entry[..eq], entry[(eq + 1)..]);
        }
        return vars;
    }

    // Har satrdan keyin NUL, oxirida qo'shimcha NUL. Bo'sh ro'yxat — ikki NUL.
    public static string Serialize(IReadOnlyDictionary<string, string> vars) =>
        vars.Count == 0 ? "\0\0" : string.Concat(vars.Select(p => $"{p.Key}={p.Value}\0")) + "\0";
}
