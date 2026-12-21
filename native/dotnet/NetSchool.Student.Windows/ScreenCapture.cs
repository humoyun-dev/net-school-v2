using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using NetSchool.Device;

namespace NetSchool.Student.Windows;

// Asosiy displeyning kichraytirilgan JPEG kadri (Companion `capture.ts`: sifat 60, masshtab `min(1, maxWidth / displey eni)`).
// GDI `StretchBlt` ekran DC sidan to'g'ridan-to'g'ri kichik bitmapga (HALFTONE): to'liq o'lchamli nusxa ajratilmaydi.
// Kadr faqat xotirada: quvurga beriladi, diskka yozilmaydi. Null: UAC secure desktop, qulflangan yoki ekran saqlagich ish stoli,
// olish xatosi. Bo'sh (qora) kadr hech qachon yuborilmaydi.
internal static class ScreenCapture
{
    internal const long JpegQuality = 60;

    // Kirish ish stoli `Default` (foydalanuvchi ish stoli) emasmi: UAC secure desktop, Win+L, Ctrl+Alt+Del. Sinov almashtiradi.
    internal static Func<bool> InputDesktopIsDefault { get; set; } = IsInputDesktopDefault;

    internal static byte[]? Jpeg(int maxWidth)
    {
        try
        {
            if (!InputDesktopIsDefault()) return null;
            var screen = SystemInformation.PrimaryMonitorSize;
            if (screen.Width <= 0 || screen.Height <= 0) return null;
            var scale = Math.Min(1.0, Math.Clamp(maxWidth, 1, ThumbnailLimits.MaxWidth) / (double)screen.Width);
            var width = Math.Max(1, (int)Math.Round(screen.Width * scale));
            var height = Math.Max(1, (int)Math.Round(screen.Height * scale));
            using var small = new Bitmap(width, height, PixelFormat.Format24bppRgb);
            bool copied;
            using (var graphics = Graphics.FromImage(small))
            {
                var target = graphics.GetHdc();
                try
                {
                    var source = GetDC(0);
                    if (source == 0) return null;
                    try
                    {
                        SetStretchBltMode(target, Halftone);
                        SetBrushOrgEx(target, 0, 0, 0);
                        // CAPTUREBLT: qatlamli (layered) oynalar ham kadrga tushadi.
                        copied = StretchBlt(target, 0, 0, width, height, source, 0, 0, screen.Width, screen.Height, SrcCopy | CaptureBlt);
                    }
                    finally { ReleaseDC(0, source); }
                }
                finally { graphics.ReleaseHdc(target); }
            }
            return copied ? Encode(small) : null;
        }
        catch (Exception e) when (e is ExternalException or InvalidOperationException or ArgumentException or OutOfMemoryException)
        {
            return null;
        }
    }

    private static byte[] Encode(Bitmap bitmap)
    {
        var jpeg = ImageCodecInfo.GetImageEncoders().First(e => e.MimeType == "image/jpeg");
        using var parameters = new EncoderParameters(1);
        parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, JpegQuality);
        using var stream = new MemoryStream();
        bitmap.Save(stream, jpeg, parameters);
        return stream.ToArray();
    }

    // Kirish ish stolini o'quvchi huquqi bilan ochib bo'lmasa (Winlogon/secure desktop: ERROR_ACCESS_DENIED) yoki nomi `Default`
    // bo'lmasa, ekran foydalanuvchiga tegishli emas.
    private static bool IsInputDesktopDefault()
    {
        var desktop = OpenInputDesktop(0, false, DesktopReadObjects);
        if (desktop == 0) return false;
        try
        {
            var name = new char[32];
            if (!GetUserObjectInformationW(desktop, UoiName, name, name.Length * sizeof(char), out _)) return false;
            return new string(name).TrimEnd('\0') == "Default";
        }
        finally { CloseDesktop(desktop); }
    }

    private const int Halftone = 4;
    private const uint SrcCopy = 0x00CC0020, CaptureBlt = 0x40000000;
    private const uint DesktopReadObjects = 0x0001;
    private const int UoiName = 2;

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint GetDC(nint window);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern int ReleaseDC(nint window, nint dc);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("gdi32.dll", ExactSpelling = true)]
    private static extern int SetStretchBltMode(nint dc, int mode);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("gdi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetBrushOrgEx(nint dc, int x, int y, nint previous);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("gdi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StretchBlt(nint dest, int x, int y, int width, int height, nint source, int sx, int sy, int swidth, int sheight, uint rop);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern nint OpenInputDesktop(uint flags, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint access);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseDesktop(nint desktop);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetUserObjectInformationW(nint handle, int index, [Out] char[] info, int length, out int needed);
}
