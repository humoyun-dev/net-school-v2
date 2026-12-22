using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;

namespace NetSchool.Client;

public sealed record SessionUser(Guid Id, string Username, string DisplayName, bool MustChangePassword);
public sealed record Assignment(string Role, Guid? SiteId);
public sealed record SessionProfile(SessionUser User, Guid OrganizationId, Assignment[] Assignments, Guid[] RoomIds);

public sealed record Lesson(Guid Id, Guid SiteId, Guid RoomId, Guid TeacherUserId, string? Title, string Status,
    DateTimeOffset StartedAt, DateTimeOffset ScheduledEndAt, DateTimeOffset? EndedAt, string? EndReason, Guid[] DeviceIds);

internal sealed record ActiveLessonResponse(Lesson? Lesson);
internal sealed record ErrorDetail(string Code, string Message, string? CorrelationId = null, string? Reason = null);
internal sealed record ErrorResponse(ErrorDetail Error);

public sealed class HubRequestException(HttpStatusCode status, string code, string message, string? correlationId,
    string? reason) : HttpRequestException(message, null, status)
{
    public string Code { get; } = code;
    public string? CorrelationId { get; } = correlationId;
    public string? Reason { get; } = reason;
}

public sealed partial class ClassroomClient
{
    // JavaScript trim() olib tashlaydigan belgilar: v1 matnlarni shu bilan qirqadi.
    internal const string JsTrim = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

    private readonly HttpClient hub;

    public ClassroomClient(HttpClient hub)
    {
        if (hub.BaseAddress?.Scheme != Uri.UriSchemeHttps)
            throw new ArgumentException("Hub uchun HTTPS manzili kerak.", nameof(hub));
        this.hub = hub;
    }

    public Task<SessionProfile> GetSessionAsync(CancellationToken cancellation = default) =>
        ReadAsync("/api/v1/me", ClassroomJson.Default.SessionProfile, cancellation);

    public async Task<Lesson?> GetActiveLessonAsync(Guid roomId, CancellationToken cancellation = default)
    {
        var result = await ReadAsync($"/api/v1/rooms/{roomId:D}/lessons/active",
            ClassroomJson.Default.ActiveLessonResponse, cancellation);
        if (result.Lesson is { } lesson &&
            (lesson.RoomId != roomId || lesson.Status != "active" || lesson.EndedAt != null || lesson.EndReason != null))
            throw new InvalidDataException("Faol dars tanlangan xonaga yoki dars holatiga mos kelmadi.");
        return result.Lesson;
    }

    private async Task<T> ReadAsync<T>(string path, JsonTypeInfo<T> type, CancellationToken cancellation)
        where T : class
    {
        using var response = await hub.GetAsync(path, cancellation);
        return await DecodeAsync(response, HttpStatusCode.OK, type, cancellation);
    }

    private static async Task<T> DecodeAsync<T>(HttpResponseMessage response, HttpStatusCode expected, JsonTypeInfo<T> type,
        CancellationToken cancellation) where T : class
    {
        await ExpectStatusAsync(response, expected, cancellation);
        RequireJson(response);
        return await response.Content.ReadFromJsonAsync(type, cancellation)
            ?? throw new JsonException("Hub javobi bo‘sh.");
    }

    private HttpRequestMessage WriteRequest(HttpMethod method, string path)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Add("Origin", hub.BaseAddress!.GetLeftPart(UriPartial.Authority));
        return request;
    }

    private static void RequireJson(HttpResponseMessage response)
    {
        if (!string.Equals(response.Content.Headers.ContentType?.MediaType, "application/json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Hub javobi JSON bo‘lishi kerak.");
    }

    private static async Task ExpectStatusAsync(HttpResponseMessage response, HttpStatusCode expected, CancellationToken cancellation)
    {
        if (response.StatusCode == expected) return;
        if (response.IsSuccessStatusCode)
            throw new InvalidDataException("Hub kutilmagan HTTP holatini qaytardi.");

        RequireJson(response);
        var error = (await response.Content.ReadFromJsonAsync(ClassroomJson.Default.ErrorResponse, cancellation))?.Error
            ?? throw new JsonException("Hub xato tafsilotlarini qaytarmadi.");
        throw new HubRequestException(response.StatusCode, error.Code, error.Message, error.CorrelationId, error.Reason);
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true)]
[JsonSerializable(typeof(SessionProfile))]
[JsonSerializable(typeof(ActiveLessonResponse))]
[JsonSerializable(typeof(StartLessonRequest))]
[JsonSerializable(typeof(EndLessonRequest))]
[JsonSerializable(typeof(ErrorResponse))]
[JsonSerializable(typeof(IssueRequest))]
[JsonSerializable(typeof(ClassroomCommand))]
[JsonSerializable(typeof(TeacherShow))]
[JsonSerializable(typeof(MediaAvailability))]
internal partial class ClassroomJson : JsonSerializerContext;
