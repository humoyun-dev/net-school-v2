using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using System.Runtime.Versioning;
using SharpGen.Runtime;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
internal static class MfSoftware
{
    internal const int MaxNativeBuffer = 8 << 20;
    private static readonly Guid CodecApi = new("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");

    internal static void StartPlatform()
    {
        Marshal.ThrowExceptionForHR(CoInitializeEx(0, 0)); // MTA; S_FALSE uchun ham CoUninitialize kerak.
        try { MFStartup(useLightVersion: true).CheckError(); }
        catch { CoUninitialize(); throw; }
    }

    internal static void StopPlatform()
    {
        try { MFShutdown().CheckError(); }
        finally { CoUninitialize(); }
    }

    internal static IMFTransform Open(Guid clsid)
    {
        StartPlatform();
        try
        {
            var iid = typeof(IMFTransform).GUID;
            Marshal.ThrowExceptionForHR(CoCreateInstance(in clsid, 0, 1, in iid, out var pointer));
            return new IMFTransform(pointer);
        }
        catch { StopPlatform(); throw; }
    }

    internal static void Close(IMFTransform transform)
    {
        try { transform.Dispose(); }
        finally { StopPlatform(); }
    }

    // Media turlarini berishdan oldin chaqiriladi, ixtiyoriy: MFT sozlamani bilmasa odatdagidek ishlaydi.
    internal static void TrySetLowLatency(IMFTransform transform)
    {
        try
        {
            using var attributes = transform.Attributes;
            _ = attributes?.Set(SinkWriterAttributeKeys.LowLatency, 1u); // MF_LOW_LATENCY: BOOL qiymati UINT32 sifatida saqlanadi.
        }
        catch (SharpGenException) { /* Ayrim MFT larda atributlar ombori yo‘q. */ }
    }

    internal static unsafe void TrySetEncoderLowLatency(IMFTransform transform)
    {
        TrySetLowLatency(transform);
        var key = SinkWriterAttributeKeys.LowLatency;
        if (transform.QueryInterface(CodecApi, out var codec).Failure || codec == 0) return;
        try
        {
            // ICodecAPI::SetValue: ayni GUID, ammo H.264 kodlovchi bu yerda VT_BOOL talab qiladi.
            var setValue = (delegate* unmanaged[Stdcall]<nint, Guid*, ComVariant*, int>)(*(nint**)codec)[9];
            var value = ComVariant.Create(true);
            _ = setValue(codec, &key, &value);
        }
        finally { Marshal.Release(codec); }
    }

    internal static IMFMediaBuffer Allocate(int size, int alignment)
    {
        if (size is <= 0 or > MaxNativeBuffer || alignment is < 0 or > 512)
            throw new NotSupportedException("MFT bufer talabi chegaradan tashqarida.");
        return MFCreateAlignedMemoryBuffer(size, 511); // MF_512_BYTE_ALIGNMENT
    }

    internal static Result Output(IMFTransform transform, OutputStreamInfo info, int minimum, out IMFSample? sample, int streamId = 0)
    {
        bool provides = (info.Flags & (int)OutputStreamInfoFlags.OutputStreamProvidesSamples) != 0;
        using var target = provides ? null : MFCreateSample();
        if (target != null)
        {
            using var memory = Allocate(Math.Max(info.Size, minimum), info.Alignment);
            target.AddBuffer(memory);
        }
        var output = new OutputDataBuffer { StreamID = streamId, Sample = target! };
        var result = transform.ProcessOutput(0, 1, ref output, out _);
        using var events = output.Events;
        sample = output.Sample;
        // Vortice 3.9 qaytgan pSample uchun yangi wrapper yaratadi. MFT biz bergan namunani AddRef qilmaydi.
        if (sample != null && target != null && sample.NativePointer == target.NativePointer)
            Marshal.AddRef(sample.NativePointer);
        return result;
    }

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoInitializeEx(nint reserved, uint coInit);
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoUninitialize();
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(in Guid clsid, nint outer, uint context, in Guid iid, out nint result);
}
