using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using NetSchool.Media.Windows;
using Windows.Graphics.Capture;

namespace NetSchool.Teacher;

// Ko'rik uchun WPF o'ramasi: WGC kadrlarini olish `NetSchool.Media.Windows.GraphicsFrames` da (talaba taqdimoti bilan umumiy),
// bu yerda faqat `WriteableBitmap` ga yoziladi. `present` chaqiruvi `RenderAsync` kutilgan oqimda (WPF UI oqimi) bajariladi.
internal sealed class CaptureFrames : IDisposable
{
    private readonly GraphicsFrames frames;
    private WriteableBitmap? image;

    public CaptureFrames(GraphicsCaptureItem item) => frames = new GraphicsFrames(item, PreviewFrameLimits.Fits);

    public Task RenderAsync(Action<BitmapSource> present, Func<int> frameRate, CancellationToken cancellation) =>
        frames.RunAsync((width, height, bgra) =>
        {
            // O'lcham o'zgarsa (pool qayta yaratilgan) yangi bitmap.
            if (image == null || image.PixelWidth != width || image.PixelHeight != height)
                image = new WriteableBitmap(width, height, 96, 96, PixelFormats.Bgr32, null);
            image.WritePixels(new Int32Rect(0, 0, width, height), bgra, width * 4, 0);
            present(image);
        }, frameRate, cancellation);

    public void Stop() => frames.Stop();

    public void Dispose()
    {
        frames.Dispose();
        image = null;
    }
}
