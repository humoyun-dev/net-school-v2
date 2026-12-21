using System.Globalization;
using System.Text.Json;

namespace NetSchool.Client;

public sealed partial class ClassroomClient
{
    // after != null va waitSeconds > 0: hub yangi hodisa kelguncha (25 s gacha) kutadi (long-poll).
    public async Task<RoomEventsPage> GetRoomEventsAsync(Guid roomId, string? after, int waitSeconds,
        CancellationToken cancellation = default)
    {
        if (roomId == Guid.Empty) throw new ArgumentException("Xona identifikatori kerak.", nameof(roomId));
        if (waitSeconds is < 0 or > 25) throw new ArgumentOutOfRangeException(nameof(waitSeconds), "Kutish 0–25 soniya bo‘lishi kerak.");
        if (waitSeconds > 0 && after == null)
            throw new ArgumentException("Kutish uchun hodisalar kursori kerak.", nameof(after));
        var path = $"/api/v1/events?roomId={roomId:D}";
        if (after != null)
        {
            if (after.Length is < 1 or > 18 || !after.All(char.IsAsciiDigit))
                throw new ArgumentException("Hodisalar kursori raqamlardan iborat bo‘lishi kerak.", nameof(after));
            path += $"&after={after}";
            if (waitSeconds > 0) path += $"&wait={waitSeconds}";
        }
        var page = await ReadAsync(path, RoomEventsJson.Default.RoomEventsPage, cancellation);
        if (page.Resync != (page.Snapshot != null))
            throw new InvalidDataException("Xona hodisalari va to‘liq holat mos kelmadi.");
        if (page.Snapshot is { } snapshot) ValidateSnapshot(roomId, snapshot);
        return page;
    }
}

// Veb-panelning lesson-state.ts mantig‘i: snapshot holatni to‘liq almashtiradi, seq <= oxirgi seq qayta qo‘llanmaydi.
// Cursor == null: holat yaroqsiz, keyingi so‘rov kursorsiz (to‘liq qayta yuklash) bo‘lishi kerak.
public sealed class RoomLiveState
{
    private static readonly string[] Statuses = ["pending", "sent", "acknowledged", "succeeded", "failed", "expired", "cancelled"];
    private readonly Dictionary<Guid, ClassroomCommand> commands = [];
    private readonly Dictionary<Guid, ClassroomHelpRequest> help = [];
    private readonly List<Guid> missing = [];
    private long lastSeq;

    public string? Cursor { get; private set; }
    public Lesson? Lesson { get; private set; }
    public IReadOnlyCollection<ClassroomCommand> Commands => commands.Values;
    public IReadOnlyCollection<ClassroomHelpRequest> HelpRequests => help.Values;
    // Voqeada faqat id keldi yoki nishon `failed` bo‘ldi (sabab voqeada yo‘q): GET /commands/:id bilan to‘ldiriladi.
    public IReadOnlyList<Guid> MissingCommands => missing;

    public void Apply(RoomEventsPage page)
    {
        if (page.Resync)
        {
            var snapshot = page.Snapshot ?? throw new InvalidDataException("Xona hodisalari va to‘liq holat mos kelmadi.");
            Clear();
            Lesson = snapshot.Lesson;
            foreach (var command in snapshot.Commands) commands[command.Id] = Normalize(command);
            foreach (var request in snapshot.HelpRequests.Where(r => r.ClearedAt == null)) help[request.Id] = request;
            lastSeq = Seq(page.Cursor);
        }
        foreach (var e in page.Events)
        {
            var seq = Seq(e.Seq);
            if (seq <= lastSeq) continue;
            lastSeq = seq;
            if (e.Type == "lesson.started")
            {
                // Yangi darsning holati keyingi snapshotdan olinadi.
                if (Lesson?.Id != e.LessonId || Lesson?.Status != "active")
                {
                    Clear();
                    Cursor = null;
                    return;
                }
                continue;
            }
            if (Lesson is not { Status: "active" } lesson || (e.LessonId != null && e.LessonId != lesson.Id)) continue;
            switch (e.Type)
            {
                case "lesson.ended":
                    Clear();
                    lastSeq = seq;
                    Lesson = lesson with { Status = "ended", EndedAt = e.At };
                    break;
                case "command.created":
                    if (Id(e, "commandId") is { } created && !commands.ContainsKey(created) && !missing.Contains(created))
                        missing.Add(created);
                    break;
                case "command.target_updated":
                    if (Id(e, "commandId") is { } id && commands.TryGetValue(id, out var command) &&
                        Id(e, "deviceId") is { } device && Text(e, "status") is { } status)
                    {
                        var targets = command.Targets.Select(t => t.DeviceId == device ? t with { Status = status, UpdatedAt = e.At } : t).ToArray();
                        commands[id] = Normalize(command with { Targets = targets });
                        if (status == "failed" && !missing.Contains(id)) missing.Add(id);
                    }
                    break;
                case "help_request.raised":
                    if (Id(e, "helpRequestId") is { } raised && Id(e, "deviceId") is { } raisedBy)
                        help[raised] = new(raised, lesson.Id, raisedBy, e.At, null, null);
                    break;
                case "help_request.cleared":
                    if (Id(e, "helpRequestId") is { } cleared) help.Remove(cleared);
                    break;
            }
        }
        Cursor = page.Cursor;
    }

    // GET /commands/:id javobi: to‘liq buyruq (summary qayta hisoblanadi).
    public void Apply(ClassroomCommand command)
    {
        commands[command.Id] = Normalize(command);
        missing.Remove(command.Id);
    }

    // Hub buyruqni bermadi (masalan, o‘chirilgan): navbatdan olinadi.
    public void Forget(Guid commandId) => missing.Remove(commandId);

    private void Clear()
    {
        Lesson = null;
        lastSeq = 0;
        commands.Clear();
        help.Clear();
        missing.Clear();
    }

    private static ClassroomCommand Normalize(ClassroomCommand command)
    {
        var summary = Statuses.ToDictionary(s => s, _ => 0);
        foreach (var target in command.Targets) summary[target.Status] = summary.GetValueOrDefault(target.Status) + 1;
        return command with { Summary = summary };
    }

    private static long Seq(string text) =>
        long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value :
        throw new InvalidDataException("Hodisa raqami noto‘g‘ri.");

    private static string? Text(RoomEvent e, string key) =>
        e.Data.TryGetValue(key, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static Guid? Id(RoomEvent e, string key) => Guid.TryParse(Text(e, key), out var id) ? id : null;
}
