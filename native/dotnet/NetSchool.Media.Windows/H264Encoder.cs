using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;
using Keys = Vortice.MediaFoundation.MediaTypeAttributeKeys;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
public sealed class H264Encoder : IDisposable
{
    private const int NeedMoreInput = unchecked((int)0xC00D6D72);
    private const int StreamChange = unchecked((int)0xC00D6D61);
    private const int MaxDelayedFrames = 16;
    private const int MaxNativeBuffer = 8 << 20;
    private readonly int owner = Environment.CurrentManagedThreadId;
    private readonly int width, height, fps;
    private readonly IMFTransform transform;
    private readonly InputStreamInfo inputInfo;
    private OutputStreamInfo outputInfo;
    private byte[]? sequenceHeader;
    private long index;
    private int pending;
    private bool busy, ended, disposed;

    public H264Encoder(int width, int height, int fps)
    {
        BgraFrames.CheckProfile(width, height, fps);
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows Media Foundation kerak.");
        (this.width, this.height, this.fps) = (width, height, fps);
        Marshal.ThrowExceptionForHR(CoInitializeEx(0, 0)); // MTA; S_FALSE ham CoUninitialize talab qiladi.
        try
        {
            MFStartup(useLightVersion: true).CheckError();
            try
            {
                var clsid = new Guid("6ca50344-051a-4ded-9779-a43305165e35"); // CMSH264EncoderMFT
                var iid = typeof(IMFTransform).GUID;
                Marshal.ThrowExceptionForHR(CoCreateInstance(in clsid, 0, 1, in iid, out var pointer));
                transform = new IMFTransform(pointer);
                try
                {
                    using var output = CreateType(VideoFormatGuids.H264);
                    output.Set(Keys.AvgBitrate, width == 1280 ? 3_000_000u : 6_000_000u).CheckError();
                    output.Set(Keys.Mpeg2Profile, 66u).CheckError(); // H.264 Baseline
                    transform.SetOutputType(0, output, 0);
                    using var input = CreateType(VideoFormatGuids.NV12);
                    input.Set(Keys.DefaultStride, (uint)width).CheckError();
                    input.Set(Keys.SampleSize, (uint)Nv12Length).CheckError();
                    transform.SetInputType(0, input, 0);
                    inputInfo = transform.GetInputStreamInfo(0);
                    outputInfo = transform.GetOutputStreamInfo(0);
                    transform.ProcessMessage(TMessageType.MessageNotifyBeginStreaming, 0);
                    transform.ProcessMessage(TMessageType.MessageNotifyStartOfStream, 0);
                }
                catch { transform.Dispose(); throw; }
            }
            catch { MFShutdown(); throw; }
        }
        catch { CoUninitialize(); throw; }
    }

    private int Nv12Length => width * height * 3 / 2;

    private IMFMediaType CreateType(Guid subtype)
    {
        var type = MFCreateMediaType();
        try
        {
            type.Set(Keys.MajorType, MediaTypeGuids.Video).CheckError();
            type.Set(Keys.Subtype, subtype).CheckError();
            type.Set(Keys.FrameSize, ((ulong)width << 32) | (uint)height).CheckError();
            type.Set(Keys.FrameRate, ((ulong)fps << 32) | 1).CheckError();
            type.Set(Keys.PixelAspectRatio, (1UL << 32) | 1).CheckError();
            type.Set(Keys.InterlaceMode, 2u).CheckError(); // MFVideoInterlace_Progressive
            type.Set(Keys.YuvMatrix, 1u).CheckError(); // MFVideoTransferMatrix_BT709
            type.Set(Keys.VideoNominalRange, 2u).CheckError(); // MFNominalRange_16_235
            return type;
        }
        catch { type.Dispose(); throw; }
    }

    public void Encode(ReadOnlySpan<byte> bgra, int stride, Action<byte[]> emit)
    {
        BgraFrames.CheckLayout(width, height, stride, bgra.Length);
        Enter(emit);
        try
        {
            if (pending >= MaxDelayedFrames) throw new InvalidDataException("Kodek juda ko'p kadr ushlab qoldi.");
            using (var sample = MFCreateSample())
            using (var buffer = Allocate(Math.Max(Nv12Length, inputInfo.Size), inputInfo.Alignment))
            {
                WriteFrame(buffer, bgra, stride);
                sample.AddBuffer(buffer);
                long start = checked(index * TimeSpan.TicksPerSecond) / fps;
                sample.SampleTime = start;
                sample.SampleDuration = checked((index + 1) * TimeSpan.TicksPerSecond) / fps - start;
                transform.ProcessInput(0, sample, 0);
            }
            index++;
            pending++;
            Pull(emit);
        }
        catch { ended = true; throw; }
        finally { busy = false; }
    }

    private unsafe void WriteFrame(IMFMediaBuffer buffer, ReadOnlySpan<byte> bgra, int stride)
    {
        buffer.Lock(out var pointer, out int capacity, out _);
        try
        {
            if (capacity < Nv12Length) throw new InvalidDataException("NV12 buferi kichik.");
            BgraFrames.ToNv12(bgra, stride, width, height, new Span<byte>((void*)pointer, Nv12Length));
        }
        finally { buffer.Unlock(); }
        buffer.CurrentLength = Nv12Length;
    }

    public void Drain(Action<byte[]> emit)
    {
        Enter(emit);
        ended = true;
        try
        {
            transform.ProcessMessage(TMessageType.MessageNotifyEndOfStream, 0);
            transform.ProcessMessage(TMessageType.MessageCommandDrain, 0);
            Pull(emit);
            if (pending != 0) throw new InvalidDataException("Kodek barcha kadrlarni qaytarmadi.");
            transform.ProcessMessage(TMessageType.MessageNotifyEndStreaming, 0);
        }
        finally { busy = false; }
    }

    private void Enter(Action<byte[]> emit)
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        if (Environment.CurrentManagedThreadId != owner || busy || ended)
            throw new InvalidOperationException("Kodlovchi faqat egasi bo'lgan oqimda, ketma-ket ishlaydi.");
        ArgumentNullException.ThrowIfNull(emit);
        busy = true;
    }

    private static IMFMediaBuffer Allocate(int size, int alignment)
    {
        if (size is <= 0 or > MaxNativeBuffer || alignment is < 0 or > 512)
            throw new NotSupportedException("MFT bufer talabi chegaradan tashqarida.");
        return MFCreateAlignedMemoryBuffer(size, 511); // MF_512_BYTE_ALIGNMENT
    }

    private void Pull(Action<byte[]> emit)
    {
        // Sinxron MFT: har muvaffaqiyatli chiqishda pending kamayadi; ichki navbat tashqariga ko'chirilmaydi.
        bool formatRetried = false;
        while (pending > 0 || ended)
        {
            bool provides = (outputInfo.Flags & (int)OutputStreamInfoFlags.OutputStreamProvidesSamples) != 0;
            using var target = provides ? null : MFCreateSample();
            if (target != null)
            {
                using var memory = Allocate(Math.Max(outputInfo.Size, AnnexB.MaxUnit), outputInfo.Alignment);
                target.AddBuffer(memory);
            }
            var output = new OutputDataBuffer { Sample = target! };
            var result = transform.ProcessOutput(0, 1, ref output, out _);
            using var events = output.Events;
            using var returned = output.Sample;
            // Vortice 3.9 qaytgan pSample uchun yangi wrapper yaratadi. Biz bergan pSample uchun MFT AddRef qilmaydi.
            if (returned != null && target != null && returned.NativePointer == target.NativePointer)
                Marshal.AddRef(returned.NativePointer);
            if (result.Code == NeedMoreInput) return;
            if (result.Code == StreamChange && !formatRetried)
            {
                // Kodek sarlavhani yangilashi mumkin. O'lcham, vaqt bazasi va H.264 turi qat'iy qoladi.
                using var type = transform.GetOutputAvailableType(0, 0);
                if (type.GetGUID(Keys.MajorType) != MediaTypeGuids.Video || type.GetGUID(Keys.Subtype) != VideoFormatGuids.H264 ||
                    type.GetUInt64(Keys.FrameSize) != (((ulong)width << 32) | (uint)height) ||
                    type.GetUInt64(Keys.FrameRate) != (((ulong)fps << 32) | 1))
                    throw new NotSupportedException("MFT boshqa chiqish profilini so'radi.");
                transform.SetOutputType(0, type, 0);
                outputInfo = transform.GetOutputStreamInfo(0);
                sequenceHeader = null;
                formatRetried = true;
                continue;
            }
            result.CheckError();
            if (pending == 0 || returned == null || returned.TotalLength is <= 0 or > AnnexB.MaxUnit)
                throw new InvalidDataException("MFT chiqish namunasi chegaradan tashqarida.");
            var unit = ReadUnit(returned);
            pending--;
            emit(unit);
        }
    }

    private unsafe byte[] ReadUnit(IMFSample sample)
    {
        using var buffer = sample.ConvertToContiguousBuffer();
        buffer.Lock(out var pointer, out int capacity, out int length);
        try
        {
            if (length <= 0 || length > capacity || length > AnnexB.MaxUnit)
                throw new InvalidDataException("MFT chiqish buferi yaroqsiz.");
            return AnnexB.AccessUnit(new ReadOnlySpan<byte>((void*)pointer, length), ReadHeader);
        }
        finally { buffer.Unlock(); }
    }

    private byte[] ReadHeader()
    {
        if (sequenceHeader != null) return sequenceHeader;
        using var type = transform.GetOutputCurrentType(0);
        var size = type.GetBlobSize(Keys.MpegSequenceHeader);
        if (size is 0 or > AnnexB.MaxHeader) throw new InvalidDataException("SPS/PPS hajmi yaroqsiz.");
        var header = new byte[size];
        type.GetBlob(Keys.MpegSequenceHeader, header).CheckError();
        return sequenceHeader = header;
    }

    public void Dispose()
    {
        if (disposed) return;
        if (Environment.CurrentManagedThreadId != owner || busy)
            throw new InvalidOperationException("Kodlovchini chaqiruv tugagach egasi yopishi kerak.");
        disposed = true;
        try { transform.Dispose(); }
        finally
        {
            try { MFShutdown().CheckError(); }
            finally { CoUninitialize(); }
        }
    }

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoInitializeEx(nint reserved, uint coInit);
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoUninitialize();
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(in Guid clsid, nint outer, uint context, in Guid iid, out nint result);
}
