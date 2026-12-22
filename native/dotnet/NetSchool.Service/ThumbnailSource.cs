using NetSchool.Device;

namespace NetSchool.Service;

// Agentning `IFrameSource` i o'quvchi sessiyasidagi UI orqali: UI asosiy displeyni oladi (`captureThumbnail`), xizmat kadrni hubga
// yuboradi. UI ulanmagan, band, secure desktop yoki `ThumbnailTimeout` ichida javob bermasa kadr yo'q (null).
internal sealed class ThumbnailSource(PipeStudentUi ui) : IFrameSource
{
    // Eng sekin yaroqli olish (GDI + JPEG) bir necha yuz ms; undan ancha uzoq kutish agent tickini ushlab turardi.
    public static readonly TimeSpan ThumbnailTimeout = TimeSpan.FromSeconds(5);

    public Task<byte[]?> CaptureAsync(int maxWidth, CancellationToken ct) => ui.CaptureThumbnailAsync(maxWidth, ThumbnailTimeout, ct);
}
