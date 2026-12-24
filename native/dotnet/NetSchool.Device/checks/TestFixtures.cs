using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using NetSchool.Device;

// Umumiy sinov jihozlari: DeviceCheck va ServiceCheck (havola orqali) ishlatadi.
internal static class Check
{
    public static void True(bool condition, string name)
    {
        if (!condition) throw new InvalidOperationException($"YIQILDI: {name}");
        Console.WriteLine($"OK {name}");
    }

    public static void Eq<T>(T actual, T expected, string name) =>
        True(EqualityComparer<T>.Default.Equals(actual, expected), $"{name} (kutilgan {expected}, olingan {actual})");

    public static T Throws<T>(Action action, string name) where T : Exception
    {
        try { action(); }
        catch (T e) { Console.WriteLine($"OK {name}"); return e; }
        throw new InvalidOperationException($"YIQILDI: {name} (istisno chiqmadi)");
    }

    public static async Task<T> ThrowsAsync<T>(Func<Task> action, string name) where T : Exception
    {
        try { await action(); }
        catch (T e) { Console.WriteLine($"OK {name}"); return e; }
        throw new InvalidOperationException($"YIQILDI: {name} (istisno chiqmadi)");
    }

    // Repo ildizidan nisbiy fayl (nsdotnet /repo ichida, lokal ishga tushirishda yuqoriga qarab qidiriladi).
    public static string RepoFile(string relative)
    {
        for (var dir = new DirectoryInfo(Directory.GetCurrentDirectory()); dir != null; dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, relative);
            if (File.Exists(path)) return path;
        }
        throw new FileNotFoundException(relative);
    }
}

internal sealed class FakeClock : IClock
{
    public long MonotonicMs { get; set; }
    public long UptimeMs { get; set; } = 5_000_000;
    public long WallMs { get; set; } = 1_800_000_000_000;
    public long BootWallMs => WallMs - UptimeMs;

    // Haqiqiy vaqt o'tishi: monoton ham, uptime ham, devor soati ham.
    public void Advance(long ms)
    {
        MonotonicMs += ms;
        UptimeMs += ms;
        WallMs += ms;
    }
}

internal sealed record TestRequest(string Method, string Path, Dictionary<string, string> Headers, byte[] Body);

internal sealed record TestReply(int Status, byte[] Body, bool IsJson = false, DateTimeOffset? Date = null, int DelayMs = 0, Action? After = null)
{
    // E'lon qilingan `content-length` (tanadan katta: javob o'rtasida uzilgan yuklab olish).
    public int? DeclaredLength { get; init; }
    public static TestReply Json(int status, string body) => new(status, Encoding.UTF8.GetBytes(body), true);
}

internal sealed class TestCa
{
    private readonly X509Certificate2 _root;
    public string Pem => _root.ExportCertificatePem();
    private TestCa(X509Certificate2 root) => _root = root;

    public static TestCa Create(string name)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest($"CN={name}", key, HashAlgorithmName.SHA256);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true));
        var now = DateTimeOffset.UtcNow;
        // Ildiz kaliti bilan keyinroq imzolash uchun xotirada qoladi.
        using var self = request.CreateSelfSigned(now.AddDays(-1), now.AddDays(1));
        return new TestCa(X509CertificateLoader.LoadPkcs12(self.Export(X509ContentType.Pfx), null));
    }

    public X509Certificate2 Issue(string host)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest($"CN={host}", key, HashAlgorithmName.SHA256);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, false));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension([new Oid("1.3.6.1.5.5.7.3.1")], false));
        var san = new SubjectAlternativeNameBuilder();
        if (IPAddress.TryParse(host, out var ip)) san.AddIpAddress(ip);
        else san.AddDnsName(host);
        request.CertificateExtensions.Add(san.Build());
        var now = DateTimeOffset.UtcNow;
        using var signed = request.Create(_root, now.AddHours(-1), now.AddHours(1), RandomNumberGenerator.GetBytes(16));
        return X509CertificateLoader.LoadPkcs12(signed.CopyWithPrivateKey(key).Export(X509ContentType.Pfx), null);
    }

    public sealed class Leaf(X509Certificate2 cert) : IDisposable
    {
        public X509Certificate2 Cert { get; } = cert;
        public string Pem => Cert.ExportCertificatePem();
        public void Dispose() => Cert.Dispose();
    }

    public static Leaf SelfSignedLeaf(string host)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest($"CN={host}", key, HashAlgorithmName.SHA256);
        var san = new SubjectAlternativeNameBuilder();
        san.AddDnsName(host);
        request.CertificateExtensions.Add(san.Build());
        var now = DateTimeOffset.UtcNow;
        using var cert = request.CreateSelfSigned(now.AddHours(-1), now.AddHours(1));
        return new Leaf(X509CertificateLoader.LoadPkcs12(cert.Export(X509ContentType.Pfx), null));
    }
}

// Jarayon ichidagi minimal HTTPS/1.1 server: har javobdan keyin ulanish yopiladi.
internal sealed class TestHub : IAsyncDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 _cert;
    private readonly Func<TestRequest, TestReply> _handler;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _loop;
    private readonly List<Task> _connections = [];

    private int _accepted;

    public Uri Origin { get; }
    // Birinchi shuncha ulanish handshake'dan oldin uziladi (hub qayta ishga tushayotgandek).
    public int DropFirst { get; set; }
    // true: hub yopiq (ulanish qabul qilinadi-yu, handshake'dan oldin uziladi). Reconnect sinovlari uzilish va tiklanishni taqlid qiladi.
    private volatile bool _down;
    public bool Down { get => _down; set => _down = value; }
    // Qabul qilingan TCP ulanishlar soni (TLS rad etilgan urinishlar ham).
    public int Accepted => Volatile.Read(ref _accepted);
    public System.Collections.Concurrent.ConcurrentQueue<TestRequest> Seen { get; } = new();
    public IReadOnlyCollection<TestRequest> Requests => Seen;

    public TestHub(X509Certificate2 cert, Func<TestRequest, TestReply> handler)
    {
        _cert = cert;
        _handler = handler;
        _listener.Start();
        Origin = new Uri($"https://localhost:{((IPEndPoint)_listener.LocalEndpoint).Port}");
        _loop = Task.Run(AcceptAsync);
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (true)
            {
                var tcp = await _listener.AcceptTcpClientAsync(_stop.Token);
                lock (_connections) _connections.Add(Task.Run(() => ServeAsync(tcp)));
            }
        }
        catch (OperationCanceledException) { }
        // Yopilish ikki qabul orasiga to'g'ri kelsa: to'xtatilgan listener "Not listening" beradi.
        catch (InvalidOperationException) when (_stop.IsCancellationRequested) { }
    }

    private async Task ServeAsync(TcpClient tcp)
    {
        using var _ = tcp;
        if (Interlocked.Increment(ref _accepted) <= DropFirst || _down) return;
        try
        {
            await using var tls = new SslStream(tcp.GetStream());
            await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = _cert }, _stop.Token);
            var head = new List<byte>();
            var one = new byte[1];
            while (!(head.Count >= 4 && head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n'))
            {
                if (await tls.ReadAsync(one, _stop.Token) == 0) return;
                head.Add(one[0]);
            }
            var lines = Encoding.ASCII.GetString(head.ToArray()).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            var parts = lines[0].Split(' ');
            var headers = lines.Skip(1).Select(l => l.Split(':', 2)).ToDictionary(p => p[0].Trim().ToLowerInvariant(), p => p[1].Trim());
            var body = new byte[headers.TryGetValue("content-length", out var len) ? int.Parse(len) : 0];
            await tls.ReadExactlyAsync(body, _stop.Token);
            var request = new TestRequest(parts[0], parts[1], headers, body);
            Seen.Enqueue(request);
            var reply = _handler(request);
            if (reply.DelayMs > 0) await Task.Delay(reply.DelayMs, _stop.Token);
            var text = new StringBuilder($"HTTP/1.1 {reply.Status} X\r\nconnection: close\r\ncontent-length: {reply.DeclaredLength ?? reply.Body.Length}\r\n");
            if (reply.IsJson) text.Append("content-type: application/json\r\n");
            if (reply.Date is { } date) text.Append($"date: {date.UtcDateTime:R}\r\n");
            text.Append("\r\n");
            await tls.WriteAsync(Encoding.ASCII.GetBytes(text.ToString()), _stop.Token);
            await tls.WriteAsync(reply.Body, _stop.Token);
            await tls.FlushAsync(_stop.Token);
            reply.After?.Invoke();
        }
        catch (Exception e) when (e is IOException or System.Security.Authentication.AuthenticationException or OperationCanceledException or ObjectDisposedException or SocketException) { }
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        _listener.Stop();
        await _loop;
        Task[] all;
        lock (_connections) all = [.. _connections];
        await Task.WhenAll(all);
        _cert.Dispose();
    }
}
