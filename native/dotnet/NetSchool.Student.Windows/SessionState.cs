using System.Diagnostics;
using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

// Windows sessiyasi hozir o'quvchi oldidami (faol va qulflanmagan). `WM_WTSSESSION_CHANGE` ni bir xil ish stolidagi jarayon soxtalashtira
// oladi, shuning uchun holat shu yerdan so'raladi. So'rov ishlamasa `true`: noma'lum holat ko'rsatuvni to'smaydi (qulf ekrani baribir ustida).
internal static partial class SessionState
{
    // Sinov almashtiradi (Wine'da sessiya qulfi yo'q).
    internal static Func<bool> Usable { get; set; } = Query;

    private const int CurrentSession = -1, SessionInfoEx = 25, Active = 0, Locked = 0;
    private static readonly int Own = Process.GetCurrentProcess().SessionId;

    private static bool Query()
    {
        if (!WTSQuerySessionInformationW(0, CurrentSession, SessionInfoEx, out var data, out var bytes)) return true;
        try
        {
            // WTSINFOEXW: Level (0), 8 baytga tekislangan birlashmada SessionId (8), SessionState (12), SessionFlags (16).
            if (bytes < 20 || Marshal.ReadInt32(data) != 1 || Marshal.ReadInt32(data, 8) != Own) return true;
            return Marshal.ReadInt32(data, 12) == Active && Marshal.ReadInt32(data, 16) != Locked;
        }
        finally { WTSFreeMemory(data); }
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("wtsapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool WTSQuerySessionInformationW(nint server, int session, int infoClass, out nint buffer, out int bytes);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [LibraryImport("wtsapi32.dll")]
    private static partial void WTSFreeMemory(nint memory);
}
