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

public static class PipeMessages
{
    // UI yuborishi mumkin bo'lgan turlar. Xizmat boshqa turni UI dan olsa, ulanishni uzadi.
    public static bool FromUi(PipeMessage message) => message is HelloMessage or RenderedMessage or HelpMessage;

    // Tur tashiy oladigan eng ko'p xom bayt (miniatura, yozuv bo'lagi, fayl: 6, 7, 11-vazifalar qo'shadi). Hozirgi
    // turlarning hammasi 0: ulardagi `bytes>0` bufer ajratilishidan oldin rad etiladi.
    public static int MaxBytes(PipeMessage message) => 0;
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
