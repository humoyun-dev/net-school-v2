using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace NetSchool.Client;

public sealed record CommandTarget(Guid DeviceId, string Status, string? Reason, DateTimeOffset UpdatedAt);
public sealed record ClassroomCommand(Guid Id, Guid LessonId, string Type, string Sequence, DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt, CommandTarget[] Targets, Dictionary<string, int> Summary);
public sealed record RoomEvent(string Seq, string Type, DateTimeOffset At, Guid? LessonId, Dictionary<string, JsonElement> Data);
public sealed record RoomSnapshot(Lesson? Lesson, ClassroomCommand[] Commands, JsonElement[] RemoteSessions, ClassroomHelpRequest[] HelpRequests);
public sealed record RoomEventsPage(string Cursor, bool Resync, RoomEvent[] Events,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] RoomSnapshot? Snapshot = null);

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

        return await IssueAsync(lessonId, "message.show", new JsonObject { ["text"] = text }, null, requestId, cancellation);
    }

    public async Task<ClassroomCommand> GetCommandAsync(Guid commandId, CancellationToken cancellation = default)
    {
        var command = await ReadAsync($"/api/v1/commands/{commandId:D}", ClassroomJson.Default.ClassroomCommand, cancellation);
        if (command.Id != commandId)
            throw new InvalidDataException("Buyruq identifikatori so‘rovga mos kelmadi.");
        return command;
    }

    public Task<RoomEventsPage> GetRoomEventsAsync(Guid roomId, string? after = null, CancellationToken cancellation = default) =>
        GetRoomEventsAsync(roomId, after, 0, cancellation);
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false, Converters = [typeof(RoomTimestampConverter)])]
[JsonSerializable(typeof(RoomEventsPage))]
internal partial class RoomEventsJson : JsonSerializerContext;
