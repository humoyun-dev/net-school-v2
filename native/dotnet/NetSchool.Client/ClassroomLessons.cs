using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;

namespace NetSchool.Client;

internal sealed record StartLessonRequest(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? DurationMinutes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Title);
internal sealed record EndLessonRequest;

public sealed partial class ClassroomClient
{
    public async Task<Lesson> StartLessonAsync(Guid roomId, string? title, int? durationMinutes, Guid requestId,
        CancellationToken cancellation = default)
    {
        if (roomId == Guid.Empty) throw new ArgumentException("Xona identifikatori kerak.", nameof(roomId));
        if (durationMinutes is < 5 or > 480)
            throw new ArgumentOutOfRangeException(nameof(durationMinutes), "Dars 5–480 daqiqa davom etishi mumkin.");
        // v1 sarlavhani JavaScript trim() bilan qirqadi. Bo‘sh maydon so‘rovga kiritilmaydi.
        const string trimChars = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
        if (title != null) title = title.AsSpan().Trim(trimChars).ToString();
        if (title is { Length: > 100 })
            throw new ArgumentOutOfRangeException(nameof(title), "Dars sarlavhasi 100 belgidan oshmasligi kerak.");
        if (title == "") title = null;

        var lesson = await PostLessonAsync($"/api/v1/rooms/{roomId:D}/lessons", requestId,
            new StartLessonRequest(durationMinutes, title), ClassroomJson.Default.StartLessonRequest,
            HttpStatusCode.Created, cancellation);
        if (lesson.RoomId != roomId || lesson.Status != "active" || lesson.EndedAt != null || lesson.EndReason != null)
            throw new InvalidDataException("Hub tanlangan xona uchun faol darsni qaytarmadi.");
        if (lesson.Title != title || (durationMinutes is int minutes &&
            lesson.ScheduledEndAt - lesson.StartedAt != TimeSpan.FromMinutes(minutes)))
            throw new InvalidDataException("Hub qaytargan dars sarlavhasi yoki davomiyligi so‘rovga mos kelmadi.");
        return lesson;
    }

    public async Task<Lesson> EndLessonAsync(Guid lessonId, Guid requestId, CancellationToken cancellation = default)
    {
        if (lessonId == Guid.Empty) throw new ArgumentException("Dars identifikatori kerak.", nameof(lessonId));
        var lesson = await PostLessonAsync($"/api/v1/lessons/{lessonId:D}/end", requestId, new EndLessonRequest(),
            ClassroomJson.Default.EndLessonRequest, HttpStatusCode.OK, cancellation);
        if (lesson.Id != lessonId || lesson.Status != "ended" || lesson.EndedAt == null || lesson.EndReason is not ("teacher" or "admin"))
            throw new InvalidDataException("Hub so‘ralgan dars yopilganini tasdiqlamadi.");
        return lesson;
    }

    private async Task<Lesson> PostLessonAsync<T>(string path, Guid requestId, T body, JsonTypeInfo<T> bodyType,
        HttpStatusCode expected, CancellationToken cancellation)
    {
        if (requestId == Guid.Empty) throw new ArgumentException("So‘rov identifikatori kerak.", nameof(requestId));
        using var request = WriteRequest(HttpMethod.Post, path);
        request.Headers.Add("Idempotency-Key", requestId.ToString("D"));
        request.Content = JsonContent.Create(body, bodyType);
        using var response = await hub.SendAsync(request, cancellation);
        var lesson = await DecodeAsync(response, expected, ClassroomJson.Default.Lesson, cancellation);
        if (lesson.Id == Guid.Empty || lesson.SiteId == Guid.Empty || lesson.RoomId == Guid.Empty ||
            lesson.TeacherUserId == Guid.Empty || lesson.DeviceIds.Contains(Guid.Empty) || lesson.ScheduledEndAt <= lesson.StartedAt)
            throw new InvalidDataException("Hub qaytargan dars identifikatorlari yoki vaqti yaroqsiz.");
        return lesson;
    }
}
