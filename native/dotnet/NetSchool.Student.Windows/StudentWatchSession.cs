using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

internal static class StudentWatchSession
{
    private const int MaxGrant = 16 << 10;
    private const int MaxAccessUnit = 2 << 20;
    private static readonly TimeSpan LeaseTimeout = TimeSpan.FromSeconds(12);

    [SupportedOSPlatform("windows")]
    public static async Task RunAsync(Action<int, int, byte[]> present, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
        using var broker = Start("NetSchool.Watch.exe");
        using var stopBroker = lifetime.Token.Register(() => Stop(broker));
        // Windows anonim kanalida ReadExactly bloklansa ham muddat tugaganda ikkala jarayon yopiladi.
        lifetime.CancelAfter(LeaseTimeout);
        byte[]? hello = null;
        try
        {
            hello = await ReadBlockAsync(broker.StandardOutput.BaseStream, MaxGrant, lifetime.Token);
            // Transport ikkala rolni taniydi. Bu oynadan faqat tomosha sessiyasi ochiladi.
            RequireWatch(hello);
            lifetime.Token.ThrowIfCancellationRequested();
            using var media = Start("NetSchool.Media.exe");
            using var stopMedia = lifetime.Token.Register(() => Stop(media));
            Task? lease = null, video = null;
            try
            {
                var header = new byte[4];
                BinaryPrimitives.WriteInt32BigEndian(header, hello.Length);
                var input = media.StandardInput.BaseStream;
                await input.WriteAsync(header, lifetime.Token);
                await input.WriteAsync(hello, lifetime.Token);
                await input.FlushAsync(lifetime.Token);
                CryptographicOperations.ZeroMemory(hello);
                lease = VerifyLeaseAsync(broker.StandardOutput.BaseStream, lifetime);
                video = Task.Factory.StartNew(() => Decode(media.StandardOutput.BaseStream, present, lifetime.Token),
                    lifetime.Token, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                await await Task.WhenAny(lease, video);
            }
            finally
            {
                lifetime.Cancel();
                if (lease != null) await ObserveAsync(lease);
                if (video != null) await ObserveAsync(video);
                await media.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
            }
        }
        finally
        {
            if (hello != null) CryptographicOperations.ZeroMemory(hello);
            lifetime.Cancel();
            await broker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(3));
        }
    }

    private static Process Start(string name)
    {
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, name)) {
            WorkingDirectory = AppContext.BaseDirectory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, StandardInputEncoding = new UTF8Encoding(false), RedirectStandardOutput = true
        };
        return Process.Start(start) ?? throw new IOException("Tomosha jarayoni boshlanmadi.");
    }

    private static void Stop(Process process)
    {
        try { process.Kill(); }
        catch (InvalidOperationException) { /* Jarayon allaqachon tugagan. */ }
        catch (Win32Exception)
        {
            // Ikkala Go jarayoni ham ota kanalining yopilishini kuzatadi.
            try { process.StandardInput.BaseStream.Close(); } catch (IOException) { }
        }
    }

    private static async Task ObserveAsync(Task task)
    {
        try { await task; } catch (Exception) { /* Birinchi yakun sababi RunAsync orqali qaytadi. */ }
    }

    internal static void RequireWatch(byte[] hello)
    {
        using var json = JsonDocument.Parse(hello, new JsonDocumentOptions { AllowDuplicateProperties = false });
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("role", out var role) || role.ValueKind != JsonValueKind.String || !role.ValueEquals("watch") ||
            root.EnumerateObject().Any(p => p.Name is not ("origin" or "url" or "room" or "role" or "token" or "fps")))
            throw new InvalidDataException("Tomoshabin ruxsati kerak.");
    }

    private static async Task VerifyLeaseAsync(Stream broker, CancellationTokenSource lifetime)
    {
        while (true)
        {
            var block = await ReadBlockAsync(broker, 6, lifetime.Token);
            if (!block.AsSpan().SequenceEqual("active"u8)) throw new InvalidDataException("Dars tasdig‘i uzildi.");
            lifetime.CancelAfter(LeaseTimeout);
        }
    }

    internal static async Task<byte[]> ReadBlockAsync(Stream stream, int limit, CancellationToken token)
    {
        var header = new byte[4];
        await stream.ReadExactlyAsync(header, token);
        int length = BlockLength(header, limit);
        var data = new byte[length];
        await stream.ReadExactlyAsync(data, token);
        return data;
    }

    private static int BlockLength(byte[] header, int limit)
    {
        int length = BinaryPrimitives.ReadInt32BigEndian(header);
        if (length <= 0 || length > limit) throw new InvalidDataException("Kanal blokining uzunligi yaroqsiz.");
        return length;
    }

    [SupportedOSPlatform("windows")]
    private static void Decode(Stream stream, Action<int, int, byte[]> present, CancellationToken token)
    {
        using var decoder = new H264Decoder();
        var header = new byte[4];
        var unit = Array.Empty<byte>();
        void Present(int width, int height, byte[] pixels)
        {
            token.ThrowIfCancellationRequested();
            present(width, height, pixels);
        }
        // Media Foundation bitta MTA oqimida qoladi. Jarayon to‘xtatilsa, bloklangan Read ham tugaydi.
        while (!token.IsCancellationRequested)
        {
            stream.ReadExactly(header);
            int length = BlockLength(header, MaxAccessUnit);
            if (unit.Length < length) unit = new byte[length];
            stream.ReadExactly(unit.AsSpan(0, length));
            token.ThrowIfCancellationRequested();
            decoder.Decode(unit.AsSpan(0, length), Present);
        }
    }
}
