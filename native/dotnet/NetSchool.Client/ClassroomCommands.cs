using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace NetSchool.Client;

// v1 `POST /lessons/:id/commands` tanasi. Nishonsiz so‘rov darsdagi barcha qurilmalarga boradi.
internal sealed record IssueRequest(string Type, JsonObject Payload,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Guid[]? TargetDeviceIds);

public sealed partial class ClassroomClient
{
    public const int MaxLockMessage = 200;
    public const int MaxCommandTargets = 200;

    // targetDeviceIds == null: darsdagi barcha qurilmalar. Har bosish o‘z requestId si bilan keladi.
    public Task<ClassroomCommand> LockAsync(Guid lessonId, string? message, Guid[]? targetDeviceIds, Guid requestId,
        CancellationToken cancellation = default)
    {
        var payload = new JsonObject();
        // Bo‘sh matn so‘rovga kiritilmaydi (veb-panel ham shunday qiladi).
        var text = message?.AsSpan().Trim(JsTrim).ToString();
        if (text is { Length: > MaxLockMessage })
            throw new ArgumentOutOfRangeException(nameof(message), "Bloklash matni 200 belgidan oshmasligi kerak.");
        if (!string.IsNullOrEmpty(text)) payload["message"] = text;
        return IssueAsync(lessonId, "overlay.lock", payload, targetDeviceIds, requestId, cancellation);
    }

    public Task<ClassroomCommand> UnlockAsync(Guid lessonId, Guid[]? targetDeviceIds, Guid requestId,
        CancellationToken cancellation = default) =>
        IssueAsync(lessonId, "overlay.unlock", new JsonObject(), targetDeviceIds, requestId, cancellation);

    private async Task<ClassroomCommand> IssueAsync(Guid lessonId, string type, JsonObject payload, Guid[]? targets,
        Guid requestId, CancellationToken cancellation)
    {
        if (lessonId == Guid.Empty) throw new ArgumentException("Dars identifikatori kerak.", nameof(lessonId));
        if (requestId == Guid.Empty) throw new ArgumentException("Yuborish identifikatori kerak.", nameof(requestId));
        if (targets != null && (targets.Length is < 1 or > MaxCommandTargets || targets.Contains(Guid.Empty) ||
                targets.Distinct().Count() != targets.Length))
            throw new ArgumentException("Nishon qurilmalar 1–200 ta, bo‘sh bo‘lmagan va takrorsiz bo‘lishi kerak.", nameof(targets));

        using var request = WriteRequest(HttpMethod.Post, $"/api/v1/lessons/{lessonId:D}/commands");
        request.Headers.Add("Idempotency-Key", requestId.ToString("D"));
        request.Content = JsonContent.Create(new IssueRequest(type, payload, targets), ClassroomJson.Default.IssueRequest);
        using var response = await hub.SendAsync(request, cancellation);
        var command = await DecodeAsync(response, HttpStatusCode.Accepted, ClassroomJson.Default.ClassroomCommand, cancellation);
        if (command.LessonId != lessonId || command.Type != type)
            throw new InvalidDataException("Hub qaytargan buyruq yuborilgan buyruqqa mos kelmadi.");
        // Tanlangan qatorlarga yuborilgan buyruq boshqa qurilmaga tegmasligi kerak.
        if (targets != null && !command.Targets.Select(t => t.DeviceId).ToHashSet().SetEquals(targets))
            throw new InvalidDataException("Hub buyruq nishonlari tanlangan qurilmalarga mos kelmadi.");
        return command;
    }
}
