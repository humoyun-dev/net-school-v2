using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NetSchool.Client;

public sealed record CommandTarget(Guid DeviceId, string Status, string? Reason, DateTimeOffset UpdatedAt);
public sealed record ClassroomCommand(Guid Id, Guid LessonId, string Type, string Sequence, DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt, CommandTarget[] Targets, Dictionary<string, int> Summary);
public sealed record RoomEvent(string Seq, string Type, DateTimeOffset At, Guid? LessonId, Dictionary<string, JsonElement> Data);
public sealed record RoomSnapshot(Lesson? Lesson, ClassroomCommand[] Commands, JsonElement[] RemoteSessions, ClassroomHelpRequest[] HelpRequests);
public sealed record RoomEventsPage(string Cursor, bool Resync, RoomEvent[] Events,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] RoomSnapshot? Snapshot = null);

internal sealed record TextPayload(string Text);
internal sealed record MessageRequest(string Type, TextPayload Payload);

public sealed partial class ClassroomClient
{
    // Bir yuborishning tarmoq qayta urinishlari ayni requestId bilan keladi.
    public async Task<ClassroomCommand> SendMessageAsync(Guid lessonId, string text, Guid requestId,
        CancellationToken cancellation = default)
    {
        ArgumentNullException.ThrowIfNull(text);
        if (text.Length is < 1 or > 500)
            throw new ArgumentOutOfRangeException(nameof(text), "Xabar uzunligi 1–500 belgi bo‘lishi kerak.");
        if (requestId == Guid.Empty)
            throw new ArgumentException("Yuborish identifikatori kerak.", nameof(requestId));

        using var request = WriteRequest(HttpMethod.Post, $"/api/v1/lessons/{lessonId:D}/commands");
        request.Headers.Add("Idempotency-Key", requestId.ToString("D"));
        request.Content = JsonContent.Create(new MessageRequest("message.show", new(text)), ClassroomJson.Default.MessageRequest);
        using var response = await hub.SendAsync(request, cancellation);
        var command = await DecodeAsync(response, HttpStatusCode.Accepted, ClassroomJson.Default.ClassroomCommand, cancellation);
        if (command.LessonId != lessonId || command.Type != "message.show")
            throw new InvalidDataException("Hub qaytargan buyruq yuborilgan xabarga mos kelmadi.");
        return command;
    }

    public async Task<ClassroomCommand> GetCommandAsync(Guid commandId, CancellationToken cancellation = default)
    {
        var command = await ReadAsync($"/api/v1/commands/{commandId:D}", ClassroomJson.Default.ClassroomCommand, cancellation);
        if (command.Id != commandId)
            throw new InvalidDataException("Buyruq identifikatori so‘rovga mos kelmadi.");
        return command;
    }

    public async Task<RoomEventsPage> GetRoomEventsAsync(Guid roomId, string? after = null, CancellationToken cancellation = default)
    {
        if (roomId == Guid.Empty) throw new ArgumentException("Xona identifikatori kerak.", nameof(roomId));
        var path = $"/api/v1/events?roomId={roomId:D}";
        if (after != null)
        {
            if (after.Length is < 1 or > 18 || !after.All(char.IsAsciiDigit))
                throw new ArgumentException("Hodisalar kursori raqamlardan iborat bo‘lishi kerak.", nameof(after));
            path += $"&after={after}";
        }
        var page = await ReadAsync(path, RoomEventsJson.Default.RoomEventsPage, cancellation);
        if (page.Resync != (page.Snapshot != null))
            throw new InvalidDataException("Xona hodisalari va to‘liq holat mos kelmadi.");
        if (page.Snapshot is { } snapshot) ValidateSnapshot(roomId, snapshot);
        return page;
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false, Converters = [typeof(RoomTimestampConverter)])]
[JsonSerializable(typeof(RoomEventsPage))]
internal partial class RoomEventsJson : JsonSerializerContext;
