using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Companion `win-wallpaper.ts`: `SystemParametersInfoW` o'quvchi sessiyasida (UI jarayonidan; `NetSchool.Student.Windows` shu
// faylni havola bilan oladi). `directory` — foydalanuvchi katalogidagi qulflangan oboi nusxasi.
[SupportedOSPlatform("windows")]
internal sealed partial class WallpaperPort(string directory) : IWallpaperPort
{
    private const uint GetWallpaper = 0x0073, SetWallpaper = 0x0014, UpdateIniAndSend = 0x01 | 0x02;
    private const nint Broadcast = 0xFFFF;
    private const uint SettingChange = 0x001A, AbortIfHung = 0x0002;
    private const int MaxChars = 1024;

    public unsafe string Get()
    {
        var buffer = stackalloc char[MaxChars];
        if (!SystemParametersInfoGet(GetWallpaper, MaxChars, buffer, 0)) throw new IOException($"SPI_GETDESKWALLPAPER: {Marshal.GetLastPInvokeError()}");
        return new string(buffer);
    }

    public void Set(string path)
    {
        if (!SystemParametersInfoSet(SetWallpaper, 0, path, UpdateIniAndSend)) throw new IOException($"SPI_SETDESKWALLPAPER: {Marshal.GetLastPInvokeError()}");
    }

    public string Keep(string path)
    {
        var extension = Path.GetExtension(path);
        var copy = Path.Combine(directory, "locked-wallpaper" + (extension.Length > 0 ? extension : ".jpg"));
        if (!File.Exists(path) || string.Equals(path, copy, StringComparison.OrdinalIgnoreCase)) return path;
        Directory.CreateDirectory(directory);
        File.Copy(path, copy, overwrite: true);
        return copy;
    }

    // Explorer cheklovlar keshini yangilaydi (Sozlamalardagi fon sahifasi chiqib-kirishsiz yopiladi).
    public void RefreshPolicy() => SendMessageTimeoutW(Broadcast, SettingChange, 0, "Policy", AbortIfHung, 5000, out _);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool SystemParametersInfoGet(uint action, uint parameter, char* value, uint flags);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SystemParametersInfoSet(uint action, uint parameter, string value, uint flags);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("user32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint SendMessageTimeoutW(nint window, uint message, nint wParam, string lParam, uint flags, uint timeout, out nint result);
}
