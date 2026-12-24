using System.Buffers.Binary;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using NetSchool.Media.Windows;

namespace NetSchool.Student.Windows;

// `NetSchool.Media.exe` ga berilgan ko'rsatuv ruxsati. Xizmat bergan va u tekshirgan qiymatlar (`ShowOpenMessage`); UI hubga ulanmaydi.
// `Token` qisqa umrli sir: jurnalga, istisno matniga yoki diskka yozilmaydi.
internal sealed record MediaGrant(Guid ShowId, string Role, string Origin, string Url, string Token, int Fps = 15, long ClockOffsetMs = 0, string? Address = null)
{
    public override string ToString() => $"MediaGrant {ShowId:D} {Role}";
}

// O'qituvchi ekranini ko'rish: `NetSchool.Media.exe` (Go, LiveKit) tokenni stdin orqali oladi, H.264 AU larni stdout'ga beradi, shu yerda
// Media Foundation dekoderi BGRA ga aylantiradi. B02 da token Go brokeridan (`NetSchool.Watch.exe`) kelardi; endi uni xizmat quvurdan beradi,
// shuning uchun broker va uning "active" ijara tasdig'i yo'q: ijara muddatini `ShowViewer` (xizmat `showConfirm` bilan) nazorat qiladi va
// `token` bekor qilinsa ikkala jarayon ham yopiladi.
internal static class StudentWatchSession
{
    private const int MaxAccessUnit = 2 << 20;
    // Media.exe chiqish kodi (`native/media` README): xonadagi ekran treki H.264 emas.
    private const int UnsupportedCodec = 3;
    // Media jarayoni yopilishi kutilgan muddat.
    private static readonly TimeSpan Exit = TimeSpan.FromSeconds(3);

    // `media`: ishga tushirilgan Media.exe (sinov Go o'rniga soxta jarayon beradi). `present` dekodlangan BGRA kadrni beradi, `note` har AU dan
    // keyin va xatoda dekoder raqamlarini (`VideoStreamException.Details`) beradi.
    [SupportedOSPlatform("windows")]
    internal static async Task RunAsync(MediaGrant grant, Action<int, int, byte[]> present, CancellationToken token, Func<Process>? media = null, Action<string>? note = null)
    {
        token.ThrowIfCancellationRequested();
        if (grant.Role != "watch") throw new InvalidDataException("Tomoshabin ruxsati kerak.");
        using var process = (media ?? (() => Start("NetSchool.Media.exe")))();
        using var stop = token.Register(() => Stop(process));
        var hello = Hello(grant);
        try
        {
            var header = new byte[4];
            BinaryPrimitives.WriteInt32BigEndian(header, hello.Length);
            var input = process.StandardInput.BaseStream;
            await input.WriteAsync(header, token);
            await input.WriteAsync(hello, token);
            await input.FlushAsync(token);
            CryptographicOperations.ZeroMemory(hello);
            // Media Foundation bitta MTA oqimida qoladi. Jarayon to'xtatilsa, bloklangan Read ham tugaydi.
            try { await Task.Factory.StartNew(() => Decode(process.StandardOutput.BaseStream, present, note, token), token, TaskCreationOptions.LongRunning, TaskScheduler.Default); }
            catch (EndOfStreamException) when (!token.IsCancellationRequested)
            {
                await process.WaitForExitAsync(token).WaitAsync(Exit, token);
                note?.Invoke($"exit={process.ExitCode:X}");
                if (process.ExitCode == UnsupportedCodec) throw new VideoStreamException("codec", "Namoyish kodeki H.264 emas.");
                throw;
            }
            token.ThrowIfCancellationRequested();
            throw new IOException("Media jarayoni videoni to'xtatdi.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(hello);
            Stop(process);
            try { await process.WaitForExitAsync().WaitAsync(Exit); }
            catch (Exception e) when (e is TimeoutException or InvalidOperationException) { }
        }
    }

    // Media.exe birinchi bloki. Maydonlar to'plami qat'iy (README: `origin`, `url`, `room`, `role`, `token`, `fps`); `room` kanonik kichik harfli UUID.
    internal static byte[] Hello(MediaGrant grant, bool keyframeFeedback = false)
    {
        var fields = new Dictionary<string, object>
        {
            ["origin"] = grant.Origin, ["url"] = grant.Url, ["room"] = grant.ShowId.ToString("D"), ["role"] = grant.Role, ["token"] = grant.Token, ["fps"] = grant.Fps,
        };
        if (keyframeFeedback) fields["keyframeFeedback"] = true;
        if (grant.ClockOffsetMs != 0) fields["clockOffsetMs"] = grant.ClockOffsetMs;
        if (grant.Address != null) fields["address"] = grant.Address;
        var bytes = JsonSerializer.SerializeToUtf8Bytes(fields);
        if (bytes.Length > MaxHello) throw new InvalidDataException("Media ruxsati juda katta.");
        return bytes;
    }

    private const int MaxHello = 16 << 10;

    internal static Process Start(string name)
    {
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, name)) {
            WorkingDirectory = AppContext.BaseDirectory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, StandardInputEncoding = new UTF8Encoding(false), RedirectStandardOutput = true
        };
        return Process.Start(start) ?? throw new IOException("Media jarayoni boshlanmadi.");
    }

    internal static void Stop(Process process)
    {
        try { process.Kill(); }
        catch (InvalidOperationException) { /* Jarayon allaqachon tugagan. */ }
        catch (Win32Exception)
        {
            // Media jarayoni ota kanalining yopilishini ham kuzatadi.
            try { process.StandardInput.BaseStream.Close(); } catch (IOException) { }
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
    private static void Decode(Stream stream, Action<int, int, byte[]> present, Action<string>? note, CancellationToken token)
    {
        H264Decoder opened;
        try { opened = new(); }
        catch (VideoStreamException e)
        {
            note?.Invoke(e.Details);
            throw;
        }
        using var decoder = opened;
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
            try { decoder.Decode(unit.AsSpan(0, length), Present); }
            catch (VideoStreamException e)
            {
                note?.Invoke(e.Details);
                throw;
            }
            note?.Invoke(decoder.Details);
        }
    }
}
