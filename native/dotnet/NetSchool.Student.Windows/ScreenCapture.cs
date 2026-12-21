using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using NetSchool.Device;

namespace NetSchool.Student.Windows;

// Asosiy displeyni olish: miniatura (JPEG, Companion `capture.ts`: sifat 60, masshtab `min(1, maxWidth / displey eni)`) va ekran yozuvi
// (`RecordingFrames`) bir yo'ldan o'tadi. GDI `StretchBlt` ekran DC sidan to'g'ridan-to'g'ri kichik bitmapga (HALFTONE): to'liq o'lchamli
// nusxa ajratilmaydi. Kadr faqat xotirada: quvurga beriladi, diskka yozilmaydi. Kadr yo'q (null): UAC secure desktop, qulflangan yoki
// ekran saqlagich ish stoli, olish xatosi. Qora (bo'sh) kadr hech qachon yuborilmaydi.
// Win32 chaqiruvlari `LibraryImport` bilan (Student.Windows qarori: yangi va tegilgan P/Invoke shunday; boshqa fayllardagi eski `DllImport`
// ularni o'zgartirganda ko'chadi).
internal static partial class ScreenCapture
{
    internal const long JpegQuality = 60;

    // Kirish ish stoli `Default` (foydalanuvchi ish stoli) emasmi: UAC secure desktop, Win+L, Ctrl+Alt+Del. Sinov almashtiradi.
    internal static Func<bool> InputDesktopIsDefault { get; set; } = IsInputDesktopDefault;

    internal enum Blit { Ok, SecureDesktop, Failed }

    // Asosiy displeyning to'liq ekranini `target` bitmapning `dest` to'rtburchagiga cho'zadi. Olishdan oldin ham, keyin ham kirish ish stoli
    // tekshiriladi: UAC/Win+L olish paytida ochilsa kadr tashlanadi (SecureDesktop), aralash kadr yuborilmaydi.
    internal static Blit StretchPrimary(Bitmap target, Rectangle dest)
    {
        try
        {
            if (!InputDesktopIsDefault()) return Blit.SecureDesktop;
            var screen = SystemInformation.PrimaryMonitorSize;
            if (screen.Width <= 0 || screen.Height <= 0) return Blit.Failed;
            bool copied;
            using (var graphics = Graphics.FromImage(target))
            {
                var hdc = graphics.GetHdc();
                try
                {
                    var source = GetDC(0);
                    if (source == 0) return Blit.Failed;
                    try
                    {
                        SetStretchBltMode(hdc, Halftone);
                        SetBrushOrgEx(hdc, 0, 0, 0);
                        // CAPTUREBLT: qatlamli (layered) oynalar ham kadrga tushadi.
                        copied = StretchBlt(hdc, dest.X, dest.Y, dest.Width, dest.Height, source, 0, 0, screen.Width, screen.Height, SrcCopy | CaptureBlt);
                    }
                    finally { ReleaseDC(0, source); }
                }
                finally { graphics.ReleaseHdc(hdc); }
            }
            if (!InputDesktopIsDefault()) return Blit.SecureDesktop;
            return copied ? Blit.Ok : Blit.Failed;
        }
        catch (Exception e) when (e is ExternalException or InvalidOperationException or ArgumentException or OutOfMemoryException)
        {
            return Blit.Failed;
        }
    }

    internal static byte[]? Jpeg(int maxWidth)
    {
        try
        {
            var screen = SystemInformation.PrimaryMonitorSize;
            if (screen.Width <= 0 || screen.Height <= 0) return null;
            var scale = Math.Min(1.0, Math.Clamp(maxWidth, 1, ThumbnailLimits.MaxWidth) / (double)screen.Width);
            var width = Math.Max(1, (int)Math.Round(screen.Width * scale));
            var height = Math.Max(1, (int)Math.Round(screen.Height * scale));
            using var small = new Bitmap(width, height, PixelFormat.Format24bppRgb);
            if (StretchPrimary(small, new Rectangle(0, 0, width, height)) != Blit.Ok) return null;
            return IsBlank(small, 3) ? null : Encode(small);
        }
        catch (Exception e) when (e is ExternalException or InvalidOperationException or ArgumentException or OutOfMemoryException)
        {
            return null;
        }
    }

    // Qora kadr (qulflangan seans, himoyalangan oyna): yuborilmaydi.
    internal static bool IsBlank(Bitmap bitmap, int bytesPerPixel)
    {
        var format = bytesPerPixel == 3 ? PixelFormat.Format24bppRgb : PixelFormat.Format32bppRgb;
        var data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, format);
        try
        {
            unsafe
            {
                var span = new ReadOnlySpan<byte>((void*)data.Scan0, data.Stride * (bitmap.Height - 1) + bitmap.Width * bytesPerPixel);
                return FramePixels.IsBlank(span, data.Stride, bitmap.Width, bitmap.Height, bytesPerPixel);
            }
        }
        finally { bitmap.UnlockBits(data); }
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
    private static unsafe bool IsInputDesktopDefault()
    {
        var desktop = OpenInputDesktop(0, false, DesktopReadObjects);
        if (desktop == 0) return false;
        try
        {
            // Nom UTF-16 (`char*`): ANSI marshal qilinsa "D\0e\0f..." chiqib, "Default" hech qachon mos kelmaydi.
            var name = stackalloc char[32];
            new Span<char>(name, 32).Clear();
            if (!GetUserObjectInformationW(desktop, UoiName, name, 32 * sizeof(char), out _)) return false;
            return new string(name) == "Default";
        }
        finally { CloseDesktop(desktop); }
    }

    private const int Halftone = 4;
    private const uint SrcCopy = 0x00CC0020, CaptureBlt = 0x40000000;
    private const uint DesktopReadObjects = 0x0001;
    private const int UoiName = 2;

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    private static partial nint GetDC(nint window);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    private static partial int ReleaseDC(nint window, nint dc);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("gdi32.dll")]
    private static partial int SetStretchBltMode(nint dc, int mode);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetBrushOrgEx(nint dc, int x, int y, nint previous);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool StretchBlt(nint dest, int x, int y, int width, int height, nint source, int sx, int sy, int swidth, int sheight, uint rop);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", SetLastError = true)]
    private static partial nint OpenInputDesktop(uint flags, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint access);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CloseDesktop(nint desktop);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", EntryPoint = "GetUserObjectInformationW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool GetUserObjectInformationW(nint handle, int index, char* info, int length, out int needed);
}
