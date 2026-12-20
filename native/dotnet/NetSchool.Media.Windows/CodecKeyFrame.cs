using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using System.Runtime.Versioning;
using Vortice.MediaFoundation;

namespace NetSchool.Media.Windows;

internal static class CodecKeyFrame
{
    private static readonly Guid CodecApi = new("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
    private static readonly Guid ForceKeyFrame = new("398c1b98-8353-475a-9ef2-8f265d260345");

    [SupportedOSPlatform("windows")]
    internal static bool TryRequest(IMFTransform transform)
    {
        var iid = CodecApi;
        if (Marshal.QueryInterface(transform.NativePointer, in iid, out var codec) != 0) return false;
        try { return SetValue(codec); }
        finally { Marshal.Release(codec); }
    }

    internal static unsafe bool SetValue(nint codec)
    {
        // icodecapi.h: IUnknown’dan so‘ng oltita metod, keyin ICodecAPI::SetValue.
        var setValue = (delegate* unmanaged[Stdcall]<nint, Guid*, ComVariant*, int>)(*(nint**)codec)[9];
        var property = ForceKeyFrame;
        var value = ComVariant.Create(1u); // ULONG / VT_UI4. Son uchun bo‘shatiladigan resurs yo‘q.
        return setValue(codec, &property, &value) == 0; // S_OK; S_FALSE faqat o‘qiladigan xossa.
    }
}
