using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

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
[JsonDerivedType(typeof(ShowOpenMessage), "show")]
[JsonDerivedType(typeof(ShowCloseMessage), "showClose")]
[JsonDerivedType(typeof(ShowConfirmMessage), "showConfirm")]
[JsonDerivedType(typeof(ShowFailedMessage), "showFailed")]
[JsonDerivedType(typeof(SaveMessage), "saveFile")]
[JsonDerivedType(typeof(SaveDataMessage), "saveData")]
[JsonDerivedType(typeof(SaveReplyMessage), "saveReply")]
[JsonDerivedType(typeof(SubmitMessage), "submit")]
[JsonDerivedType(typeof(SubmitReplyMessage), "submitReply")]
[JsonDerivedType(typeof(WallpaperMessage), "wallpaper")]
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
    // Topshiriq natijasi: UI ko'rsatgach `rendered{commandId: id}` bilan tasdiqlaydi.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public Guid? Id { get; init; }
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

public enum ShowRole
{
    [JsonStringEnumMemberName("watch")] Watch,
    [JsonStringEnumMemberName("publish")] Publish,
}

// Xizmat -> UI: o'qituvchi ekranini ko'rish (`Watch`) yoki shu kompyuter ekranini sinfga uzatish (`Publish`). Hub bergan ruxsat
// (`Url`, `Token`) xizmatda tekshirilgan: `Url` hub manzilining `wss` shakli, `Origin` profildagi hub manzili (UI hubga ulanmaydi va
// ikkalasini o'zi bila olmaydi). Token qisqa umrli sir: faqat shu xabarda va `NetSchool.Media.exe` stdin'ida bo'ladi, hech qayerga yozilmaydi.
public sealed record ShowOpenMessage : PipeMessage
{
    public required Guid ShowId { get; init; }
    public required ShowRole Role { get; init; }
    public required string Origin { get; init; }
    public required string Url { get; init; }
    public required string Token { get; init; }
    // Hub vaqti minus kompyuter vaqti (ms): `NetSchool.Media.exe` token muddatini shu bo'yicha tekshiradi.
    public long ClockOffsetMs { get; init; }
    // Hub boshqa IP'da topilgan bo'lsa ulanish manzili; nom va sertifikat tekshiruvi `Origin` bo'yicha qoladi.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Address { get; init; }

    // Jurnalga yoki istisno matniga token tushmasin.
    public override string ToString() => $"ShowOpenMessage {ShowId:D} {Role}";
}

// Xizmat -> UI: shu ko'rsatuv oynasini yop (lock, hub uzilishi, ko'rsatuv tugadi). Boshqa `ShowId` e'tiborsiz: eski buyruq yangi oynani yopmaydi.
public sealed record ShowCloseMessage : PipeMessage
{
    public required Guid ShowId { get; init; }
}

// Xizmat -> UI: ko'rsatuv hubda hali faol (tomosha holati hubdan qayta tekshirilgan). UI 12 s tasdiq kelmasa oynani o'zi yopadi.
public sealed record ShowConfirmMessage : PipeMessage
{
    public required Guid ShowId { get; init; }
}

// UI -> xizmat: oyna ulanolmadi, video kelmadi yoki uzatish to'xtadi. Faqat joriy `ShowId` ga ta'sir qiladi (xizmat eski id ni e'tiborsiz qoldiradi);
// xizmat shu ko'rsatuvni 60 s qayta ochmaydi. `Reason` - qisqa kod, matn emas. `Details` - dekoder raqamlari (`sps=1670x1080 hr=C00D36B4`).
public sealed partial record ShowFailedMessage : PipeMessage
{
    public required Guid ShowId { get; init; }
    public required string Reason { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Details { get; init; }

    // UI o'quvchi jarayoni: jurnalga faqat qisqa kod va `kalit=raqam` juftliklari o'tadi (matn, yo'l yoki token emas).
    public string LogText() => Recorder.FailureCode(Reason) + (Details != null && Numbers().IsMatch(Details) ? " " + Details : "");

    [GeneratedRegex(@"^[a-z]{1,8}=[0-9A-Fx]{1,128}(?: [a-z]{1,8}=[0-9A-Fx]{1,128}){0,15}\z")]
    private static partial Regex Numbers();
}

// Xizmat -> UI: o'qituvchi faylini o'quvchi huquqi bilan saqla. UI `saveReply` bilan javob beradi: `next` - navbatdagi bo'lakni ber,
// `saved` - saqlandi (nomi, hajmi va SHA-256 si bir xil fayl allaqachon bor bo'lsa birdaniga).
public sealed record SaveMessage : PipeMessage
{
    public required long Id { get; init; }
    public required string Name { get; init; }
    public required long Size { get; init; }
    public required string Sha256 { get; init; }
}

// Xizmat -> UI: navbatdagi bo'lak (baytlar sarlavhadan keyin, 1..1 MiB).
public sealed record SaveDataMessage : PipeMessage
{
    public required long Id { get; init; }
    // Xizmatning yozuvchi oqimi uchun: sarlavhaga kirmaydi, `PipeFrame` baytlar sifatida yuboradi.
    [JsonIgnore]
    public ReadOnlyMemory<byte> Chunk { get; init; }
}

public enum SaveState
{
    [JsonStringEnumMemberName("next")] Next,
    [JsonStringEnumMemberName("saved")] Saved,
    [JsonStringEnumMemberName("diskFull")] DiskFull,
    [JsonStringEnumMemberName("failed")] Failed,
}

// UI -> xizmat: `saveFile`/`saveData` javobi. `Name` - saqlangan fayl nomi (`saved`).
public sealed record SaveReplyMessage : PipeMessage
{
    public required long Id { get; init; }
    public required SaveState State { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Name { get; init; }
}

// UI -> xizmat: topshiriq bo'lagi (baytlar sarlavhadan keyin, 1..1 MiB). `LessonId` - tugma bosilgan paytdagi dars. Fayl yo'li yo'q:
// faylni UI o'quvchi huquqi bilan o'qiydi. `Offset == 0` yangi o'tkazma ochadi.
public sealed record SubmitMessage : PipeMessage
{
    public required long Id { get; init; }
    public required Guid LessonId { get; init; }
    public required string Name { get; init; }
    public required long Size { get; init; }
    public required long Offset { get; init; }
}

// Xizmat -> UI: bo'lak qabul qilindi (UI keyingisini shundan keyin yuboradi) yoki rad etildi.
public sealed record SubmitReplyMessage : PipeMessage
{
    public required long Id { get; init; }
    public required bool Ok { get; init; }
}

// Xizmat -> UI: oboi qulfi va maktab rasmi (o'zgarganda va qayta ulanganda). Rasm fayl yo'li emas: UI uni umumiy
// katalogdagi `<sha256>.<jpg|png>` dan o'zi topadi va SHA-256 ni tekshiradi. Xabar kelmasligi "qulf o'chirildi" degani emas.
public sealed record WallpaperMessage : PipeMessage
{
    public required bool Lock { get; init; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public WallpaperImage? Image { get; init; }
}

public static class PipeMessages
{
    // UI yuborishi mumkin bo'lgan turlar. Xizmat boshqa turni UI dan olsa, ulanishni uzadi.
    public static bool FromUi(PipeMessage message) =>
        message is HelloMessage or RenderedMessage or HelpMessage or ThumbnailMessage or ThumbnailNoneMessage
            or RecordingStartedMessage or RecordingSegmentMessage or RecordingFailedMessage or RecordingStoppedMessage
            or SaveReplyMessage or SubmitMessage or ShowFailedMessage;

    // Tur tashiy oladigan eng ko'p xom bayt. Miniatura kadri, yozuv bo'lagi va fayl bo'laklari tashiydi; boshqa turlarda
    // `bytes>0` bufer ajratilishidan oldin rad etiladi.
    public static int MaxBytes(PipeMessage message) => message switch
    {
        ThumbnailMessage => ThumbnailLimits.MaxBytes,
        RecordingSegmentMessage => RecordingLimits.MaxSegmentBytes,
        SaveDataMessage or SubmitMessage => SubmissionQueue.ChunkBytes,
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
    Converters = [typeof(StrictEnum<HubState>), typeof(StrictEnum<Enforcement>), typeof(StrictEnum<NoticeKind>), typeof(StrictEnum<HelpAction>), typeof(StrictEnum<EnrollmentIssue>), typeof(StrictEnum<SaveState>), typeof(StrictEnum<ShowRole>)])]
[JsonSerializable(typeof(PipeMessage))]
internal sealed partial class PipeJson : JsonSerializerContext;
