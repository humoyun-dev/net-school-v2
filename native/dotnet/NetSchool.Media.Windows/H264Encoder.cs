using System.Buffers;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using SharpGen.Runtime;

namespace NetSchool.Media.Windows;

internal enum EncoderPreference { PreferHardware, SoftwareOnly, HardwareOnly }

internal readonly record struct EncoderFrame(long Time, long Duration);
internal readonly record struct EncodedFrame(long Time, byte[] Unit);

internal interface IEncoderBackend : IDisposable
{
    // Apparat nomzodining keyingi indeksi. Dasturiy kodekda null.
    int? NextIndex { get; }
    bool TryRequestKeyFrame();
    void Encode(ReadOnlySpan<byte> bgra, int stride, EncoderFrame frame, List<EncodedFrame> output);
    void Drain(List<EncodedFrame> output);
}

[SupportedOSPlatform("windows")]
public sealed class H264Encoder : IDisposable
{
    private const int MaxHardwareDelay = 8;
    internal const int MaxDelayedFrames = 16;
    private readonly int owner = Environment.CurrentManagedThreadId;
    private readonly int width, height, fps;
    private readonly CancellationToken token;
    private readonly EncoderPreference preference;
    private readonly Func<int, IEncoderBackend?> openHardware;
    private readonly Func<IEncoderBackend> openSoftware;
    private readonly Queue<Pending> pending = new();
    private readonly List<EncodedFrame> output = new();
    private IEncoderBackend? backend;
    private long index;
    private bool first = true, published, request, busy, ended, disposed;

    private sealed class Pending(EncoderFrame frame, bool key)
    {
        public EncoderFrame Frame { get; } = frame;
        public bool Key { get; } = key;
        public byte[]? Pixels { get; set; }
        public void Release()
        {
            if (Pixels is not { } pixels) return;
            Pixels = null;
            ArrayPool<byte>.Shared.Return(pixels, clearArray: true);
        }
    }

    public H264Encoder(int width, int height, int fps) : this(width, height, fps, CancellationToken.None) { }

    public H264Encoder(int width, int height, int fps, CancellationToken token)
        : this(width, height, fps, token, EncoderPreference.PreferHardware) { }

    internal H264Encoder(int width, int height, int fps, CancellationToken token, EncoderPreference preference)
        : this(width, height, fps, token, preference,
            i => MfEncoderBackend.OpenHardware(width, height, fps, i, token),
            () => MfEncoderBackend.OpenSoftware(width, height, fps, token)) { }

    internal H264Encoder(int width, int height, int fps, CancellationToken token, EncoderPreference preference,
        Func<int, IEncoderBackend?> openHardware, Func<IEncoderBackend> openSoftware)
    {
        BgraFrames.CheckProfile(width, height, fps);
        (this.width, this.height, this.fps, this.token) = (width, height, fps, token);
        (this.preference, this.openHardware, this.openSoftware) = (preference, openHardware, openSoftware);
        backend = Open(0);
    }

    public bool IsHardwareAccelerated => backend?.NextIndex != null;

    private IEncoderBackend Open(int? start)
    {
        token.ThrowIfCancellationRequested();
        if (start.HasValue && preference != EncoderPreference.SoftwareOnly)
        {
            try
            {
                var candidate = openHardware(start.Value);
                if (candidate != null) return candidate;
            }
            catch (Exception ex) when (preference != EncoderPreference.HardwareOnly && IsCodecError(ex)) { }
        }
        token.ThrowIfCancellationRequested();
        if (preference == EncoderPreference.HardwareOnly)
            throw new NotSupportedException("Mos apparat H.264 kodlovchisi topilmadi.");
        return openSoftware();
    }

    private static bool IsCodecError(Exception ex) => ex is SharpGenException or COMException or
        InvalidDataException or VideoStreamException or TimeoutException or NotSupportedException;

    public bool TryRequestKeyFrame()
    {
        EnsureReady();
        busy = true;
        try
        {
            var accepted = backend!.TryRequestKeyFrame();
            request |= accepted;
            return accepted;
        }
        finally { busy = false; }
    }

    public void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)
    {
        BgraFrames.CheckLayout(width, height, stride, bgra.Length);
        Enter(emit);
        try
        {
            var at = checked(index * TimeSpan.TicksPerSecond) / fps;
            var frame = new EncoderFrame(at, checked((index + 1) * TimeSpan.TicksPerSecond) / fps - at);
            var item = new Pending(frame, request);
            request = false;
            if (pending.Count >= MaxDelayedFrames)
                throw new InvalidDataException("Kodek juda ko‘p kadr ushlab qoldi.");
            pending.Enqueue(item);
            if (IsHardwareAccelerated)
            {
                // Faqat hali chiqarilmagan tasvirlar saqlanadi. Satr oralig‘idagi begona baytlar olinmaydi.
                int rowSize = width * 4;
                item.Pixels = ArrayPool<byte>.Shared.Rent(rowSize * height);
                for (int y = 0; y < height; y++)
                    bgra.Slice(y * stride, rowSize).CopyTo(item.Pixels.AsSpan(y * rowSize));
            }
            index++;
            try
            {
                if (IsHardwareAccelerated && pending.Count > MaxHardwareDelay)
                    throw new InvalidDataException("Apparat kodlovchisining kadr navbati to‘ldi.");
                backend!.Encode(bgra, stride, frame, output);
                Validate(false);
            }
            catch (Exception ex) when (CanReplace(ex)) { Recover(false); }
            Deliver(emit);
        }
        catch { Stop(); throw; }
        finally { busy = false; }
    }

    public void Drain(Action<byte[]> emit)
    {
        Enter(emit);
        ended = true;
        try
        {
            try { backend!.Drain(output); Validate(true); }
            catch (Exception ex) when (CanReplace(ex)) { Recover(true); }
            Deliver(emit);
        }
        catch { Stop(); throw; }
        finally { busy = false; }
    }

    private bool CanReplace(Exception ex) => !token.IsCancellationRequested && IsHardwareAccelerated &&
        preference == EncoderPreference.PreferHardware && IsCodecError(ex);

    private void Recover(bool drain)
    {
        while (true)
        {
            // Birinchi AU’dan keyin nosoz apparatni almashtirishda bevosita dasturiy kodek tanlanadi.
            int? next = !published && pending.Count <= MaxHardwareDelay ? backend!.NextIndex : null;
            output.Clear();
            var previous = backend!;
            backend = null;
            previous.Dispose();
            backend = Open(next);
            first = true;
            try
            {
                foreach (var p in pending)
                {
                    token.ThrowIfCancellationRequested();
                    if (p.Key) backend.TryRequestKeyFrame();
                    backend.Encode(p.Pixels.AsSpan(0, width * height * 4), width * 4, p.Frame, output);
                    if (!IsHardwareAccelerated) p.Release();
                }
                if (drain) backend.Drain(output);
                Validate(drain);
                return;
            }
            catch (Exception ex) when (CanReplace(ex)) { }
        }
    }

    private void Validate(bool drain)
    {
        token.ThrowIfCancellationRequested();
        if (output.Count > pending.Count || (drain && output.Count != pending.Count))
            throw new InvalidDataException("Chiqishdagi kadrlar soni kirishga mos kelmadi.");
        using var frames = pending.GetEnumerator();
        for (int i = 0; i < output.Count; i++)
        {
            frames.MoveNext();
            if (output[i].Time != frames.Current.Frame.Time)
                throw new InvalidDataException("Kodek chiqish kadrining vaqti yoki tartibi o‘zgardi.");
            if (first && i == 0)
            {
                // Tomoshabinning mavjud SPS/PPS holatiga tayanmaydigan boshlanish nuqtasi.
                var profile = DecoderHeaders.Validate(output[i].Unit, null);
                if (profile.Width != width || profile.Height != height)
                    throw new InvalidDataException("Yangi kodekning birinchi IDR o‘lchami mos emas.");
            }
        }
    }

    private void Deliver(Action<byte[]> emit)
    {
        // Iste’molchi xatosi kodek tanlash yo‘liga kirmaydi. Chaqirilgan callback takrorlanmaydi.
        foreach (var encoded in output)
        {
            token.ThrowIfCancellationRequested();
            pending.Dequeue().Release();
            first = false;
            published = true;
            emit(encoded.Unit);
        }
        output.Clear();
    }

    private void Stop()
    {
        ended = true;
        while (pending.TryDequeue(out var p)) p.Release();
        output.Clear();
    }

    private void EnsureReady()
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        if (Environment.CurrentManagedThreadId != owner || busy || ended)
            throw new InvalidOperationException("Kodlovchi faqat egasi bo‘lgan oqimda, ketma-ket ishlaydi.");
        token.ThrowIfCancellationRequested();
    }

    private void Enter(Action<byte[]> emit)
    {
        EnsureReady();
        ArgumentNullException.ThrowIfNull(emit);
        busy = true;
    }

    public void Dispose()
    {
        if (disposed) return;
        if (Environment.CurrentManagedThreadId != owner || busy)
            throw new InvalidOperationException("Kodlovchini chaqiruv tugagach egasi yopishi kerak.");
        disposed = true;
        Stop();
        backend?.Dispose();
        backend = null;
    }
}
