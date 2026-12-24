using System.Diagnostics;
using System.Net;
using System.Globalization;
using System.Numerics;
using NetSchool.Client;

namespace NetSchool.Teacher;

// Buyruq natijalarining matni (uz/ru/en, veb-panelning target.* kalitlari bilan bir xil ma’no) va ro‘yxat satrlari.
internal sealed record DeviceRow(Guid DeviceId, string Name, string Companion, string Agent, string Result, string Lock);

internal static class CommandResults
{
    private const string None = "—";

    private static readonly Dictionary<string, Dictionary<string, string>> Texts = new()
    {
        ["uz"] = new()
        {
            ["pending"] = "Kutmoqda", ["sent"] = "Yuborildi", ["acknowledged"] = "Qabul qilindi", ["succeeded"] = "Bajarildi",
            ["failed"] = "Xato", ["expired"] = "Muddat o‘tdi", ["cancelled"] = "Bekor qilindi",
            ["unsupported"] = "qo‘llab-quvvatlanmaydi", ["permission_required"] = "ruxsat kerak", ["error"] = "xato",
            ["message.show"] = "Xabar", ["overlay.lock"] = "Bloklash", ["overlay.unlock"] = "Ochish", ["file.deliver"] = "Fayl"
        },
        ["ru"] = new()
        {
            ["pending"] = "В очереди", ["sent"] = "Отправлено", ["acknowledged"] = "Принято", ["succeeded"] = "Выполнено",
            ["failed"] = "Ошибка", ["expired"] = "Истёк срок", ["cancelled"] = "Отменено",
            ["unsupported"] = "не поддерживается", ["permission_required"] = "нужно разрешение", ["error"] = "сбой",
            ["message.show"] = "Сообщение", ["overlay.lock"] = "Блокировка", ["overlay.unlock"] = "Разблокировка", ["file.deliver"] = "Файл"
        },
        ["en"] = new()
        {
            ["pending"] = "Queued", ["sent"] = "Sent", ["acknowledged"] = "Received", ["succeeded"] = "Done",
            ["failed"] = "Failed", ["expired"] = "Expired", ["cancelled"] = "Cancelled",
            ["unsupported"] = "unsupported", ["permission_required"] = "permission needed", ["error"] = "error",
            ["message.show"] = "Message", ["overlay.lock"] = "Lock", ["overlay.unlock"] = "Unlock", ["file.deliver"] = "File"
        }
    };

    // O‘qituvchi ilovasining asosiy tili uz. ru va en tizim tiliga ko‘ra tanlanadi.
    internal static string Language(string culture) => culture.Split('-')[0].ToLowerInvariant() is var code && Texts.ContainsKey(code) ? code : "uz";

    internal static string Language() => Language(CultureInfo.CurrentUICulture.Name);

    private static string Word(string lang, string key) => Texts[lang].GetValueOrDefault(key) ?? key;

    internal static string TypeText(string type, string lang) => Word(lang, type);

    internal static string StatusText(string status, string? reason, string lang)
    {
        var text = Word(lang, status);
        return status == "failed" && reason != null ? $"{text} ({Word(lang, reason)})" : text;
    }

    internal static string SummaryText(ClassroomCommand command, string lang)
    {
        var counts = command.Summary.Where(entry => entry.Value > 0).OrderBy(entry => Order(entry.Key))
            .Select(entry => $"{StatusText(entry.Key, null, lang)}: {entry.Value}");
        return string.Join(" · ", counts.Prepend(TypeText(command.Type, lang)));
    }

    private static readonly string[] StatusOrder = ["pending", "sent", "acknowledged", "succeeded", "failed", "expired", "cancelled"];
    private static int Order(string status) => Array.IndexOf(StatusOrder, status) is var i and >= 0 ? i : StatusOrder.Length;

    private static BigInteger Sequence(ClassroomCommand command) =>
        BigInteger.TryParse(command.Sequence, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value : BigInteger.MinusOne;

    // Har qurilma uchun unga tegishli eng yangi (sequence bo‘yicha) buyruq natijasi: «Bloklash: Bajarildi».
    internal static Dictionary<Guid, string> LatestPerDevice(IEnumerable<ClassroomCommand> commands, string lang,
        Func<ClassroomCommand, bool>? include = null)
    {
        var latest = new Dictionary<Guid, (BigInteger Sequence, string Text)>();
        foreach (var command in commands.Where(c => include?.Invoke(c) ?? true))
        {
            var sequence = Sequence(command);
            foreach (var target in command.Targets)
                if (!latest.TryGetValue(target.DeviceId, out var best) || sequence > best.Sequence)
                    latest[target.DeviceId] = (sequence, $"{TypeText(command.Type, lang)}: {StatusText(target.Status, target.Reason, lang)}");
        }
        return latest.ToDictionary(entry => entry.Key, entry => entry.Value.Text);
    }

    internal static DeviceRow[] Rows(IEnumerable<RosterRow> roster, IEnumerable<ClassroomCommand> commands, string lang)
    {
        var all = commands.ToArray();
        var latest = LatestPerDevice(all, lang);
        // Qulf holati keyingi xabar yoki fayl natijasi bilan yashirilmasin: eng yangi overlay buyrug‘i alohida.
        var overlay = LatestPerDevice(all, lang, c => c.Type.StartsWith("overlay.", StringComparison.Ordinal));
        return roster.Select(row => new DeviceRow(row.DeviceId, row.Name, row.Companion, row.Agent,
            latest.GetValueOrDefault(row.DeviceId) ?? None, overlay.GetValueOrDefault(row.DeviceId) ?? None)).ToArray();
    }

    // Tanlov bo‘sh: darsdagi barcha qurilmalar (null). Aks holda faqat shu darsga biriktirilgan qatorlar.
    internal static Guid[]? Targets(IReadOnlyCollection<Guid> selected, Lesson lesson)
    {
        if (selected.Count == 0) return null;
        if (selected.Count > ClassroomClient.MaxCommandTargets || selected.Any(id => !lesson.DeviceIds.Contains(id)))
            throw new ArgumentException("Tanlangan kompyuterlarning hammasi shu darsga biriktirilgan bo‘lishi va 200 tadan oshmasligi kerak.");
        return selected.ToArray();
    }
}

// Buyruq nishoni: o‘qituvchi tanlagan kompyuterlar. Dars yangilanganda saqlanadi. Bo‘sh tanlov butun sinf degani, shuning uchun u faqat
// o‘qituvchining o‘z harakati bilan bo‘shaydi: tanlanganlarning hammasi darsdan chiqib ketsa (`Lost`) keyingi buyruq yuborilmaydi.
internal sealed class RosterSelection
{
    private readonly HashSet<Guid> selected = [];
    internal int Count => selected.Count;
    internal bool Lost { get; private set; }

    internal bool Contains(Guid deviceId) => selected.Contains(deviceId);

    internal void Set(IEnumerable<Guid> deviceIds)
    {
        selected.Clear();
        selected.UnionWith(deviceIds);
        Lost = false;
    }

    internal void Keep(IEnumerable<Guid> present)
    {
        if (selected.Count == 0) return;
        selected.IntersectWith(present);
        Lost = selected.Count == 0;
    }

    internal Guid[]? Targets(Lesson lesson)
    {
        if (!Lost) return CommandResults.Targets(selected, lesson);
        Lost = false;
        throw new ArgumentException("Buyruq yuborilmadi: tanlangan kompyuterlar endi bu darsda yo‘q. Darsdagi barcha kompyuterlarga yuborish uchun yana bosing.");
    }
}

internal static class HubPanel
{
    // Panel (fayllar, miniaturalar, siyosat, masofaviy ekran, yozuvlar, taqdimot) tizim brauzerida ochiladi.
    internal static ProcessStartInfo StartInfo(Uri origin)
    {
        if (origin.Scheme != Uri.UriSchemeHttps || origin.UserInfo.Length != 0)
            throw new ArgumentException("Panel faqat https://server manzilida ochiladi.", nameof(origin));
        return new ProcessStartInfo(origin.GetLeftPart(UriPartial.Authority) + "/") { UseShellExecute = true };
    }
}

internal static class SharingBadge
{
    internal const string Base = "NetSchool · O‘qituvchi";
    internal const string Active = "Sinfga ulashilmoqda";

    internal static string Title(bool sharing) => sharing ? $"{Base} · {Active}" : Base;
}

// Bloklash/ochish uchun Idempotency-Key. Tarmoq xatosi, kutish vaqti yoki 5xx dan keyin natija noaniq: ayni niyat
// (dars, tur, matn, nishonlar to‘plami) ayni kalit bilan takrorlanadi. Muvaffaqiyat yoki 4xx dan keyin kalit yangilanadi.
internal sealed class OverlayKeys
{
    private (string Intent, Guid Key)? pending;

    internal Guid KeyFor(Guid lessonId, string type, string? message, Guid[]? targets)
    {
        var intent = $"{lessonId:N}|{type}|{message}|{string.Join(',', (targets ?? []).Order())}";
        if (pending is { } current && current.Intent == intent) return current.Key;
        var key = Guid.NewGuid();
        pending = (intent, key);
        return key;
    }

    // error == null: hub qabul qildi. Aniq rad (4xx, 408 dan boshqa) ham keyingi bosishni yangi niyat qiladi.
    internal void Settled(Exception? error)
    {
        if (error is null or HubRequestException { StatusCode: >= (HttpStatusCode)400 and < (HttpStatusCode)500 and not HttpStatusCode.RequestTimeout })
            pending = null;
    }

    internal bool HasPending => pending != null;

    internal void Clear() => pending = null;
}
