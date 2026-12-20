using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using SharpGen.Runtime;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
internal static class MfSoftware
{
    internal const int MaxNativeBuffer = 8 << 20;

    internal static IMFTransform Open(Guid clsid)
    {
        Marshal.ThrowExceptionForHR(CoInitializeEx(0, 0)); // MTA; S_FALSE uchun ham CoUninitialize kerak.
        try
        {
            MFStartup(useLightVersion: true).CheckError();
            try
            {
                var iid = typeof(IMFTransform).GUID;
                Marshal.ThrowExceptionForHR(CoCreateInstance(in clsid, 0, 1, in iid, out var pointer));
                return new IMFTransform(pointer);
            }
            catch { MFShutdown(); throw; }
        }
        catch { CoUninitialize(); throw; }
    }

    internal static void Close(IMFTransform transform)
    {
        try { transform.Dispose(); }
        finally
        {
            try { MFShutdown().CheckError(); }
            finally { CoUninitialize(); }
        }
    }

    internal static IMFMediaBuffer Allocate(int size, int alignment)
    {
        if (size is <= 0 or > MaxNativeBuffer || alignment is < 0 or > 512)
            throw new NotSupportedException("MFT bufer talabi chegaradan tashqarida.");
        return MFCreateAlignedMemoryBuffer(size, 511); // MF_512_BYTE_ALIGNMENT
    }

    internal static Result Output(IMFTransform transform, OutputStreamInfo info, int minimum, out IMFSample? sample)
    {
        bool provides = (info.Flags & (int)OutputStreamInfoFlags.OutputStreamProvidesSamples) != 0;
        using var target = provides ? null : MFCreateSample();
        if (target != null)
        {
            using var memory = Allocate(Math.Max(info.Size, minimum), info.Alignment);
            target.AddBuffer(memory);
        }
        var output = new OutputDataBuffer { Sample = target! };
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
