using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;

namespace NetSchool.Teacher;

internal sealed class CaptureFrames : IDisposable
{
    private const DirectXPixelFormat Format = DirectXPixelFormat.B8G8R8A8UIntNormalized;
    private readonly IDirect3DDevice device;
    private readonly Direct3D11CaptureFramePool pool;
    private GraphicsCaptureSession? session;
    private SizeInt32 size;
    private byte[]? pixels;
    private WriteableBitmap? image;

    public CaptureFrames(GraphicsCaptureItem item)
    {
        size = item.Size;
        CheckSize(size);
        device = CreateDevice();
        try
        {
            pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, Format, 1, size);
            session = pool.CreateCaptureSession(item);
        }
        catch
        {
            try { pool?.Dispose(); }
            finally { device.Dispose(); }
            throw;
        }
    }

    public async Task RenderAsync(Action<BitmapSource> present, Func<bool> isSharing, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        session!.StartCapture();
        while (true)
        {
            cancellation.ThrowIfCancellationRequested();
            var start = Stopwatch.GetTimestamp();
            await ReadFrameAsync(present, cancellation);
            // Kechikkan kadrlar navbatga yig‘ilmaydi. Nusxalash vaqti ham davrga kiradi.
            var periodMs = isSharing() ? 1000d / 15 : 125;
            int delayMs = (int)Math.Ceiling(periodMs - Stopwatch.GetElapsedTime(start).TotalMilliseconds);
            await Task.Delay(Math.Max(1, delayMs), cancellation);
        }
    }

    private async Task ReadFrameAsync(Action<BitmapSource> present, CancellationToken cancellation)
    {
        SizeInt32 content;
        using (var frame = pool.TryGetNextFrame())
        {
            if (frame == null) return;
            content = frame.ContentSize;
            CheckSize(content);
            if (content.Width == size.Width && content.Height == size.Height)
            {
                using var bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Ignore)
                    .AsTask(cancellation);
                cancellation.ThrowIfCancellationRequested();
                if (bitmap.PixelWidth != size.Width || bitmap.PixelHeight != size.Height ||
                    bitmap.BitmapPixelFormat != BitmapPixelFormat.Bgra8)
                    throw new InvalidOperationException("Kadr formati ko‘rikka mos kelmadi.");

                int stride = checked(size.Width * 4);
                pixels ??= new byte[checked(stride * size.Height)];
                bitmap.CopyToBuffer(pixels.AsBuffer());
                image ??= new WriteableBitmap(size.Width, size.Height, 96, 96, PixelFormats.Bgr32, null);
                image.WritePixels(new Int32Rect(0, 0, size.Width, size.Height), pixels, stride, 0);
                cancellation.ThrowIfCancellationRequested();
                present(image);
                return;
            }
        }
        // O‘lcham o‘zgarganda eski sirtning to‘ldirilmagan qismini ko‘rsatmaymiz.
        pool.Recreate(device, Format, 1, content);
        size = content;
        pixels = null;
        image = null;
    }

    private static void CheckSize(SizeInt32 size)
    {
        if (!PreviewFrameLimits.Fits(size.Width, size.Height))
            throw new InvalidOperationException("Tanlangan tasvir o‘lchami mahalliy ko‘rik chegarasidan tashqarida.");
    }

    public void Stop()
    {
        Interlocked.Exchange(ref session, null)?.Dispose();
    }

    public void Dispose()
    {
        using (device)
        using (pool) Stop();
        pixels = null;
        image = null;
    }

    private static IDirect3DDevice CreateDevice()
    {
        const uint hardwareDriver = 1, bgraSupport = 0x20, sdkVersion = 7;
        var dxgiDeviceId = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
        nint d3d = 0, dxgi = 0, inspectable = 0;
        try
        {
            Marshal.ThrowExceptionForHR(D3D11CreateDevice(0, hardwareDriver, 0, bgraSupport, 0, 0, sdkVersion,
                out d3d, 0, 0));
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, in dxgiDeviceId, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable));
            return WinRT.MarshalInterface<IDirect3DDevice>.FromAbi(inspectable);
        }
        finally
        {
            if (inspectable != 0) Marshal.Release(inspectable);
            if (dxgi != 0) Marshal.Release(dxgi);
            if (d3d != 0) Marshal.Release(d3d);
        }
    }

    [DllImport("d3d11.dll", ExactSpelling = true)]
    private static extern int D3D11CreateDevice(nint adapter, uint driverType, nint software, uint flags,
        nint featureLevels, uint count, uint sdkVersion, out nint device, nint featureLevel, nint immediateContext);

    [DllImport("d3d11.dll", ExactSpelling = true)]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(nint dxgiDevice, out nint graphicsDevice);
}
