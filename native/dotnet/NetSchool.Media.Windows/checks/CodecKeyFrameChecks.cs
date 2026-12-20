using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using NetSchool.Media.Windows;

internal static partial class Program
{
    // Mahalliy COM chaqiruvining argumentlari va HRESULT talqini. Media Foundation bu sinovda ishlamaydi.
    private static unsafe void KeyFrameContract()
    {
        nint* slots = stackalloc nint[10];
        slots[9] = (nint)(delegate* unmanaged[Stdcall]<nint, Guid*, ComVariant*, int>)&SetKeyFrameValue;
        nint* codec = stackalloc nint[2];
        codec[0] = (nint)slots;
        codec[1] = 0;
        Check(CodecKeyFrame.SetValue((nint)codec));
        codec[1] = 1; // S_FALSE
        Check(!CodecKeyFrame.SetValue((nint)codec));
        codec[1] = unchecked((int)0x80070057); // E_INVALIDARG
        Check(!CodecKeyFrame.SetValue((nint)codec));
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static unsafe int SetKeyFrameValue(nint codec, Guid* property, ComVariant* value)
    {
        if (*property != new Guid("398c1b98-8353-475a-9ef2-8f265d260345") ||
            value->VarType != VarEnum.VT_UI4 || value->As<uint>() != 1)
            return unchecked((int)0x80070057);
        return (int)((nint*)codec)[1];
    }
}
