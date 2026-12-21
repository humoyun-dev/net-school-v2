using System.Text.Json;
using System.Text.Json.Serialization;

namespace NetSchool.Device.Ipc;

// Xizmat va o'quvchi oynasi (UI) orasidagi quvur xabarlari. Sarlavha qat'iy o'qiladi: noma'lum tur, ortiqcha yoki
// takroriy maydon, yetishmayotgan majburiy maydon, raqam o'rnidagi matn va raqamli enum rad etiladi. Hech bir turda
// fayl yo'li maydoni yo'q: SYSTEM xizmati o'quvchi tanlagan yo'lni ochmasin (fayl baytlarini UI o'zi o'qib beradi).
// Yangi tur shu yerga `JsonDerivedType` bilan qo'shiladi va `PipeMessages` dagi yo'nalish/bayt qoidasiga yoziladi.
[JsonPolymorphic(TypeDiscriminatorPropertyName = "type")]
[JsonDerivedType(typeof(StatusMessage), "status")]
[JsonDerivedType(typeof(ShowMessage), "message")]
[JsonDerivedType(typeof(NoticeMessage), "notice")]
[JsonDerivedType(typeof(HelloMessage), "hello")]
[JsonDerivedType(typeof(RenderedMessage), "rendered")]
[JsonDerivedType(typeof(HelpMessage), "help")]
[JsonDerivedType(typeof(EnrollmentMessage), "enrollment")]
[JsonDerivedType(typeof(CaptureThumbnailMessage), "captureThumbnail")]
[JsonDerivedType(typeof(ThumbnailMessage), "thumbnail")]
[JsonDerivedType(typeof(ThumbnailNoneMessage), "thumbnailNone")]
[JsonDerivedType(typeof(RecordingStartMessage), "recording")]
[JsonDerivedType(typeof(RecordingStopMessage), "recordingStop")]
[JsonDerivedType(typeof(RecordingLeaseMessage), "recordingLease")]
[JsonDerivedType(typeof(RecordingStartedMessage), "recordingStarted")]
[JsonDerivedType(typeof(RecordingSegmentMessage), "recordingSegment")]
[JsonDerivedType(typeof(RecordingFailedMessage), "recordingFailed")]
[JsonDerivedType(typeof(RecordingStoppedMessage), "recordingStopped")]
public abstract record PipeMessage
{
    // Sarlavhadan keyin keladigan xom baytlar soni. `PipeFrame.WriteAsync` o'zi qo'yadi.
    public int Bytes { get; init; }
}

// Xizmat → UI: agent holati (faqat o'zgarganda; UI qayta ulanganda oxirgisi qayta yuboriladi).
public sealed record StatusMessage : PipeMessage
{
    public required AgentStatus Status { get; init; }
}

// Xizmat → UI: o'qituvchi xabari. UI chizilganini `rendered` bilan tasdiqlaydi.
public sealed record ShowMessage : PipeMessage
{
    public required Guid CommandId { get; init; }
    public required string Text { get; init; }
    public required long TtlMs { get; init; }
}

// Xizmat → UI: qisqa bildirishnoma.
public sealed record NoticeMessage : PipeMessage
{
    public required NoticeKind Kind { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Name { get; init; }
}

public enum EnrollmentIssue { NotEnrolled, Broken }

// Xizmat → UI: agent ishga tushmadi (holat yo'q). `NotEnrolled`: profil yo'q (kompyuter ro'yxatdan o'tmagan), `Broken`:
// profil katalogi ishonchsiz yoki fayllar buzilgan/o'qib bo'lmaydi. Agent ishga tushgach holat (`status`) keladi va bu
// xabarni bekor qiladi. Qayta ulanganda oxirgisi qayta yuboriladi.
public sealed record EnrollmentMessage : PipeMessage
{
    public required EnrollmentIssue Issue { get; init; }
}

// UI → xizmat: ulanishdagi birinchi xabar.
public sealed record HelloMessage : PipeMessage
{
    public required string Version { get; init; }
}

// UI → xizmat: `message` oynasi chizildi (`Ok`) yoki ko'rsatilmadi.
public sealed record RenderedMessage : PipeMessage
{
    public required Guid CommandId { get; init; }
    public required bool Ok { get; init; }
}

public enum HelpAction
{
    [JsonStringEnumMemberName("raise")] Raise,
    [JsonStringEnumMemberName("withdraw")] Withdraw,
}

// UI → xizmat: o'quvchi yordam so'radi yoki so'rovni qaytarib oldi.
public sealed record HelpMessage : PipeMessage
{
    public required HelpAction Action { get; init; }
}

// Xizmat → UI: asosiy displeyning kichraytirilgan JPEG kadrini ol. `Id` javobni so'rov bilan juftlaydi: kechikkan eski javob
// yangi so'rovga kadr bo'lib o'tmasin.
public sealed record CaptureThumbnailMessage : PipeMessage
{
    public required long Id { get; init; }
    public required int MaxWidth { get; init; }
}

// UI → xizmat: `captureThumbnail` javobi. JPEG baytlari sarlavhadan keyin (`bytes` ta, 1..262144). Kadr faqat quvurdan o'tadi.
public sealed record ThumbnailMessage : PipeMessage
{
    public required long Id { get; init; }
}

// UI → xizmat: kadr yo'q (UAC secure desktop, qulflangan ish stoli, olish xatosi, band). Bo'sh kadr yuborilmaydi.
public sealed record ThumbnailNoneMessage : PipeMessage
{
    public required long Id { get; init; }
}

// Xizmat -> UI: ekran yozuvini boshla. UI avval yuqori burchakda "yozilmoqda" belgisini chizadi va chizilganini tasdiqlaydi
// (`recordingStarted`), shundan keyingina kadr oladi. `Gen` xizmat bergan yozuv sessiyasi raqami: javoblar shu bilan juftlanadi.
// `LeaseMs` - ruxsatning qolgan muddati: UI uni o'z monoton soatida sanaydi va quvur uzilsa ham muddat tugagach o'zi to'xtaydi.
// Fayl yo'li va dars identifikatori yo'q: bo'lak qaysi darsga tegishliligini xizmatning o'zi biladi.
public sealed record RecordingStartMessage : PipeMessage
{
    public required long Gen { get; init; }
    public required int SegmentSeconds { get; init; }
    public required int Fps { get; init; }
    public required int MaxWidth { get; init; }
    public required int BitrateKbps { get; init; }
    public required int LeaseMs { get; init; }
}

// Xizmat -> UI: ruxsat yangilandi (hub har heartbeat'da ko'pi bilan 20 s beradi). UI muddatini shu xabar kelgan paytdan `LeaseMs` ga suradi;
// yangilanish kelmasa (xizmat yoki quvur o'ldi) muddat tugagach UI o'zi to'xtaydi.
public sealed record RecordingLeaseMessage : PipeMessage
{
    public required long Gen { get; init; }
    public required int LeaseMs { get; init; }
}

// Xizmat -> UI: yozuvni to'xtat. UI kadr olishni darhol to'xtatadi, oxirgi (qisqa) bo'lakni `recordingSegment` bilan beradi,
// belgini yopadi va `recordingStopped` yuboradi.
public sealed record RecordingStopMessage : PipeMessage
{
    public required long Gen { get; init; }
}

// UI -> xizmat: belgi chizildi va ko'rinib turibdi, kadr olish boshlanadi.
public sealed record RecordingStartedMessage : PipeMessage
{
    public required long Gen { get; init; }
}

// UI -> xizmat: tugallangan MP4 bo'lagi (baytlar sarlavhadan keyin, 1..32 MiB). `StartedAt` - bo'lak boshlangan devor soati (epoch ms).
// Baytlar xizmat spool'iga yoziladi: UI diskka hech narsa yozmaydi.
public sealed record RecordingSegmentMessage : PipeMessage
{
    public required long Gen { get; init; }
    public required long StartedAt { get; init; }
    public required long DurationMs { get; init; }
}

// UI -> xizmat: yozuv boshlanmadi yoki uzildi (belgi yo'qoldi, ekran olinmadi, xotira). `Reason` - qisqa kod (xizmat uni filtrlaydi).
public sealed record RecordingFailedMessage : PipeMessage
{
    public required long Gen { get; init; }
    public required string Reason { get; init; }
}

// UI -> xizmat: yozuv to'xtadi, oxirgi bo'lak (bo'lsa) allaqachon yuborilgan, belgi yopildi.
public sealed record RecordingStoppedMessage : PipeMessage
{
    public required long Gen { get; init; }
}

public static class PipeMessages
{
    // UI yuborishi mumkin bo'lgan turlar. Xizmat boshqa turni UI dan olsa, ulanishni uzadi.
    public static bool FromUi(PipeMessage message) =>
        message is HelloMessage or RenderedMessage or HelpMessage or ThumbnailMessage or ThumbnailNoneMessage
            or RecordingStartedMessage or RecordingSegmentMessage or RecordingFailedMessage or RecordingStoppedMessage;

    // Tur tashiy oladigan eng ko'p xom bayt (fayl: 11-vazifa qo'shadi). Miniatura kadri va yozuv bo'lagi tashiydi; boshqa turlarda
    // `bytes>0` bufer ajratilishidan oldin rad etiladi.
    public static int MaxBytes(PipeMessage message) => message switch
    {
        ThumbnailMessage => ThumbnailLimits.MaxBytes,
        RecordingSegmentMessage => RecordingLimits.MaxSegmentBytes,
        _ => 0,
    };
}

// Raqamli qiymat ("action": 0) va noma'lum nom rad etiladi.
internal sealed class StrictEnum<T>() : JsonStringEnumConverter<T>(null, allowIntegerValues: false) where T : struct, Enum;

[JsonSourceGenerationOptions(JsonSerializerDefaults.Web,
    NumberHandling = JsonNumberHandling.Strict,
    RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    AllowDuplicateProperties = false,
    Converters = [typeof(StrictEnum<HubState>), typeof(StrictEnum<Enforcement>), typeof(StrictEnum<NoticeKind>), typeof(StrictEnum<HelpAction>), typeof(StrictEnum<EnrollmentIssue>)])]
[JsonSerializable(typeof(PipeMessage))]
internal sealed partial class PipeJson : JsonSerializerContext;
