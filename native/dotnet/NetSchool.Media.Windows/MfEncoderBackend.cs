using System.Runtime.Versioning;
using SharpGen.Runtime;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;
using Keys = Vortice.MediaFoundation.MediaTypeAttributeKeys;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
internal sealed class MfEncoderBackend : IEncoderBackend
{
    private const int NeedMoreInput = unchecked((int)0xC00D6D72);
    private const int StreamChange = unchecked((int)0xC00D6D61);
    private readonly int width, height, fps, inputId, outputId;
    private readonly CancellationToken token;
    private readonly IMFTransform transform;
    private readonly MfHardware? hardware;
    private readonly EncoderEventPump? pump;
    private readonly InputStreamInfo inputInfo;
    private OutputStreamInfo outputInfo;
    private byte[]? sequenceHeader;
    private int pending;
    private bool firstInput = true;

    public int? NextIndex => hardware?.NextIndex;

    internal static IEncoderBackend? OpenHardware(int width, int height, int fps, int start, CancellationToken token)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows Media Foundation kerak.");
        MfEncoderBackend? configured = null;
        var selected = MfHardware.TryOpen(start,
            lease => configured = new MfEncoderBackend(width, height, fps, token, lease.Transform, lease), token);
        return selected == null ? null : configured;
    }

    internal static IEncoderBackend OpenSoftware(int width, int height, int fps, CancellationToken token)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows Media Foundation kerak.");
        var transform = MfSoftware.Open(new Guid("6ca50344-051a-4ded-9779-a43305165e35"));
        try
        {
            MfSoftware.TrySetEncoderLowLatency(transform);
            return new MfEncoderBackend(width, height, fps, token, transform, null);
        }
        catch { MfSoftware.Close(transform); throw; }
    }

    private MfEncoderBackend(int width, int height, int fps, CancellationToken token, IMFTransform transform, MfHardware? hardware)
    {
        (this.width, this.height, this.fps, this.token) = (width, height, fps, token);
        (this.transform, this.hardware) = (transform, hardware);
        if (hardware != null)
        {
            transform.GetStreamCount(out int inputs, out int outputs);
            if (inputs != 1 || outputs != 1) throw new NotSupportedException("Bitta kirish va chiqish oqimi kerak.");
            int[] ins = new int[1], outs = new int[1];
            try { transform.GetStreamIDs(1, ins, 1, outs); }
            catch (SharpGenException e) when (e.ResultCode.Code == unchecked((int)0x80004001)) { }
            (inputId, outputId) = (ins[0], outs[0]);
            pump = new EncoderEventPump(Poll, token);
        }
        using var output = CreateType(VideoFormatGuids.H264);
        output.Set(Keys.AvgBitrate, width == 1280 ? 3_000_000u : 6_000_000u).CheckError();
        output.Set(Keys.Mpeg2Profile, 66u).CheckError();
        using var input = CreateType(VideoFormatGuids.NV12);
        input.Set(Keys.DefaultStride, (uint)width).CheckError();
        input.Set(Keys.SampleSize, (uint)Nv12Length).CheckError();
        SetTypes(input, output);
        inputInfo = transform.GetInputStreamInfo(inputId);
        outputInfo = transform.GetOutputStreamInfo(outputId);
        token.ThrowIfCancellationRequested();
        transform.ProcessMessage(TMessageType.MessageNotifyBeginStreaming, 0);
        transform.ProcessMessage(TMessageType.MessageNotifyStartOfStream, 0);
        // Birinchi haqiqiy NeedInput saqlanadi. Hali kadr olmagan kodek chiqish bera olmaydi.
        pump?.WaitForInput(() => throw new InvalidDataException("MFT kirishsiz chiqish so‘radi."));
    }

    private int Nv12Length => width * height * 3 / 2;

    private void SetTypes(IMFMediaType input, IMFMediaType output)
    {
        try { transform.SetOutputType(outputId, output, 0); }
        catch (SharpGenException) when (hardware != null)
        {
            // Ayrim apparat MFT’lari chiqishdan avval NV12 kirish turini talab qiladi.
            transform.SetInputType(inputId, input, 0);
            transform.SetOutputType(outputId, output, 0);
            return;
        }
        transform.SetInputType(inputId, input, 0);
    }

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
            type.Set(Keys.InterlaceMode, 2u).CheckError();
            type.Set(Keys.YuvMatrix, 1u).CheckError();
            type.Set(Keys.VideoNominalRange, 2u).CheckError();
            return type;
        }
        catch { type.Dispose(); throw; }
    }

    public bool TryRequestKeyFrame() => CodecKeyFrame.TryRequest(transform);

    public void Encode(ReadOnlySpan<byte> bgra, int stride, EncoderFrame frame, List<EncodedFrame> output)
    {
        token.ThrowIfCancellationRequested();
        pump?.BeforeInput(() => ReadAsyncOutput(output));
        token.ThrowIfCancellationRequested();
        using (var sample = hardware?.GpuInput is { } gpu
            ? gpu.CreateSample(bgra, stride, width, height, transform, inputId)
            : CreateCpuSample(bgra, stride))
        {
            sample.SampleTime = frame.Time;
            sample.SampleDuration = frame.Duration;
            token.ThrowIfCancellationRequested();
            if (firstInput) CodecKeyFrame.TryRequest(transform);
            transform.ProcessInput(inputId, sample, 0);
            firstInput = false;
        }
        pending++;
        if (pump != null) pump.AfterInput(() => ReadAsyncOutput(output));
        else Pull(output, false);
    }

    private unsafe IMFSample CreateCpuSample(ReadOnlySpan<byte> bgra, int stride)
    {
        using var buffer = MfSoftware.Allocate(Math.Max(Nv12Length, inputInfo.Size), inputInfo.Alignment);
        buffer.Lock(out var pointer, out int capacity, out _);
        try
        {
            if (capacity < Nv12Length) throw new InvalidDataException("NV12 buferi kichik.");
            BgraFrames.ToNv12(bgra, stride, width, height, new Span<byte>((void*)pointer, Nv12Length));
        }
        finally { buffer.Unlock(); }
        buffer.CurrentLength = Nv12Length;
        var sample = MFCreateSample();
        try { sample.AddBuffer(buffer); return sample; }
        catch { sample.Dispose(); throw; }
    }

    private EncoderEvent Poll()
    {
        IMFMediaEvent e;
        try { e = hardware!.Events.GetEvent(1); } // MF_EVENT_FLAG_NO_WAIT
        catch (SharpGenException ex) when (ex.ResultCode == Vortice.MediaFoundation.ResultCode.NoEventsAvailable)
        {
            return EncoderEvent.None;
        }
        using (e)
        {
            e.Status.CheckError();
            return e.EventType switch
            {
                MediaEventTypes.TransformNeedInput when e.GetUInt32(EventAttributeKeys.TransformInputStreamId) == (uint)inputId => EncoderEvent.NeedInput,
                MediaEventTypes.TransformNeedInput or MediaEventTypes.Error => throw new InvalidDataException("MFT hodisasi yaroqsiz."),
                MediaEventTypes.TransformHaveOutput => EncoderEvent.HaveOutput,
                MediaEventTypes.TransformDrainComplete => EncoderEvent.DrainComplete,
                _ => EncoderEvent.Other
            };
        }
    }

    public void Drain(List<EncodedFrame> output)
    {
        token.ThrowIfCancellationRequested();
        transform.ProcessMessage(TMessageType.MessageNotifyEndOfStream, (nuint)inputId);
        transform.ProcessMessage(TMessageType.MessageCommandDrain, 0);
        if (pump != null) pump.Drain(() => ReadAsyncOutput(output));
        else Pull(output, true);
        if (pending != 0) throw new InvalidDataException("Kodek barcha kadrlarni qaytarmadi.");
        transform.ProcessMessage(TMessageType.MessageNotifyEndStreaming, 0);
    }

    private void ReadAsyncOutput(List<EncodedFrame> output)
    {
        int result = ReadOutput(output);
        if (result == StreamChange) ResetOutputType();
        else new Result(result).CheckError();
    }

    private void Pull(List<EncodedFrame> output, bool drain)
    {
        bool changed = false;
        while (pending > 0 || drain)
        {
            int result = ReadOutput(output);
            if (result == NeedMoreInput) return;
            if (result == StreamChange && !changed)
            {
                ResetOutputType();
                changed = true;
                continue;
            }
            new Result(result).CheckError();
        }
    }

    private int ReadOutput(List<EncodedFrame> output)
    {
        token.ThrowIfCancellationRequested();
        var result = MfSoftware.Output(transform, outputInfo, AnnexB.MaxUnit, out var sample, outputId);
        using var returned = sample;
        if (result.Failure) return result.Code;
        if (pending == 0 || sample == null || sample.TotalLength is <= 0 or > AnnexB.MaxUnit)
            throw new InvalidDataException("MFT chiqish namunasi chegaradan tashqarida.");
        output.Add(new EncodedFrame(sample.SampleTime, ReadUnit(sample)));
        pending--;
        return result.Code;
    }

    private void ResetOutputType()
    {
        using var type = transform.GetOutputAvailableType(outputId, 0);
        if (type.GetGUID(Keys.MajorType) != MediaTypeGuids.Video || type.GetGUID(Keys.Subtype) != VideoFormatGuids.H264 ||
            type.GetUInt64(Keys.FrameSize) != (((ulong)width << 32) | (uint)height) ||
            type.GetUInt64(Keys.FrameRate) != (((ulong)fps << 32) | 1))
            throw new NotSupportedException("MFT boshqa chiqish profilini so‘radi.");
        transform.SetOutputType(outputId, type, 0);
        outputInfo = transform.GetOutputStreamInfo(outputId);
        sequenceHeader = null;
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
        using var type = transform.GetOutputCurrentType(outputId);
        var size = type.GetBlobSize(Keys.MpegSequenceHeader);
        if (size is 0 or > AnnexB.MaxHeader) throw new InvalidDataException("SPS/PPS hajmi yaroqsiz.");
        var header = new byte[size];
        type.GetBlob(Keys.MpegSequenceHeader, header).CheckError();
        return sequenceHeader = header;
    }

    public void Dispose()
    {
        if (hardware != null) hardware.Dispose();
        else MfSoftware.Close(transform);
    }
}
