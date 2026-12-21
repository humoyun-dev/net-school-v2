using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;

namespace NetSchool.Media.Windows;

// Kadr qabul qiluvchi: `bgra` har kadrda qayta ishlatiladi (faqat chaqiruv davomida yaroqli), qator qadami `width * 4`.
public delegate void FrameSink(int width, int height, byte[] bgra);

// Windows.Graphics.Capture (WGC) kadrlarini BGRA baytlari sifatida beradi. O'qituvchi ilovasi (tanlangan oyna yoki displey) va talaba
// taqdimoti (asosiy displey, tanlash oynasisiz) bir kodni ishlatadi; WPF yoki WinForms bu yerda yo'q. Tarkibi `NetSchool.Teacher` dagi
// `CaptureFrames` dan ko'chirilgan: kadr o'lchami o'zgarsa pool qayta yaratiladi va eski sirtning to'ldirilmagan qismi ko'rsatilmaydi.
public sealed class GraphicsFrames : IDisposable
{
    private const DirectXPixelFormat Format = DirectXPixelFormat.B8G8R8A8UIntNormalized;
    private readonly IDirect3DDevice device;
    private readonly Direct3D11CaptureFramePool pool;
    private readonly Func<int, int, bool> allowed;
    private GraphicsCaptureSession? session;
    private SizeInt32 size;
    private byte[]? pixels;

    // `allowed`: kadr o'lchami chegarasi (ko'rik va kodlovchi o'z xotira chegarasini beradi).
    public GraphicsFrames(GraphicsCaptureItem item, Func<int, int, bool> allowed)
    {
        this.allowed = allowed;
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

    // Windows 10 1903+ va oyna stantsiyasi sessiyasi. Qo'llab-quvvatlanmasa taqdimot yo'q (uzatish boshlanmaydi).
    public static bool IsSupported => GraphicsCaptureSession.IsSupported();

    // Asosiy displey, tanlash oynasisiz (`IGraphicsCaptureItemInterop::CreateForMonitor`).
    public static GraphicsCaptureItem ForPrimaryMonitor()
    {
        var monitor = MonitorFromPoint(0, 1 /* MONITOR_DEFAULTTOPRIMARY */);
        if (monitor == 0) throw new InvalidOperationException("Asosiy displey topilmadi.");
        return ForMonitor(monitor);
    }

    public static unsafe GraphicsCaptureItem ForMonitor(nint monitor)
    {
        const string className = "Windows.Graphics.Capture.GraphicsCaptureItem";
        var interopId = new Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356");
        var itemId = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        nint name = 0, factory = 0, item = 0;
        Marshal.ThrowExceptionForHR(WindowsCreateString(className, className.Length, out name));
        try
        {
            Marshal.ThrowExceptionForHR(RoGetActivationFactory(name, in interopId, out factory));
            // IUnknown (0..2), CreateForWindow (3), CreateForMonitor (4).
            var createForMonitor = (delegate* unmanaged[Stdcall]<nint, nint, Guid*, nint*, int>)(*(nint**)factory)[4];
            nint created;
            Marshal.ThrowExceptionForHR(createForMonitor(factory, monitor, &itemId, &created));
            item = created;
            return WinRT.MarshalInspectable<GraphicsCaptureItem>.FromAbi(item);
        }
        finally
        {
            if (item != 0) Marshal.Release(item);
            if (factory != 0) Marshal.Release(factory);
            if (name != 0) WindowsDeleteString(name);
        }
    }

    // Kadrlar `frameRate()` bo'yicha (har kadrdan oldin o'qiladi) `sink` ga beriladi. Bekor qilinsa OperationCanceledException.
    // Kechikkan kadrlar navbatga yig'ilmaydi: nusxalash vaqti ham davrga kiradi.
    public async Task RunAsync(FrameSink sink, Func<int> frameRate, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        session!.StartCapture();
        while (true)
        {
            cancellation.ThrowIfCancellationRequested();
            var start = Stopwatch.GetTimestamp();
            await ReadFrameAsync(sink, cancellation);
            var periodMs = 1000d / frameRate();
            int delayMs = (int)Math.Ceiling(periodMs - Stopwatch.GetElapsedTime(start).TotalMilliseconds);
            await Task.Delay(Math.Max(1, delayMs), cancellation);
        }
    }

    private async Task ReadFrameAsync(FrameSink sink, CancellationToken cancellation)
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
                    throw new InvalidOperationException("Kadr formati kutilganga mos kelmadi.");

                int stride = checked(size.Width * 4);
                pixels ??= new byte[checked(stride * size.Height)];
                bitmap.CopyToBuffer(pixels.AsBuffer());
                cancellation.ThrowIfCancellationRequested();
                sink(size.Width, size.Height, pixels);
                return;
            }
        }
        // O'lcham o'zgarganda eski sirtning to'ldirilmagan qismini ko'rsatmaymiz.
        pool.Recreate(device, Format, 1, content);
        size = content;
        pixels = null;
    }

    private void CheckSize(SizeInt32 candidate)
    {
        if (!allowed(candidate.Width, candidate.Height))
            throw new InvalidOperationException("Tanlangan tasvir o'lchami chegaradan tashqarida.");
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

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint MonitorFromPoint(long point, uint flags);

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int RoGetActivationFactory(nint classId, in Guid iid, out nint factory);

    [DllImport("combase.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int WindowsCreateString(string source, int length, out nint hstring);

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int WindowsDeleteString(nint hstring);
}
