using System.ComponentModel;
using System.Diagnostics;
using System.Text.RegularExpressions;

namespace NetSchool.Student.Unix;

internal static class InstalledHelper
{
    internal static string? InstalledPath =>
        OperatingSystem.IsLinux() ? "/opt/netschool/helper/netschool-helper" :
        OperatingSystem.IsMacOS() ? "/Library/NetSchool/helper/netschool-helper" : null;

    private static string? FileError(string? path)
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

        return null;
    }

    private static Process Start(string path, string command)
    {
        var start = new ProcessStartInfo(path)
        {
            UseShellExecute = false, WorkingDirectory = "/",
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            ArgumentList = { command }
        };
        start.Environment.Clear();
        return Process.Start(start)!;
    }

    internal static async Task<HubStatus> ReadHubStatusAsync(string? path, CancellationToken cancellation = default)
    {
        cancellation.ThrowIfCancellationRequested();
        if (FileError(path) != null) return HubStatus.Unknown;
        try
        {
            using var process = Start(path!, "hub-status");
            var reply = await ChildReply.ReadAsync(process, 19, 0, cancellation).ConfigureAwait(false);
            cancellation.ThrowIfCancellationRequested();
            return reply is { Code: 0, Error.Length: 0 } ? HubStatus.FromOutput(reply.Output) : HubStatus.Unknown;
        }
        catch (Exception ex) when (ex is IOException or Win32Exception or UnauthorizedAccessException or InvalidOperationException)
        {
            return HubStatus.Unknown;
        }
    }

    internal static async Task<string> ReadVersionAsync(string? path, CancellationToken cancellation = default)
    {
        cancellation.ThrowIfCancellationRequested();
        if (FileError(path) is { } error) return error;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(3));
        try
        {
            using var process = Start(path!, "version");
            using var onStop = cancellation.Register(() => ChildReply.Stop(process));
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
                ChildReply.Stop(process);
            }
        }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested) { return "Helper belgilangan vaqtda javob bermadi."; }
        catch (Exception ex) when (ex is IOException or Win32Exception or UnauthorizedAccessException or InvalidOperationException)
        {
            return "Helper fayli topildi, versiyasini o‘qib bo‘lmadi.";
        }
    }
}
