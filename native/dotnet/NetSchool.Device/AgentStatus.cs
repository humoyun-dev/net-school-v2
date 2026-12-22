namespace NetSchool.Device;

public enum HubState { Connecting, Online, Offline, TlsError, Rejected }

// "Yumshoq bloklash" yoki "Bloklangan" deb ko'rsatish uchun.
public enum Enforcement { Soft, Hard }

public sealed record HelpState(Guid Id, string RaisedAt);

// Agent holati: UI'ga (holat oynasi, overlay) faqat o'zgarganda beriladi. `Thumbnails`: "on" (hub yo'riqnomasi bor), "off",
// "requires_permission" yoki "unsupported" (capability). `Recording` matni 7-vazifada to'ldiriladi; hozir "off".
public sealed record AgentStatus(
    HubState Hub,
    // Oxirgi muvaffaqiyatli heartbeat (devor soati, faqat ko'rsatish uchun).
    long? LastSeenAt,
    Guid? LessonId,
    OverlayView Overlay,
    long OverlayRemainingMs,
    Enforcement Enforcement,
    HelpState? Help,
    string Thumbnails,
    string Recording)
{
    // Sessiyada foydalanuvchi bor, lekin o'quvchi oynasi xizmatga ulanmagan (xizmat `Agent.ReportUi` bilan qo'yadi).
    // Task 4/10 uni ko'rsatadi; hub shartnomasi bu vazifada o'zgarmaydi.
    public bool UiDown { get; init; }
}

public enum NoticeKind { FileReceived, DiskFull, Submitted, SubmitFailed, SubmitLessonEnded }

// O'quvchiga qisqa bildirishnoma: "o'qituvchi fayl yubordi" (`Name`), "diskda joy yo'q", topshiriq natijasi.
public sealed record StudentNotice(NoticeKind Kind, string? Name = null);

// Agent va o'quvchi oynasi o'rtasidagi chegara. Windows'da xizmat uni sessiya quvuri orqali amalga oshiradi (Task 3), DeviceHost'da stdout/stdin.
public interface IStudentUi
{
    // Chizish tasdiqlangandan keyingina `true` (kadr haqiqatan ko'ringan). UI yo'q bo'lsa darhol `false`.
    // `ttl` oynaning ko'rinish muddati; `ct` bekor qilinsa (muddat tugadi yoki agent to'xtadi) OperationCanceledException.
    Task<bool> ShowMessageAsync(Guid commandId, string text, TimeSpan ttl, CancellationToken ct);

    // Bloklamasligi kerak: agent uni oqim ichidan chaqiradi.
    void Publish(AgentStatus status);

    void Notice(StudentNotice notice);
}
