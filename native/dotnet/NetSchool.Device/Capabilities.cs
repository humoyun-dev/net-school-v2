using System.Text.Json.Nodes;

namespace NetSchool.Device;

public enum PlatformKind { Windows, MacOs, Linux, Other }
public enum SessionKind { X11, Wayland }
public enum ScreenAccess { Granted, Denied, NotDetermined, Unknown }
public enum WebFilterFact { Available, RequiresSetup }
public enum RecordingFact { Available, CaptureFailed }

// Kuchli bloklash holati (faqat Windows): `Reason` — hub'ga boradigan qisqa kod.
public sealed record HardLockFacts(bool Enforced, string? Reason = null);

// Qurilma haqidagi faktlar (UI va OS'siz): Companion `PlatformFacts` bilan bir xil maydonlar.
public sealed record PlatformFacts(
    PlatformKind Platform,
    string Arch,
    SessionKind? SessionType = null,
    ScreenAccess ScreenAccess = ScreenAccess.Unknown,
    HardLockFacts? HardLock = null,
    WebFilterFact? WebFilter = null,
    RecordingFact? Recording = null,
    string? RecordingFailure = null);

// Capability hisoboti (spec §7). Kalit tartibi Companion `capabilityReport` bilan aynan bir xil: o'zgarganini
// serializatsiya matni bo'yicha aniqlaymiz (agent hisobotni faqat o'zgarganda yuboradi).
public static class Capabilities
{
    public static JsonObject Build(PlatformFacts f)
    {
        var capabilities = new JsonObject
        {
            ["classroom.message"] = Cap("available"),
            ["classroom.overlay"] = Overlay(f),
            ["classroom.help"] = Cap("available"),
            ["classroom.files"] = Cap("available"),
            ["classroom.thumbnails"] = Thumbnails(f),
        };
        // Panel yozuv to'xtaganini ko'rsatadi; Companion shu darsda qayta urinib turadi.
        if (f.Recording is { } recording)
            capabilities["classroom.recording"] = recording == RecordingFact.Available
                ? Cap("available")
                : Cap("degraded", reason: string.IsNullOrEmpty(f.RecordingFailure) ? "capture_failed" : $"capture_failed:{f.RecordingFailure}");
        if (f.WebFilter is { } web)
            capabilities["web.filter"] = Cap(web == WebFilterFact.Available ? "available" : "requires_setup", provider: "managed_extension",
                reason: web == WebFilterFact.RequiresSetup ? "extension_missing" : null);
        return new JsonObject
        {
            ["protocolVersion"] = 1,
            ["os"] = f.Platform switch { PlatformKind.Windows => "windows", PlatformKind.MacOs => "macos", PlatformKind.Linux => "linux", _ => "other" },
            ["architecture"] = f.Arch,
            ["desktopSession"] = f.Platform switch
            {
                PlatformKind.Windows => "windows",
                PlatformKind.MacOs => "macos",
                PlatformKind.Linux => f.SessionType switch { SessionKind.X11 => "x11", SessionKind.Wayland => "wayland", _ => null },
                _ => null,
            },
            ["capabilities"] = capabilities,
        };
    }

    // Maydon tartibi: state, provider, enforcement, reason (Companion obyektlaridagi kabi); null'lar tushiriladi.
    private static JsonObject Cap(string state, string? provider = null, string? enforcement = null, string? reason = null)
    {
        var cap = new JsonObject { ["state"] = state };
        if (provider != null) cap["provider"] = provider;
        if (enforcement != null) cap["enforcement"] = enforcement;
        if (reason != null) cap["reason"] = reason;
        return cap;
    }

    // Overlay darajasi (ADR 0012): "hard" faqat Windows'da va hook bilan siyosat ikkalasi ishlasa. Biri ishlamasa holat
    // `available` qoladi (hub `degraded`ni `unsupported` deb hisoblab lock'ni rad etardi), daraja `soft` va sabab bilan.
    private static JsonObject Overlay(PlatformFacts f)
    {
        if (f.Platform != PlatformKind.Windows || f.HardLock is not { } hard) return Cap("available", enforcement: "soft");
        if (hard.Enforced) return Cap("available", enforcement: "hard");
        return Cap("available", enforcement: "soft", reason: hard.Reason ?? "hard_lock_unavailable");
    }

    // macOS'da ekran yozish ruxsatigacha `requires_permission`; Wayland'da sertifikatlangan capture yo'li yo'q. Bo'sh kadr yuborilmaydi.
    private static JsonObject Thumbnails(PlatformFacts f)
    {
        if (f.Platform == PlatformKind.MacOs && f.ScreenAccess != ScreenAccess.Granted)
            return Cap("requires_permission", provider: "macos_screen_recording");
        if (f.Platform == PlatformKind.Linux && f.SessionType == SessionKind.Wayland)
            return Cap("unsupported", reason: "wayland_not_certified");
        return Cap("available");
    }
}
