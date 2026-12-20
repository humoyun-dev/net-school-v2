using System.ComponentModel;
using System.Diagnostics;
using System.Text.RegularExpressions;

namespace NetSchool.Student.Unix;

internal static class HelperVersion
{
    internal static string? InstalledPath =>
        OperatingSystem.IsLinux() ? "/opt/netschool/helper/netschool-helper" :
        OperatingSystem.IsMacOS() ? "/Library/NetSchool/helper/netschool-helper" : null;

    internal static async Task<string> ReadAsync(string? path)
    {
        if (path is null) return "Bu platforma uchun helper yo‘li belgilanmagan.";
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                return "Kutilgan joyda oddiy helper fayli yo‘q.";
        }
        catch (FileNotFoundException) { return "Belgilangan joyda helper topilmadi."; }
        catch (DirectoryNotFoundException) { return "Belgilangan joyda helper topilmadi."; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return "Helper faylini tekshirib bo‘lmadi.";
        }

        var start = new ProcessStartInfo(path)
        {
            UseShellExecute = false, WorkingDirectory = "/",
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            ArgumentList = { "version" }
        };
        start.Environment.Clear();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try
        {
            using var process = Process.Start(start)!;
            try
            {
                process.StandardInput.Close();
                // Bitta versiya satri kutiladi. Diagnostika matni oynaga chiqarilmaydi.
                var buffer = new char[67];
                int count = await process.StandardOutput.ReadBlockAsync(buffer, timeout.Token).ConfigureAwait(false);
                if (count == buffer.Length) return "Helper versiyasining formati noma’lum.";
                await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
                if (process.ExitCode != 0) return "Helper versiya so‘rovini bajara olmadi.";
                var line = new string(buffer, 0, count);
                var match = Regex.Match(line, @"\A([A-Za-z0-9][A-Za-z0-9._+\-]{0,63})\r?\n\z");
                return match.Success ? $"Versiya {match.Groups[1].Value}" : "Helper versiyasining formati noma’lum.";
            }
            finally
            {
                if (!process.HasExited) process.Kill();
            }
        }
        catch (OperationCanceledException) { return "Helper belgilangan vaqtda javob bermadi."; }
        catch (Exception ex) when (ex is IOException or Win32Exception or UnauthorizedAccessException or InvalidOperationException)
        {
            return "Helper fayli topildi, versiyasini o‘qib bo‘lmadi.";
        }
    }
}
