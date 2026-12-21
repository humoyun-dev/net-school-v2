using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NetSchool.Client;

public sealed record ClassroomHelpRequest(Guid Id, Guid LessonId, Guid DeviceId, DateTimeOffset RaisedAt,
    DateTimeOffset? ClearedAt, string? ClearReason);

// v1 vaqt mintaqasini talab qiladi. DateTimeOffset mintaqasiz satrga kompyuterning mahalliy mintaqasini qo‘yadi.
internal sealed class RoomTimestampConverter : JsonConverter<DateTimeOffset>
{
    public override DateTimeOffset Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
    {
        var text = reader.GetString();
        if (text == null || !(text.EndsWith('Z') || (text.Length >= 6 && text[^6] is '+' or '-' && text[^3] == ':')) ||
            !reader.TryGetDateTimeOffset(out var value))
            throw new JsonException("Xona hodisasi vaqtida sana, soat va vaqt mintaqasi bo‘lishi kerak.");
        return value;
    }

    public override void Write(Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value);
}

public sealed partial class ClassroomClient
{
    public async Task ClearHelpRequestAsync(Guid id, CancellationToken cancellation = default)
    {
        if (id == Guid.Empty) throw new ArgumentException("Yordam so‘rovi identifikatori kerak.", nameof(id));
        using var request = WriteRequest(HttpMethod.Delete, $"/api/v1/help-requests/{id:D}");
        using var response = await hub.SendAsync(request, cancellation);
        await ExpectStatusAsync(response, HttpStatusCode.NoContent, cancellation);
    }

    private static void ValidateSnapshot(Guid roomId, RoomSnapshot snapshot)
    {
        if (snapshot.Lesson is not { } lesson)
        {
            if (snapshot.HelpRequests.Length != 0)
                throw new InvalidDataException("Darssiz xonada ochiq yordam so‘rovi bo‘lishi mumkin emas.");
            return;
        }
        if (lesson.RoomId != roomId || lesson.Id == Guid.Empty || lesson.SiteId == Guid.Empty ||
            lesson.TeacherUserId == Guid.Empty || lesson.Status != "active" || lesson.EndedAt != null || lesson.EndReason != null)
            throw new InvalidDataException("Xona holatidagi dars tanlangan xonaga yoki faol darsga mos kelmadi.");

        // v1 darsdan chiqqan qurilmani ham ro‘yxatda saqlaydi. Hub chiqish vaqtida uning so‘rovini yopadi.
        var members = lesson.DeviceIds.ToHashSet();
        if (members.Contains(Guid.Empty) || members.Count != lesson.DeviceIds.Length)
            throw new InvalidDataException("Dars qurilmalari orasida bo‘sh yoki takroriy identifikator bor.");
        var ids = new HashSet<Guid>();
        foreach (var help in snapshot.HelpRequests)
        {
            // Bitta qurilmada ayni dars uchun faqat bitta ochiq so‘rov bo‘ladi.
            if (help == null || help.LessonId != lesson.Id || help.ClearedAt != null || help.ClearReason != null ||
                help.Id == Guid.Empty || !ids.Add(help.Id) || !members.Remove(help.DeviceId))
                throw new InvalidDataException("Darsdagi ochiq yordam so‘rovlari ro‘yxati yaroqsiz.");
        }
    }
}
