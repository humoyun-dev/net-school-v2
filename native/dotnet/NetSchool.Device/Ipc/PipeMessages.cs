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

public static class PipeMessages
{
    // UI yuborishi mumkin bo'lgan turlar. Xizmat boshqa turni UI dan olsa, ulanishni uzadi.
    public static bool FromUi(PipeMessage message) =>
        message is HelloMessage or RenderedMessage or HelpMessage or ThumbnailMessage or ThumbnailNoneMessage;

    // Tur tashiy oladigan eng ko'p xom bayt (yozuv bo'lagi, fayl: 7, 11-vazifalar qo'shadi). Hozir faqat miniatura kadri
    // tashiydi; boshqa turlarda `bytes>0` bufer ajratilishidan oldin rad etiladi.
    public static int MaxBytes(PipeMessage message) => message is ThumbnailMessage ? ThumbnailLimits.MaxBytes : 0;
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
