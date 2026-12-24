using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace NetSchool.Device;

// Hub IP'si almashganda uni qaytadan topadi (ADR 0033). Faqat TCP ulanish manzili o'zgaradi: URL, imzo va sertifikatdagi nom eskiligicha
// qoladi, shuning uchun TLS yumshatilmaydi va boshqa qurilma o'zini hub deb ko'rsata olmaydi.
// Hub bir daqiqadan ortiq javob bermasa hubning oldingi /24 tarmog'i va shu kompyuterning /24 tarmoqlari qidiriladi: ulangan, sertifikati shu CA
// va shu nom bilan tasdiqlangan birinchi manzil olinadi. DNS nomli hub qidirilmaydi: uning manzilini DNS beradi.
public sealed class HubLocator
{
    private const int Parallel = 32;
    private static readonly TimeSpan ConnectWait = TimeSpan.FromSeconds(1), MovedWait = TimeSpan.FromSeconds(3), TlsWait = TimeSpan.FromSeconds(5);
    internal const long OutageMs = 60_000, FirstPauseMs = 60_000, MaxPauseMs = 300_000;
    private static readonly ConcurrentDictionary<(string, string?), HubLocator> Shared = new();

    // Topilgan manzil shu faylda: kompyuter yoqilganda qaytadan qidirilmaydi. Mijozlar yaratilishidan oldin qo'yiladi.
    public static string? StateFile { get; set; }
    public static Action<string> Log { get; set; } = _ => { };

    private readonly Uri _origin;
    private readonly string? _caPem;
    private readonly IPAddress? _home;
    private readonly string? _file;
    private readonly Func<IPAddress, int, CancellationToken, Task<Stream>> _dial;
    private readonly Func<IEnumerable<IPAddress>> _local;
    private readonly Func<long> _nowMs;
    private readonly Lock _state = new();
    private IPAddress? _moved;
    private long? _missedSince;
    private long _nextScan, _pause = FirstPauseMs;
    // Hamma kompyuter bir paytda qidirmasin.
    private readonly long _jitter = Random.Shared.NextInt64(OutageMs);
    private Task? _scan;

    // Bitta hub uchun hamma mijoz (qurilma, helper, miniatura) bitta manzilni ko'radi.
    public static HubLocator For(Uri origin, string? caPem) =>
        Shared.GetOrAdd((origin.GetLeftPart(UriPartial.Authority), caPem), _ => new HubLocator(origin, caPem, StateFile));

    internal HubLocator(Uri origin, string? caPem, string? file, Func<IPAddress, int, CancellationToken, Task<Stream>>? dial = null,
        Func<IEnumerable<IPAddress>>? local = null, Func<long>? nowMs = null)
    {
        (_origin, _caPem, _file) = (origin, caPem, file);
        (_dial, _local, _nowMs) = (dial ?? DialAsync, local ?? LocalAddresses, nowMs ?? (() => Environment.TickCount64));
        _home = IPAddress.TryParse(origin.Host, out var ip) && Private(ip) ? ip : null;
        if (_home == null || file == null) return;
        try
        {
            // Birinchi qator — qaysi hub uchun: kompyuter boshqa (yoki yangi CA bilan qayta qurilgan) hubga o'tkazilgan bo'lsa eski manzil ishlatilmaydi.
            if (File.ReadAllLines(file) is [var hub, var saved] && hub == Identity && IPAddress.TryParse(saved, out var last) && Private(last) && !last.Equals(_home)) _moved = last;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    private string Identity => $"{_origin.Authority} {Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(_caPem ?? "")))}";

    // Hub boshqa manzilda topilgan bo'lsa o'sha IP; o'z manzilida bo'lsa null.
    public string? Address
    {
        get { lock (_state) return _moved?.ToString(); }
    }

    internal Task? Scan
    {
        get { lock (_state) return _scan; }
    }

    // `SocketsHttpHandler.ConnectCallback`.
    internal async ValueTask<Stream> ConnectAsync(DnsEndPoint target, CancellationToken ct)
    {
        IPAddress? moved;
        lock (_state) moved = _moved;
        try
        {
            if (moved == null) return _home != null ? await _dial(_home, target.Port, ct) : await DialAsync(target, ct);
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(MovedWait);
            try { return await _dial(moved, target.Port, limit.Token); }
            // Hub o'z manziliga qaytgan bo'lishi mumkin: qidiruv kutilmaydi, lekin sertifikati tasdiqlanmaguncha eslab qolingan manzil almashmaydi.
            catch (Exception e) when (e is SocketException or OperationCanceledException && !ct.IsCancellationRequested)
            {
                if (!await IsHubAsync(_home!, ct)) throw;
                Adopt(_home!);
                return await _dial(_home!, target.Port, ct);
            }
        }
        // Yo'q manzilga ulanish Windows'da ~21 s kutadi: so'rov muddati tugagani ham uzilish.
        catch (Exception e) when (e is SocketException or OperationCanceledException)
        {
            Missed();
            throw;
        }
    }

    // TLS natijasi: eski manzilni boshqa qurilma egallagan bo'lsa ham hub yo'qolgan (sertifikati begona yoki TLS'ning o'zi chiqmadi).
    internal void Observe(bool trusted)
    {
        if (!trusted)
        {
            Missed();
            return;
        }
        lock (_state) (_missedSince, _nextScan, _pause) = (null, 0, FirstPauseMs);
    }

    private void Missed()
    {
        if (_home == null) return;
        lock (_state)
        {
            var now = _nowMs();
            _missedSince ??= now;
            if (now - _missedSince < OutageMs + _jitter || now < _nextScan || _scan is { IsCompleted: false }) return;
            _scan = Task.Run(ScanAsync);
        }
    }

    private async Task ScanAsync()
    {
        IPAddress? found = null;
        try { found = await FindAsync(); }
        catch (Exception e) { Log($"hubni qidirish yakunlanmadi: {e.GetType().Name}"); }
        lock (_state)
        {
            _nextScan = _nowMs() + _pause + _jitter / 2;
            _pause = Math.Min(_pause * 2, MaxPauseMs);
            if (found == null || found.Equals(_moved ?? _home)) return;
        }
        Adopt(found);
    }

    private void Adopt(IPAddress found)
    {
        lock (_state) _moved = found.Equals(_home) ? null : found;
        Log($"hub yangi manzilda topildi: {found}");
        Save(found);
    }

    private void Save(IPAddress address)
    {
        if (_file == null) return;
        try { File.WriteAllLines(_file, [Identity, address.ToString()]); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Log($"hub manzili saqlanmadi: {e.GetType().Name}"); }
    }

    private async Task<IPAddress?> FindAsync()
    {
        IPAddress? last;
        lock (_state) last = _moved;
        IPAddress? found = null;
        using var stop = new CancellationTokenSource();
        try
        {
            await System.Threading.Tasks.Parallel.ForEachAsync(Candidates(_home!, last, _local()),
                new ParallelOptions { MaxDegreeOfParallelism = Parallel, CancellationToken = stop.Token }, async (ip, ct) =>
                {
                    if (!await IsHubAsync(ip, ct)) return;
                    Interlocked.CompareExchange(ref found, ip, null);
                    await stop.CancelAsync();
                });
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        return found;
    }

    // Avval ma'lum manzillar, keyin ularning va shu kompyuterning /24 tarmoqlari. Faqat xususiy tarmoqlar.
    internal static IEnumerable<IPAddress> Candidates(IPAddress home, IPAddress? last, IEnumerable<IPAddress> local)
    {
        IPAddress[] known = last == null ? [home] : [home, last];
        var nets = known.Concat(local).Where(Private).Select(ip => ip.GetAddressBytes()).Select(b => (b[0], b[1], b[2])).Distinct();
        return known.Concat(nets.SelectMany(n => Enumerable.Range(1, 254).Select(i => new IPAddress([n.Item1, n.Item2, n.Item3, (byte)i])))).Distinct();
    }

    private async Task<bool> IsHubAsync(IPAddress ip, CancellationToken ct)
    {
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(ConnectWait);
            await using var tcp = await _dial(ip, _origin.Port, limit.Token);
            limit.CancelAfter(TlsWait);
            await using var tls = new SslStream(tcp);
            await tls.AuthenticateAsClientAsync(new SslClientAuthenticationOptions
            {
                TargetHost = _origin.Host,
                RemoteCertificateValidationCallback = (_, leaf, chain, errors) => PinnedCa.Validate(leaf as X509Certificate2, chain, errors, _caPem),
            }, limit.Token);
            return true;
        }
        catch (Exception e) when (e is SocketException or IOException or AuthenticationException || (e is OperationCanceledException && !ct.IsCancellationRequested))
        {
            return false;
        }
    }

    internal static bool Private(IPAddress ip) =>
        ip.AddressFamily == AddressFamily.InterNetwork && ip.GetAddressBytes() is [10, ..] or [172, >= 16 and < 32, ..] or [192, 168, ..];

    // Shlyuzi bor tarmoqlar: Hyper-V va VPN'ning ichki adapterlari qidirilmaydi.
    private static IEnumerable<IPAddress> LocalAddresses() =>
        [.. NetworkInterface.GetAllNetworkInterfaces().Where(n => n.OperationalStatus == OperationalStatus.Up).Select(n => n.GetIPProperties())
            .Where(p => p.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork)).SelectMany(p => p.UnicastAddresses).Select(a => a.Address)];

    private static Task<Stream> DialAsync(IPAddress ip, int port, CancellationToken ct) => DialAsync(new IPEndPoint(ip, port), ct);

    private static async Task<Stream> DialAsync(EndPoint target, CancellationToken ct)
    {
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            await socket.ConnectAsync(target, ct);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }
}
