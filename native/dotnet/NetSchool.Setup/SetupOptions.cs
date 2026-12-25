using System.Text.Json;
using System.Text.RegularExpressions;

namespace NetSchool.Setup;

// Setup.exe argumentlari va sof qarorlari (DeviceCheck shu faylni havola orqali sinaydi). `--hub` berilsa — talaba uchun
// oynasiz bir qadamli o'rnatish: MSI, so'ng o'rnatilgan `NetSchool.Service.exe setup`.
internal sealed partial record SetupOptions(bool VerifyOnly, string? Hub, string? Token, string? Ca, bool Force, bool NoMeshAgent, bool Quiet)
{
    internal const string Usage = "Qo'llash: [--verify-only]\n" +
        "Talaba, bir qadamda: --hub <https-origin> [--token <token>] [--ca <pem-fayl>] [--force] [--no-meshagent] [--quiet]\n" +
        "  [--recordings C|D] videolar diski; [--replace-legacy] eski NetSchool (Go helper, Electron) ni olib tashlaydi.\n" +
        "  [--name <nom>] kompyuterning yangi nomi (15 belgigacha: lotin harfi, raqam, chiziqcha); Windows qayta yongach ishlaydi.\n" +
        "  token NETSCHOOL_ENROLL_TOKEN muhit o'zgaruvchisidan ham olinadi.\n" +
        "Chiqish: 0 tayyor, 1 bog'lash qo'lda, 2 foydalanish yoki administrator emas, 3 hub/TLS/tarmoq, 4 token rad etildi, " +
        "5 MeshAgent, 6 NetSchool o'rnatilmadi, 3010 qayta yuklash kerak.";

    internal const string SettingsFile = "netschool-sozlama.json";

    internal bool Unattended => Hub != null;
    // Videolar diski ("C" yoki "D"); null — xizmat o'zi tanlaydi.
    internal string? Recordings { get; init; }
    internal bool ReplaceLegacy { get; init; }
    // Kompyuterning yangi nomi; null — hozirgisi qoladi.
    internal string? Name { get; init; }

    // Windows (NetBIOS) qoidasi: 15 belgigacha, chiziqcha chetda emas, faqat raqamdan iborat emas.
    [GeneratedRegex(@"^(?![0-9]+\z)[A-Za-z0-9]([A-Za-z0-9-]{0,13}[A-Za-z0-9])?\z")]
    private static partial Regex NameShape();
    internal static bool ValidName(string name) => NameShape().IsMatch(name);

    internal static bool SameHub(string? a, string b) => b.Length > 0 && string.Equals(a?.TrimEnd('/'), b.TrimEnd('/'), StringComparison.OrdinalIgnoreCase);

    // Panel bergan sozlama fayli (Setup.exe yonida): oyna maydonlarini to'ldiradi. Yo'q yoki buzuq bo'lsa null — qo'lda yoziladi.
    internal static (string? Hub, string? Token)? ReadSettings(string path)
    {
        try
        {
            using var json = JsonDocument.Parse(File.ReadAllText(path));
            string? Text(string name) => json.RootElement.TryGetProperty(name, out var value) ? value.GetString() : null;
            return (Text("hub"), Text("token"));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { return null; }
    }

    // Oynadagi yakuniy gap; tafsiloti ustidagi qatorlarda.
    internal static string Outcome(int code) => code switch
    {
        0 => "Tayyor. Kompyuter hubga ulandi.",
        3010 => "Deyarli tayyor. Endi «Hozir qayta yoqish» ni bosing, qolgani o‘zi tugaydi. Oddiy o‘chirib yoqish yetmaydi.",
        1 => "NetSchool o‘rnatildi va hubga ulandi. Masofadan boshqarish hali bog‘lanmadi: kompyuter buni o‘zi davom ettiradi. Bir soatda ham bog‘lanmasa, panelda qo‘lda bog‘lang.",
        2 => "Kod yoki administrator huquqi yetishmadi.",
        3 => "Hubga ulanib bo‘lmadi. Manzil va tarmoqni tekshirib, qayta urining.",
        4 => "Hub bu kodni yoki kompyuterni qabul qilmadi. Panelda yangi kod oling.",
        5 => "NetSchool ishlayapti. Masofadan boshqarish dasturi (MeshAgent) hali o‘rnatilmadi: kompyuter uni o‘zi qayta o‘rnatib ko‘radi.",
        _ => "O‘rnatish yakunlanmadi. Sababi yuqoridagi qatorlarda.",
    };

    // null: noto'g'ri foydalanish. Argument qiymatlari hech qachon chiqarilmaydi (token bo'lishi mumkin).
    internal static SetupOptions? Parse(string[] args, string? environmentToken, bool student)
    {
        if (args.Length == 0) return new(false, null, null, null, false, false, false);
        if (args is ["--verify-only"]) return new(true, null, null, null, false, false, false);
        if (!student) return null;
        string? hub = null, token = null, ca = null;
        string? recordings = null, name = null;
        bool force = false, noMeshAgent = false, quiet = false, replace = false;
        for (var i = 0; i < args.Length; i++)
        {
            var value = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal) ? args[i + 1] : null;
            if (args[i] == "--force") force = true;
            else if (args[i] == "--no-meshagent") noMeshAgent = true;
            else if (args[i] == "--quiet") quiet = true;
            else if (args[i] == "--replace-legacy") replace = true;
            else if (value == null) return null;
            else if (args[i] == "--hub") (hub, i) = (value, i + 1);
            else if (args[i] == "--token") (token, i) = (value, i + 1);
            else if (args[i] == "--ca") (ca, i) = (value, i + 1);
            else if (args[i] == "--recordings" && value is "C" or "D") (recordings, i) = (value, i + 1);
            else if (args[i] == "--name" && ValidName(value)) (name, i) = (value, i + 1);
            else return null;
        }
        if (hub == null || !hub.StartsWith("https://", StringComparison.Ordinal)) return null;
        // cmd.exe `set X=... &&` qiymat oxiriga bo'sh joy qo'shadi.
        token = (token ?? environmentToken)?.Trim();
        return new(false, hub, string.IsNullOrEmpty(token) ? null : token, ca, force, noMeshAgent, quiet) { Recordings = recordings, ReplaceLegacy = replace, Name = name };
    }

    // Token argv'da emas: stdin'ga bitta qator.
    internal (string[] Arguments, string? Stdin) ServiceCommand(string? ca)
    {
        List<string> arguments = ["setup", "--hub", Hub!];
        if (Token != null) arguments.Add("--token-stdin");
        if (ca != null) arguments.AddRange(["--ca", ca]);
        if (Force) arguments.Add("--force");
        if (NoMeshAgent) arguments.Add("--no-meshagent");
        if (Quiet) arguments.Add("--quiet");
        if (Recordings != null) arguments.AddRange(["--recordings", Recordings]);
        if (ReplaceLegacy) arguments.Add("--replace-legacy");
        if (Name != null) arguments.AddRange(["--name", Name]);
        return ([.. arguments], Token);
    }

    // Administrator terminali yoki GPO `System32` da ishga tushadi: nisbiy `--ca` avval Setup.exe turgan papkadan olinadi,
    // joriy papka faqat zaxira (o'quvchi yoza oladigan papkadagi qo'yilgan fayl ishonchli ildizga aylanmasin). null — topilmadi.
    internal static string? ResolveCa(string ca, string setupDirectory, Func<string, bool> exists)
    {
        string[] candidates = Path.IsPathFullyQualified(ca) ? [ca] : [Path.GetFullPath(Path.Combine(setupDirectory, ca)), Path.GetFullPath(ca)];
        return candidates.FirstOrDefault(exists);
    }

    // Ro'yxatdan o'tgan kompyuterda profil katalogini faqat SYSTEM va administratorlar o'qiydi: huquqsiz Setup sog'lom profilni ham tasdiqlay
    // olmaydi, shuning uchun aybni profilga qo'ymaydi.
    internal static string ProfileBlocked(bool administrator) => administrator
        ? "Mavjud Companion profilini tasdiqlab bo‘lmadi. Administrator tekshirishi kerak."
        : "Setup administrator huquqisiz ishga tushirilgan, bu kompyuterdagi NetSchool profilini faqat administrator o‘qiy oladi. " +
          "Setup faylini o‘ng tugma bilan bosib, «Administrator sifatida ishga tushirish» (Run as administrator) ni tanlang.";

    // MSI 3010 (qayta yuklash kerak) faqat qolgan hammasi muvaffaqiyatli bo'lsa ko'rsatiladi.
    internal static int ExitCode(int msi, int setup) => setup == 0 && msi == 3010 ? 3010 : setup;

    // MSI qaydi (LocalService, qo'lda) yoki setup sozlagandan keyingisi (SYSTEM, avtomatik); boshqasi begona.
    internal static bool ServiceRegistrationValid(uint type, uint start, string? account, string? command, string executable)
    {
        bool Is(string name) => string.Equals(account, name, StringComparison.OrdinalIgnoreCase);
        return type == 0x10 &&
            (start == 3 && (Is(@"NT AUTHORITY\LocalService") || Is(@"NT AUTHORITY\LOCAL SERVICE")) || start == 2 && Is("LocalSystem")) &&
            string.Equals(command, $"\"{executable}\" --student-service", StringComparison.OrdinalIgnoreCase);
    }
}
