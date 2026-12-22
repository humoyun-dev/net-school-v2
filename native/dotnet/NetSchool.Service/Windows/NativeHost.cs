using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using NetSchool.Device;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// Native messaging host (Go `nativehost`): brauzer `NetSchool.Service.exe chrome-extension://<id>/` ni foydalanuvchi
// huquqi bilan ochadi. Bu rejim faqat stdin/stdout va web quvuri orasida uzatadi.
internal static partial class NativeHost
{
    private static readonly byte[] Unavailable = """{"type":"unavailable"}"""u8.ToArray();

    public static bool IsInvocation(string[] args) => args.Length > 0 && args[0].StartsWith("chrome-extension://", StringComparison.Ordinal);

    public static string ManifestPath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
        "NetSchool", "browser", BrowserPlan.HostName + ".json");

    // Origin xizmat yozgan manifestda bo'lishi shart: boshqarilmaydigan brauzerda o'quvchi shu exe'ni o'z kengaytmasi uchun
    // foydalanuvchi darajasida ro'yxatdan o'tkaza olmaydi.
    public static bool Allowed(string origin, string manifestPath)
    {
        try { return BrowserPlan.Origins(File.ReadAllBytes(manifestPath)).Contains(origin); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }

    // Quvur serveri faqat ishlayotgan `NetSchoolStudent` jarayoni bo'lsa ishonchli.
    public static bool Trusted(int server, int service) => service != 0 && server == service;

    // `input` yopilguncha (brauzer port'ni yopdi) yoki uzunlik buzilguncha uzatadi. Quvur yo'q yoki uzilgan bo'lsa
    // kengaytmaga `unavailable` yuboriladi va `retry` dan keyin qayta ulaniladi (shu orada kelgan xabarlar tashlanadi).
    public static async Task RunAsync(Stream input, Stream output, Func<Stream> dial, TimeSpan retry)
    {
        using var stop = new CancellationTokenSource();
        Stream? pipe = null;
        _ = Task.Run(async () =>
        {
            try
            {
                while (await ReadFrameAsync(input) is { } message)
                    if (Volatile.Read(ref pipe) is { } current && Line(message) is { } line)
                    {
                        try
                        {
                            await current.WriteAsync(line);
                            await current.FlushAsync();
                        }
                        // Uzilishni o'qish tomoni ko'radi.
                        catch (Exception e) when (e is IOException or ObjectDisposedException or OperationCanceledException) { }
                    }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException) { }
            finally
            {
                try { await stop.CancelAsync(); }
                catch (ObjectDisposedException) { }
            }
        });

        try
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    await using var connected = dial();
                    Volatile.Write(ref pipe, connected);
                    try { await PumpAsync(connected, output, stop.Token); }
                    finally { Volatile.Write(ref pipe, null); }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException or TimeoutException or Win32Exception) { }
                if (stop.IsCancellationRequested) return;
                await FrameAsync(output, Unavailable);
                await Task.Delay(retry, stop.Token);
            }
        }
        // stdin yopildi yoki brauzer javobni o'qimayapti: host chiqadi.
        catch (Exception e) when (e is OperationCanceledException or IOException or ObjectDisposedException) { }
    }

    // Quvur qatorlari -> kadrlar; 1 MiB dan uzun qatorda ulanish tashlanadi.
    private static async Task PumpAsync(Stream pipe, Stream output, CancellationToken ct)
    {
        var buffer = new byte[16 * 1024];
        using var line = new MemoryStream();
        int read;
        while ((read = await pipe.ReadAsync(buffer, ct).AsTask().WaitAsync(ct)) > 0)
            for (var start = 0; start < read;)
            {
                var end = Array.IndexOf(buffer, (byte)'\n', start, read - start);
                var count = (end < 0 ? read : end) - start;
                if (line.Length + count > WebPipe.MaxLineBytes) return;
                line.Write(buffer, start, count);
                if (end < 0) break;
                if (line.Length > 0) await FrameAsync(output, line.ToArray());
                line.SetLength(0);
                start = end + 1;
            }
    }

    // 4 baytli little-endian uzunlik + JSON; oqim tugasa yoki uzunlik chegaradan oshsa null.
    private static async Task<byte[]?> ReadFrameAsync(Stream input)
    {
        var header = new byte[4];
        if (await input.ReadAtLeastAsync(header, 4, throwOnEndOfStream: false) < 4) return null;
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (length > WebPipe.MaxLineBytes) return null;
        var body = new byte[length];
        return await input.ReadAtLeastAsync(body, body.Length, throwOnEndOfStream: false) < body.Length ? null : body;
    }

    private static async Task FrameAsync(Stream output, byte[] message)
    {
        var frame = new byte[4 + message.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)message.Length);
        message.CopyTo(frame, 4);
        await output.WriteAsync(frame);
        await output.FlushAsync();
    }

    // Quvurga faqat bitta JSON obyekt = bitta qator.
    private static byte[]? Line(byte[] message)
    {
        try
        {
            using var json = JsonDocument.Parse(message);
            if (json.RootElement.ValueKind != JsonValueKind.Object) return null;
            using var buffer = new MemoryStream();
            using (var writer = new Utf8JsonWriter(buffer)) json.RootElement.WriteTo(writer);
            buffer.WriteByte((byte)'\n');
            return buffer.ToArray();
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException) { return null; }
    }

    // Brauzer ochgan rejim (`Program.cs`).
    [SupportedOSPlatform("windows")]
    public static async Task<int> HostAsync(string origin)
    {
        if (!Allowed(origin, ManifestPath)) return 2;
        var session = (uint)Process.GetCurrentProcess().SessionId;
        await RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput(), () => Dial(session, Scm.ProcessId(StudentPipeClient.ServiceName)),
            TimeSpan.FromSeconds(5));
        return 0;
    }

    // Quvur aniq huquqlar bilan ochiladi (DACL nusxa yaratishni bermaydi, GENERIC_WRITE esa so'raydi).
    [SupportedOSPlatform("windows")]
    public static NamedPipeClientStream Dial(uint session, int service)
    {
        const uint rights = 0x0012019B, openExisting = 3, overlapped = 0x4000_0000, sqosPresent = 0x0010_0000, identification = 0x0001_0000;
        var handle = CreateFileW(@"\\.\pipe\" + WebPipe.Name(session), rights, 0, 0, openExisting, overlapped | sqosPresent | identification, 0);
        if (handle == -1) throw new IOException($"web quvuri ochilmadi ({Marshal.GetLastPInvokeError()})");
        var safe = new SafePipeHandle(handle, ownsHandle: true);
        if (!GetNamedPipeServerProcessId(safe, out var server) || !Trusted(server, service))
        {
            safe.Dispose();
            throw new UnauthorizedAccessException($"web quvuri serveri ({server}) NetSchool xizmati emas");
        }
        return new NamedPipeClientStream(PipeDirection.InOut, isAsync: true, isConnected: true, safe);
    }

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint CreateFileW(string name, uint access, uint share, nint security, uint disposition, uint flags, nint template);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int processId);
}
