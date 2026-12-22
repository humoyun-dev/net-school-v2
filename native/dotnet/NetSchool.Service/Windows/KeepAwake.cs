using System.ComponentModel;
using System.Runtime.InteropServices;

namespace NetSchool.Service;

// Go `keepawake`: sinf kompyuteri bo'sh turganda uxlamaydi (uyquda masofaviy ko'rish va bloklash ishlamaydi). Ekran o'chishi
// mumkin; foydalanuvchi bosgan "Sleep", quvvat tugmasi va qopqoq to'xtatilmaydi. So'rov jarayon bilan birga bekor bo'ladi
// (`powercfg /requests` da ko'rinadi).
internal static partial class KeepAwake
{
    // Dastak yopilsa so'rov ham bekor bo'ladi.
    public static unsafe IDisposable Hold(string reason)
    {
        fixed (char* text = reason)
        {
            var context = new ReasonContext { Flags = 1 /* POWER_REQUEST_CONTEXT_SIMPLE_STRING */, Reason = text };
            var raw = PowerCreateRequest(&context);
            if (raw == -1) throw new Win32Exception(Marshal.GetLastPInvokeError(), "PowerCreateRequest");
            var request = new KernelHandle(raw);
            if (PowerSetRequest(request, 1 /* PowerRequestSystemRequired */)) return request;
            var error = Marshal.GetLastPInvokeError();
            request.Dispose();
            throw new Win32Exception(error, "PowerSetRequest");
        }
    }

    // REASON_CONTEXT: union eng katta a'zosi (Detailed) o'lchamida.
    private unsafe struct ReasonContext
    {
        public uint Version, Flags;
        public char* Reason;
        public nint Reserved1, Reserved2;
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static unsafe partial nint PowerCreateRequest(ReasonContext* context);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PowerSetRequest(KernelHandle request, int type);
}
