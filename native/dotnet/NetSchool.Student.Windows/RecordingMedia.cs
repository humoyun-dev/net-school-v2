using System.Drawing.Imaging;
using System.Runtime.Versioning;
using NetSchool.Device;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

// Haqiqiy kadr oluvchi: asosiy displey GDI `StretchBlt` bilan profil o'lchamidagi 32 bitli bitmapga (nisbat saqlanadi, bo'sh joy qora),
// tekshiruv `ScreenCapture.StretchPrimary` (olishdan oldin va keyin kirish ish stoli `Default`), so'ng qora kadr aniqlanadi.
// Bitmap qayta ishlatiladi: har kadrga yangi 8 MB ajratilmaydi.
internal sealed class GdiFrameGrabber(RecordingProfile profile) : IFrameGrabber
{
    private readonly Bitmap _bitmap = new(profile.Width, profile.Height, PixelFormat.Format32bppRgb);

    public GrabResult Grab(FrameUse use)
    {
        var screen = SystemInformation.PrimaryMonitorSize;
        if (screen.Width <= 0 || screen.Height <= 0) return GrabResult.Failed;
        var fit = profile.Fit(screen.Width, screen.Height);
        try
        {
            using (var graphics = Graphics.FromImage(_bitmap)) graphics.Clear(Color.Black);
            switch (ScreenCapture.StretchPrimary(_bitmap, new Rectangle(fit.X, fit.Y, fit.Width, fit.Height)))
            {
                case ScreenCapture.Blit.SecureDesktop: return GrabResult.SecureDesktop;
                case ScreenCapture.Blit.Failed: return GrabResult.Failed;
            }
            var data = _bitmap.LockBits(new Rectangle(0, 0, profile.Width, profile.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                unsafe
                {
                    var span = new ReadOnlySpan<byte>((void*)data.Scan0, data.Stride * (profile.Height - 1) + profile.Width * 4);
                    if (FramePixels.IsBlank(span, data.Stride, profile.Width, profile.Height, 4)) return GrabResult.Blank;
                    use(span, data.Stride);
                }
                return GrabResult.Frame;
            }
            finally { _bitmap.UnlockBits(data); }
        }
        catch (Exception e) when (e is System.Runtime.InteropServices.ExternalException or InvalidOperationException or ArgumentException or OutOfMemoryException)
        {
            return GrabResult.Failed;
        }
    }

    public void Dispose() => _bitmap.Dispose();
}

// B02 `H264Encoder` (Media Foundation, apparat yoki dasturiy) profil bo'yicha: 1280x720/15 yoki 1920x1080/30. MTA ishchi oqimida ishlatiladi.
// Bir marta bajariladigan tozalash (bo'lak yopilganda ham, to'xtatishda ham chaqirilishi mumkin).
internal sealed class DisposeOnce(Action dispose)
{
    private int _done;

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _done, 1) == 0) dispose();
    }
}

[SupportedOSPlatform("windows")]
internal sealed class H264VideoEncoder : IVideoEncoder
{
    private readonly H264Encoder _encoder;
    private readonly DisposeOnce _once;

    public H264VideoEncoder(RecordingProfile profile)
    {
        _encoder = new H264Encoder(profile.Width, profile.Height, profile.NominalFps);
        _once = new DisposeOnce(_encoder.Dispose);
    }

    public void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit) => _encoder.Encode(bgra, stride, emit);

    public void Drain(Action<byte[]> emit) => _encoder.Drain(emit);

    public bool TryRequestKeyFrame() => _encoder.TryRequestKeyFrame();

    public void Dispose() => _once.Dispose();
}
