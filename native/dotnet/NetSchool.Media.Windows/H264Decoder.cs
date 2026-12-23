using System.Buffers.Binary;
using System.Runtime.Versioning;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;
using Keys = Vortice.MediaFoundation.MediaTypeAttributeKeys;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
public sealed class H264Decoder : IDisposable
{
    private const int NeedMoreInput = unchecked((int)0xC00D6D72);
    private const int StreamChange = unchecked((int)0xC00D6D61);
    private const int AttributeMissing = unchecked((int)0xC00D36E6);
    // Faqat nominal: MFT vaqt tamg'alarini o'zgartirmay qaytaradi, kadr esa ochilishi bilan chiziladi.
    private const int Fps = 30;
    private readonly int owner = Environment.CurrentManagedThreadId;
    private IMFTransform? transform;
    private DecoderProfile? active;
    private InputStreamInfo inputInfo;
    private OutputStreamInfo outputInfo;
    private Nv12Frame layout;
    private long index;
    private int pending;
    private bool busy, ended, disposed;

    public H264Decoder()
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows Media Foundation kerak.");
        transform = OpenDecoder();
    }

    private static IMFTransform OpenDecoder() =>
        MfSoftware.Open(new Guid("62ce7e72-4c71-4d20-b15d-452831a87d9d")); // CMSH264DecoderMFT

    public void Decode(ReadOnlySpan<byte> annexB, Action<int, int, byte[]> onFrame)
    {
        Enter(onFrame);
        try
        {
            var profile = DecoderHeaders.Validate(annexB, active);
            if (active != profile)
            {
                if (active != null)
                {
                    FinishStream(onFrame);
                    Release();
                    transform = OpenDecoder();
                }
                Configure(profile);
            }

            if (pending >= 16) throw new InvalidDataException("Dekoder 16 ta kadrni ushlab qoldi.");
            using (var sample = MFCreateSample())
            using (var buffer = MfSoftware.Allocate(Math.Max(inputInfo.Size, annexB.Length), inputInfo.Alignment))
            {
                CopyInput(annexB, buffer);
                sample.AddBuffer(buffer);
                long time = checked(index * TimeSpan.TicksPerSecond) / Fps;
                sample.SampleTime = time;
                sample.SampleDuration = checked((index + 1) * TimeSpan.TicksPerSecond) / Fps - time;
                transform!.ProcessInput(0, sample, 0);
            }
            index++;
            pending++;
            Pull(onFrame);
        }
        catch { ended = true; throw; }
        finally { busy = false; }
    }

    private static unsafe void CopyInput(ReadOnlySpan<byte> bytes, IMFMediaBuffer buffer)
    {
        buffer.Lock(out var pointer, out int capacity, out _);
        try { bytes.CopyTo(new Span<byte>((void*)pointer, capacity)); }
        finally { buffer.Unlock(); }
        buffer.CurrentLength = bytes.Length;
    }

    private void Configure(DecoderProfile profile)
    {
        // Brauzer o'zgarmagan ekranda 1-2 soniyada bitta kadr yuboradi: dekoder bir nechtasini ushlasa, yangi sahifa soniyalab kechikardi.
        if (!profile.Reorders) MfSoftware.TrySetLowLatency(transform!);
        using var type = MFCreateMediaType();
        type.Set(Keys.MajorType, MediaTypeGuids.Video).CheckError();
        type.Set(Keys.Subtype, VideoFormatGuids.H264).CheckError();
        type.Set(Keys.FrameSize, ((ulong)profile.Width << 32) | (uint)profile.Height).CheckError();
        type.Set(Keys.FrameRate, ((ulong)Fps << 32) | 1).CheckError();
        type.Set(Keys.InterlaceMode, 2u).CheckError();
        type.Set(Keys.PixelAspectRatio, (1UL << 32) | 1).CheckError();
        transform!.SetInputType(0, type, 0);
        active = profile;
        SetOutput();
        inputInfo = transform.GetInputStreamInfo(0);
        transform.ProcessMessage(TMessageType.MessageNotifyBeginStreaming, 0);
        transform.ProcessMessage(TMessageType.MessageNotifyStartOfStream, 0);
        index = 0;
    }

    private void SetOutput()
    {
        var profile = active!.Value;
        for (int i = 0; i < 16; i++)
        {
            using var type = transform!.GetOutputAvailableType(0, i);
            if (type.GetGUID(Keys.MajorType) != MediaTypeGuids.Video || type.GetGUID(Keys.Subtype) != VideoFormatGuids.NV12)
                continue;
            ReadLayout(type, profile);
            transform.SetOutputType(0, type, 0);
            using var negotiated = transform.GetOutputCurrentType(0);
            layout = ReadLayout(negotiated, profile);
            outputInfo = transform.GetOutputStreamInfo(0);
            if (outputInfo.Size is < 0 or > MfSoftware.MaxNativeBuffer) throw new InvalidDataException("NV12 buferi katta.");
            return;
        }
        throw new NotSupportedException("Dekoder NV12 formatini taklif qilmadi.");
    }

    private static Nv12Frame ReadLayout(IMFMediaType type, DecoderProfile profile)
    {
        ulong size = type.GetUInt64(Keys.FrameSize);
        var status = type.GetUInt32(Keys.DefaultStride, out uint stride);
        if (status.Code == AttributeMissing) stride = (uint)(size >> 32);
        else status.CheckError();
        var frame = Nv12Frame.Layout(profile, size, stride);
        CheckAperture(type, Keys.MinimumDisplayAperture, frame);
        CheckAperture(type, Keys.GeometricAperture, frame);
        return frame;
    }

    private static void CheckAperture(IMFMediaType type, Guid key, Nv12Frame frame)
    {
        var status = type.GetBlobSize(key, out uint size);
        if (status.Code == AttributeMissing) return;
        status.CheckError();
        if (size != 16) throw new InvalidDataException("MFVideoArea uzunligi yaroqsiz.");
        Span<byte> area = stackalloc byte[16];
        type.GetBlob(key, area).CheckError();
        int width = BinaryPrimitives.ReadInt32LittleEndian(area[8..]), rows = BinaryPrimitives.ReadInt32LittleEndian(area[12..]);
        if (BinaryPrimitives.ReadInt64LittleEndian(area) != 0 ||
            (width != frame.Width && width != frame.StorageWidth) ||
            (rows != frame.Height && rows != frame.StorageRows))
            throw new InvalidDataException("NV12 ko'rinadigan sohasi SPS ga mos kelmadi.");
    }

    private void Pull(Action<int, int, byte[]> onFrame)
    {
        bool retried = false;
        while (true)
        {
            var result = MfSoftware.Output(transform!, outputInfo, layout.BufferSize, out var sample);
            using var returned = sample;
            if (result.Code == NeedMoreInput) return;
            if (result.Code == StreamChange && !retried)
            {
                SetOutput();
                retried = true;
                continue;
            }
            result.CheckError();
            if (pending == 0 || returned == null || returned.TotalLength is <= 0 or > MfSoftware.MaxNativeBuffer)
                throw new InvalidDataException("Dekoder chiqishi chegaradan oshdi.");
            var pixels = ReadFrame(returned);
            pending--;
            onFrame(layout.Width, layout.Height, pixels);
        }
    }

    private unsafe byte[] ReadFrame(IMFSample sample)
    {
        using var buffer = sample.ConvertToContiguousBuffer();
        buffer.Lock(out var pointer, out int capacity, out int length);
        try
        {
            if (length <= 0 || length > capacity || length > MfSoftware.MaxNativeBuffer)
                throw new InvalidDataException("Dekoder chiqish buferi yaroqsiz.");
            return layout.ToBgra(new ReadOnlySpan<byte>((void*)pointer, length));
        }
        finally { buffer.Unlock(); }
    }

    public void Drain(Action<int, int, byte[]> onFrame)
    {
        Enter(onFrame);
        ended = true;
        try { if (active != null) FinishStream(onFrame); }
        finally { busy = false; }
    }

    private void FinishStream(Action<int, int, byte[]> onFrame)
    {
        transform!.ProcessMessage(TMessageType.MessageNotifyEndOfStream, 0);
        transform.ProcessMessage(TMessageType.MessageCommandDrain, 0);
        Pull(onFrame);
        if (pending != 0) throw new InvalidDataException("Dekoder barcha kadrlarni qaytarmadi.");
        transform.ProcessMessage(TMessageType.MessageNotifyEndStreaming, 0);
    }

    private void Enter(Action<int, int, byte[]> onFrame)
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        if (Environment.CurrentManagedThreadId != owner || busy || ended)
            throw new InvalidOperationException("Dekoder faqat egasi bo'lgan oqimda, ketma-ket ishlaydi.");
        ArgumentNullException.ThrowIfNull(onFrame);
        busy = true;
    }

    private void Release()
    {
        var current = transform;
        transform = null;
        if (current != null) MfSoftware.Close(current);
    }

    public void Dispose()
    {
        if (disposed) return;
        if (Environment.CurrentManagedThreadId != owner || busy)
            throw new InvalidOperationException("Dekoderni chaqiruv tugagach egasi yopishi kerak.");
        disposed = true;
        Release();
    }
}
