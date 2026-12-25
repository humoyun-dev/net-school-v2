using System.Numerics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using NetSchool.Device.Helper;

namespace NetSchool.Device;

// Hub javoblari (`packages/contracts`). Noma'lum maydonlar e'tiborsiz: yangi hub eski qurilmani buzmaydi.
// `required` maydon yo'q bo'lsa javob `invalid_response` bo'ladi (HubClient), null-reference emas.
public sealed record HeartbeatResponse
{
    public required int HeartbeatIntervalSeconds { get; init; }
    public required HeartbeatLesson? Lesson { get; init; }
    // Darssiz, lekin admin kuzatayotgan qurilma uchun (eski hub yubormaydi, shartnomada ixtiyoriy).
    public ThumbnailDirective? Thumbnails { get; init; }
    // Darssiz doimiy (imtihon) yozuvi: hubda yoqilgan bo'lsa dars bo'lmasa ham ekran yoziladi (`captureMode: exam`).
    // Dars ijarasidan past: `lesson.recordingLease` bor bo'lsa darsli yozuv ustunlik qiladi. Eski hub yubormaydi.
    public RecordingLease? RecordingLease { get; init; }
    // Veb siyosati versiyasi (eski hub yubormaydi).
    public PolicyHint? Policy { get; init; }
}

public sealed record HeartbeatLesson
{
    public required Guid Id { get; init; }
    public required LessonOverlay Overlay { get; init; }
    public required HelpRequestInfo? HelpRequest { get; init; }
    // Faqat faol darsda; null yoki yo'q: miniatura so'ralmaydi.
    public ThumbnailDirective? Thumbnails { get; init; }
    // Faqat ruxsatli faol darsda va yozuvchi `?recording=visible-lesson` so'ragan bo'lsa. Yo'q: yozuv boshlanmaydi.
    public RecordingLease? RecordingLease { get; init; }
    // Joriy ko'rsatuv (xona) id'si; yo'q yoki null: ko'rsatuv yo'q. Qurilma `/device/show` dan ruxsat oladi (`ShowController`).
    public Guid? Show { get; init; }
}

public sealed record LessonOverlay
{
    public required bool Locked { get; init; }
    public required string? Sequence { get; init; }
    public required int LeaseSeconds { get; init; }
}

// `{ id, raisedAt }`: heartbeat'dagi ochiq so'rov va POST /device/help-request javobi (ortiqcha maydonlar tushiriladi).
public sealed record HelpRequestInfo
{
    public required Guid Id { get; init; }
    public required string RaisedAt { get; init; }
}

// `GET /device/show/status`: faqat faol dars va ko'rsatuv id'si (qurilma heartbeat vaqtini yangilamaydi).
public sealed record WatchStatusReply
{
    public required Guid LessonId { get; init; }
    public required Guid ShowId { get; init; }
}

// `GET /device/show[?showId=]`: ruxsat. `Role` matn: noma'lum qiymat `ShowController` da rad etiladi.
public sealed record ShowAccessReply
{
    public required string Url { get; init; }
    public required string Token { get; init; }
    public required string Role { get; init; }

    public override string ToString() => $"ShowAccessReply {Role}";
}

// Har element alohida tekshiriladi (DeviceCommand.TryParse): noma'lum turdagi bitta buyruq butun javobni buzmasin.
// `POST /device/recordings` javobi (qolgan maydonlar tushiriladi).
public sealed record DeclareRecordingReply
{
    public required Guid Id { get; init; }
}

// `POST /device/files` javobi (topshiriq e'loni).
public sealed record DeclareFileReply
{
    public required Guid Id { get; init; }
    public required string Status { get; init; }
}

// Navbatdagi topshiriq (`submissions/<id>/meta.json`).
public sealed record SubmissionMeta
{
    public required Guid LessonId { get; init; }
    public required string Owner { get; init; }
    public required string Name { get; init; }
    public required long Size { get; init; }
    public required string Sha256 { get; init; }
    public required long CreatedAt { get; init; }
}

// `result.json`: yakunlangan topshiriq, egasiga yetkazilguncha saqlanadi.
public sealed record SubmissionOutcome
{
    public required string Owner { get; init; }
    public required NoticeKind Kind { get; init; }
    public required string Name { get; init; }
}

public sealed record CommandsResponse
{
    public required List<JsonElement> Commands { get; init; }
}

// `{ status: acknowledged | succeeded }` yoki `{ status: failed, reason }`.
public sealed record ReceiptRequest(string Status, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reason = null);

// Diskdagi holat fayllari (`outcomes.json`, `overlay.json`). Kadrlar va rasm baytlari bu yerga yozilmaydi.
public sealed record OutcomeRecord
{
    public required Guid Id { get; init; }
    public required string Status { get; init; }
    public string? Reason { get; init; }
    public required long At { get; init; }
    public required bool Pending { get; init; }
    public required long Seq { get; init; }
}

// Hub yoqqan imtihon yozuvi (`%state%/exam-<qurilma>.json`): kompyuter hubsiz qayta yonsa ham davom etadi. `HubOffsetMs`: hub vaqti minus kompyuter soati,
// `SeenAt`: hub oxirgi marta tasdiqlagan payt (hub vaqti, ms).
public sealed record ExamHold
{
    public long? ExamAt { get; init; }
    public required int SegmentSeconds { get; init; }
    public required int Fps { get; init; }
    public required int MaxWidth { get; init; }
    public required int BitrateKbps { get; init; }
    public required int LeaseMs { get; init; }
    public required long HubOffsetMs { get; init; }
    public required long SeenAt { get; init; }
}

public sealed record OutcomesFile
{
    public required long Seq { get; init; }
    public required List<OutcomeRecord> Outcomes { get; init; }
}

public sealed record OverlayFile
{
    public required Guid LessonId { get; init; }
    public required bool Locked { get; init; }
    public required string? Sequence { get; init; }
    public required string? Message { get; init; }
    public required long BootTimeMs { get; init; }
    public required long DeadlineUptimeMs { get; init; }
}

[JsonSourceGenerationOptions(JsonSerializerDefaults.Web, RespectNullableAnnotations = true)]
[JsonSerializable(typeof(HeartbeatResponse))]
[JsonSerializable(typeof(HelperLockState))]
[JsonSerializable(typeof(CachedBaseline))]
[JsonSerializable(typeof(CommandsResponse))]
[JsonSerializable(typeof(WatchStatusReply))]
[JsonSerializable(typeof(ShowAccessReply))]
[JsonSerializable(typeof(DeclareRecordingReply))]
[JsonSerializable(typeof(DeclareFileReply))]
[JsonSerializable(typeof(SubmissionMeta))]
[JsonSerializable(typeof(SubmissionOutcome))]
[JsonSerializable(typeof(HelpRequestInfo))]
[JsonSerializable(typeof(ReceiptRequest))]
[JsonSerializable(typeof(OutcomesFile))]
[JsonSerializable(typeof(ExamHold))]
[JsonSerializable(typeof(OverlayFile))]
[JsonSerializable(typeof(SoftwareResult))]
[JsonSerializable(typeof(List<SoftwareEntry>))]
[JsonSerializable(typeof(AccountsFile))]
[JsonSerializable(typeof(AccountResultsBody))]
[JsonSerializable(typeof(DeviceAppsBody))]
[JsonSerializable(typeof(JsonObject))] // capability hisoboti: kalit tartibi saqlanadi
internal sealed partial class DeviceJson : JsonSerializerContext;

// Hub buyrug'i (spec §9), `commands.ts` `commandSchema` bilan bir xil qoidalar: envelope buzuq bo'lsa buyruq jim tashlanadi,
// `expiresAt` yo'q yoki buzuq bo'lsa buyruq qoladi (ack, so'ng `failed/error`), chunki hub uni baribir kutadi.
public sealed record DeviceCommand(
    Guid CommandId, string Sequence, BigInteger SequenceNumber, Guid LessonId, string Type, long? ExpiresAtMs, JsonElement Payload)
{
    public static DeviceCommand? TryParse(JsonElement raw)
    {
        if (raw.ValueKind != JsonValueKind.Object) return null;
        if (!Text(raw, "commandId", out var id) || !DeviceProfile.IsUuid(id) ||
            !Text(raw, "lessonId", out var lesson) || !DeviceProfile.IsUuid(lesson) ||
            !Text(raw, "sequence", out var sequence) || OverlayLease.ParseSequence(sequence) is not { } number ||
            !Text(raw, "type", out var type) ||
            !raw.TryGetProperty("payload", out var payload) || payload.ValueKind != JsonValueKind.Object)
            return null;
        long? expires = Text(raw, "expiresAt", out var at) && DeviceProfile.IsIsoDateTime(at, out var when) ? when.ToUnixTimeMilliseconds() : null;
        return new DeviceCommand(Guid.Parse(id), sequence, number, Guid.Parse(lesson), type, expires, payload);
    }

    private static bool Text(JsonElement obj, string name, out string value)
    {
        value = "";
        if (!obj.TryGetProperty(name, out var property) || property.ValueKind != JsonValueKind.String) return false;
        value = property.GetString()!;
        return true;
    }
}

internal static class HubClientExtensions
{
    // Javob tanasi kerak bo'lmagan so'rov (kvitansiya, capability, yordam so'rovini qaytarib olish).
    public static Task SendAsync(this HubClient hub, HttpMethod method, string path, object? body, CancellationToken ct) =>
        hub.SendJsonAsync<object>(method, path, body, null, HubCall.Default, ct);
}
