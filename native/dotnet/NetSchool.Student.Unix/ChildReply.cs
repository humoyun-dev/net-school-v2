using System.Diagnostics;
using System.Text;

namespace NetSchool.Student.Unix;

internal sealed record ChildReply(int Code, string Output, string Error)
{
    internal static async Task<ChildReply?> ReadAsync(Process process, int maxOutput, int maxError, CancellationToken cancellation)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        limit.CancelAfter(TimeSpan.FromSeconds(3));
        using var onStop = limit.Token.Register(() => Stop(process));
        using var output = process.StandardOutput;
        using var error = process.StandardError;
        try
        {
            process.StandardInput.Close();
            var stdout = ReadBoundedAsync(output.BaseStream, maxOutput, limit);
            var stderr = ReadBoundedAsync(error.BaseStream, maxError, limit);
            var exited = process.WaitForExitAsync(limit.Token);
            await Task.WhenAll(stdout, stderr, exited).WaitAsync(limit.Token).ConfigureAwait(false);
            limit.Token.ThrowIfCancellationRequested();
            return new(process.ExitCode, stdout.Result, stderr.Result);
        }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested) { return null; }
        finally
        {
            Stop(process);
        }
    }

    internal static void Stop(Process process)
    {
        try { if (!process.HasExited) process.Kill(); }
        catch (InvalidOperationException) when (process.HasExited) { }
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
}
