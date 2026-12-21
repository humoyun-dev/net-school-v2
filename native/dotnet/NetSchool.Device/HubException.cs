namespace NetSchool.Device;

public enum HubErrorKind { Tls, Network, Timeout, Http }

// Hub bilan aloqa xatosi. `Code`/`Reason` hub xato konvertidan (`{ error: { code, message, reason } }`).
public sealed class HubException(HubErrorKind kind, int? status, string? code, string? reason, string? message = null, Exception? inner = null)
    : Exception(message ?? $"hub: {kind} {status} {code}".TrimEnd(), inner)
{
    public HubErrorKind Kind { get; } = kind;
    public int? Status { get; } = status;
    public string? Code { get; } = code;
    public string? Reason { get; } = reason;

    // Qayta urinsa bo'ladi: tarmoq xatolari va vaqtinchalik HTTP statuslari. 401 soat/imzo tartibi tufayli ham bo'lishi mumkin.
    public bool IsTransient => Kind != HubErrorKind.Http || Status is 401 or 408 or 425 or 429 or >= 500;
}
