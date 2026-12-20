using System.ComponentModel;
using System.Diagnostics;
using System.Text;

namespace NetSchool.Student.Unix;

internal static class ServiceStatus
{
    private const string Unit = "netschool-helper.service";
    private const string Job = "system/uz.netschool.helper";
    private const string Unknown = "noma’lum";
    private const string Unavailable = "xizmat boshqaruvchisi mavjud emas";
    private const string Denied = "o‘qishga ruxsat yo‘q";

    internal static async Task<string> ReadAsync()
    {
        var systemd = OperatingSystem.IsLinux();
        if (!systemd && !OperatingSystem.IsMacOS()) return Unknown;

        var start = new ProcessStartInfo(systemd ? "/usr/bin/systemctl" : "/bin/launchctl")
        {
            UseShellExecute = false, WorkingDirectory = "/",
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        string[] args = systemd
            ? ["--system", "--no-pager", "--no-ask-password", "show", "--property=LoadState", "--property=ActiveState", Unit]
            : ["print", Job];
        foreach (var arg in args) start.ArgumentList.Add(arg);
        start.Environment.Clear();
        start.Environment["LC_ALL"] = "C";

        try
        {
            using var process = Process.Start(start)!;
            return await ReadReplyAsync(process, systemd).ConfigureAwait(false);
        }
        catch (Win32Exception ex) when (ex.NativeErrorCode is 1 or 13) { return Denied; }
        catch (Win32Exception ex) when (ex.NativeErrorCode == 2) { return Unavailable; }
        catch (Exception ex) when (ex is IOException or Win32Exception or InvalidOperationException) { return Unknown; }
        catch (UnauthorizedAccessException) { return Denied; }
    }

    internal static async Task<string> ReadReplyAsync(Process process, bool systemd)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        using var output = process.StandardOutput;
        using var error = process.StandardError;
        try
        {
            process.StandardInput.Close();
            var stdout = ReadBoundedAsync(output.BaseStream, 64 * 1024, limit);
            var stderr = ReadBoundedAsync(error.BaseStream, 8 * 1024, limit);
            var exited = process.WaitForExitAsync(limit.Token);
            await Task.WhenAll(stdout, stderr, exited).WaitAsync(limit.Token).ConfigureAwait(false);
            limit.Token.ThrowIfCancellationRequested();
            return systemd
                ? ParseSystemd(process.ExitCode, stdout.Result, stderr.Result)
                : ParseLaunchd(process.ExitCode, stdout.Result, stderr.Result);
        }
        catch (OperationCanceledException) { return Unknown; }
        finally
        {
            if (!process.HasExited) process.Kill();
        }
    }

    private static async Task<string> ReadBoundedAsync(Stream stream, int maximum, CancellationTokenSource limit)
    {
        var bytes = new byte[maximum + 1];
        int count = await stream.ReadAtLeastAsync(bytes, bytes.Length,
            throwOnEndOfStream: false, cancellationToken: limit.Token).ConfigureAwait(false);
        if (count <= maximum) return Encoding.UTF8.GetString(bytes, 0, count);

        // Bir oqim chegaradan oshsa, ikkinchi oqim va jarayon ham kutib qolinmaydi.
        limit.Cancel();
        return "";
    }

    internal static string ParseSystemd(int code, string output, string error)
    {
        if (!string.IsNullOrWhiteSpace(error)) return code == 0 ? Unknown : ManagerError(error, systemd: true);
        string? load = null, active = null;
        using var lines = new StringReader(output);
        while (lines.ReadLine() is { } line)
        {
            if (load is null && line.StartsWith("LoadState=", StringComparison.Ordinal)) load = line["LoadState=".Length..];
            else if (active is null && line.StartsWith("ActiveState=", StringComparison.Ordinal)) active = line["ActiveState=".Length..];
            else return Unknown;
        }
        return (code, load, active) switch
        {
            (0 or 4, "not-found", "inactive") => "topilmadi",
            (0, "loaded", "active") => "faol",
            (0, "loaded", "inactive" or "failed") => "faol emas",
            _ => Unknown
        };
    }

    internal static string ParseLaunchd(int code, string output, string error)
    {
        if (code != 0)
        {
            const string missing = "Could not find service \"uz.netschool.helper\" in domain for system";
            var diagnostic = error.ReplaceLineEndings("\n").TrimEnd();
            if (code == 113 && string.IsNullOrWhiteSpace(output) &&
                (diagnostic == missing || diagnostic == "Bad request.\n" + missing)) return "topilmadi";
            return ManagerError(error, systemd: false);
        }
        if (!string.IsNullOrWhiteSpace(error)) return Unknown;
        using var lines = new StringReader(output);
        if (lines.ReadLine() != Job + " = {") return Unknown;
        int depth = 1;
        string? indent = null, state = null;
        while (lines.ReadLine() is { } line)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            if (depth == 0) return Unknown;
            if (line == "}")
            {
                if (depth != 1) return Unknown;
                depth = 0;
                continue;
            }
            var field = line.TrimStart(' ', '\t');
            if (field.Length == line.Length) return Unknown;
            if (depth == 1)
            {
                // Faqat xizmatning o‘z maydoni kerak. Ichki lug‘atlarda ham «state» uchraydi.
                var prefix = line[..(line.Length - field.Length)];
                indent ??= prefix;
                if (prefix != indent || field == "}") return Unknown;
                if (field.StartsWith("state = ", StringComparison.Ordinal))
                {
                    if (state != null) return Unknown;
                    state = field["state = ".Length..];
                }
            }
            if (field == "}") depth--;
            else if (field.EndsWith(" {", StringComparison.Ordinal)) depth++;
        }
        if (depth != 0) return Unknown;
        return state switch
        {
            "running" => "faol",
            "not running" or "waiting" or "exited" => "faol emas",
            _ => Unknown
        };
    }

    private static string ManagerError(string error, bool systemd)
    {
        using var lines = new StringReader(error);
        string? diagnosis = null;
        while (lines.ReadLine() is { } line)
        {
            if (string.IsNullOrWhiteSpace(line) || (!systemd && line == "Bad request.")) continue;
            int lastSeparator = line.LastIndexOf(": ", StringComparison.Ordinal);
            var reason = (lastSeparator < 0 ? line : line[(lastSeparator + 2)..]).TrimEnd('.');
            bool bus = systemd && (line.StartsWith("Failed to connect to bus: ", StringComparison.Ordinal) ||
                line.StartsWith("Failed to connect to system scope bus via local transport: ", StringComparison.Ordinal));
            bool launchd = !systemd && (line.StartsWith("Could not print domain: ", StringComparison.Ordinal) ||
                line.StartsWith("Could not print service: ", StringComparison.Ordinal));
            bool properties = systemd && line.StartsWith("Failed to get properties: ", StringComparison.Ordinal);
            string state;
            if ((systemd && line == "System has not been booted with systemd as init system (PID 1). Can't operate.") ||
                (bus && reason is "Host is down" or "No such file or directory" or "Connection refused") ||
                (launchd && reason == "Connection refused")) state = Unavailable;
            else if ((lastSeparator < 0 || bus || launchd || properties) &&
                reason is "Access denied" or "Permission denied" or "Operation not permitted") state = Denied;
            else return Unknown;
            if (diagnosis != null && diagnosis != state) return Unknown;
            diagnosis = state;
        }
        return diagnosis ?? Unknown;
    }
}
