using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using NetSchool.Device;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

// Taqdimot uchun asosiy displeyni Windows.Graphics.Capture bilan oladi (`GraphicsCaptureItem` HMONITOR orqali, tanlash oynasisiz; ADR 0020).
// WGC faqat ekran o'zgarganda kadr beradi, shuning uchun eng oxirgi to'liq kadr saqlanadi va `Grab` har chaqiruvda uni profil o'lchamiga (nisbat
// saqlanadi, bo'sh joy qora) kichraytirib beradi: kodlovchi tinch ekranda ham o'z tezligida kadr oladi. Kirish ish stoli `Default` emas bo'lsa
// (UAC, Win+L) kadr berilmaydi (`SecureDesktop`). Hozircha kadr kelmagan yoki qora bo'lsa `Blank`. Kadr faqat xotirada.
[SupportedOSPlatform("windows")]
internal sealed class WgcFrameGrabber : IFrameGrabber
{
    private readonly RecordingProfile profile;
    private readonly Bitmap bitmap;
    private readonly GraphicsFrames frames;
    private readonly CancellationTokenSource stop = new();
    private readonly Task run;
    private readonly Lock gate = new();
    private byte[] latest = [];
    private int width, height;

    internal WgcFrameGrabber(RecordingProfile profile)
    {
        this.profile = profile;
        bitmap = new Bitmap(profile.Width, profile.Height, PixelFormat.Format32bppRgb);
        try { frames = new GraphicsFrames(GraphicsFrames.ForPrimaryMonitor(), (w, h) => w is > 0 and <= 8192 && h is > 0 and <= 8192 && (long)w * h <= 7680L * 4320); }
        catch
        {
            bitmap.Dispose();
            throw;
        }
        // Ikki baravar tez so'raladi: WGC pool kadrni kechiktirmasin; kodlash tezligini `Grab` chaqiruvlari belgilaydi.
        run = Task.Run(() => frames.RunAsync(OnFrame, () => profile.NominalFps * 2, stop.Token));
    }

    private void OnFrame(int frameWidth, int frameHeight, byte[] bgra)
    {
        lock (gate)
        {
            if (latest.Length != bgra.Length) latest = new byte[bgra.Length];
            Buffer.BlockCopy(bgra, 0, latest, 0, bgra.Length);
            (width, height) = (frameWidth, frameHeight);
        }
    }

    public GrabResult Grab(FrameUse use)
    {
        if (run.IsCompleted) return GrabResult.Failed;
        if (!ScreenCapture.InputDesktopIsDefault()) return GrabResult.SecureDesktop;
        try
        {
            lock (gate)
            {
                if (width == 0) return GrabResult.Blank;
                var fit = profile.Fit(width, height);
                var pinned = GCHandle.Alloc(latest, GCHandleType.Pinned);
                try
                {
                    using var source = new Bitmap(width, height, width * 4, PixelFormat.Format32bppRgb, pinned.AddrOfPinnedObject());
                    using var graphics = Graphics.FromImage(bitmap);
                    graphics.Clear(Color.Black);
                    graphics.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    graphics.DrawImage(source, new Rectangle(fit.X, fit.Y, fit.Width, fit.Height), 0, 0, width, height, GraphicsUnit.Pixel);
                }
                finally { pinned.Free(); }
            }
            var data = bitmap.LockBits(new Rectangle(0, 0, profile.Width, profile.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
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
            finally { bitmap.UnlockBits(data); }
        }
        catch (Exception e) when (e is ExternalException or InvalidOperationException or ArgumentException or OutOfMemoryException)
        {
            return GrabResult.Failed;
        }
    }

    public void Dispose()
    {
        stop.Cancel();
        try { run.Wait(TimeSpan.FromSeconds(2)); }
        catch (Exception) { /* Bekor qilish yoki WGC to'xtashi. */ }
        frames.Dispose();
        bitmap.Dispose();
        stop.Dispose();
    }
}
