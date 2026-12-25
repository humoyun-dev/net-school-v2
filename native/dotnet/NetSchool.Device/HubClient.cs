using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace NetSchool.Device;

// `Control` ketma-ket (imzo tartibi buzilmasin); `Poll` uzoq long-poll alohida, control'ni to'smaydi.
public enum HubLane { Control, Poll }

public sealed record HubCall
{
    public static HubCall Default { get; } = new();
    public HubLane Lane { get; init; } = HubLane.Control;
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(10);
}

// Hub bilan imzolangan HTTPS (Companion `hub-client.ts`). TLS hech qachon yumshatilmaydi: CA berilsa faqat unga
// ishoniladi, nom har doim tekshiriladi. Redirect, cookie va proxy yo'q (Node ham muhit proxy'sini e'tiborsiz qoldirardi).
public sealed class HubClient : IDisposable
{
    private const int MaxResponseBytes = 2 * 1024 * 1024;
    private const int MaxErrorBytes = 64 * 1024;
    // Fayl uzatishda ma'lumot shuncha vaqt kelmasa uziladi (umumiy muddat cheklanmaydi).
    private static readonly TimeSpan StreamIdle = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMilliseconds(50);

    private readonly Uri _origin;
    private readonly string? _caPem;
    private readonly HttpClient _http;
    private readonly RequestSigner? _signer;
    private readonly SemaphoreSlim _control = new(1, 1);
    // Sertifikat tekshiruvi rad etgan handshake'lar soni: faqat shu o'zgarsa uzilish `Tls`, aks holda `Network` (hub qayta ishga tushayotganda
    // handshake uzilishi ham AuthenticationException beradi, lekin bu ishonch xatosi emas va tez qayta uriniladi).
    private int _certRejections;

    // `signer` null: imzosiz mijoz (ro'yxatdan o'tish claim'i; kalit hubga hali ma'lum emas).
    public HubClient(Uri origin, string? caPem, RequestSigner? signer) : this(origin, caPem, signer, null) { }

    internal HubClient(Uri origin, string? caPem, RequestSigner? signer, HubLocator? locator)
    {
        if (origin.Scheme != Uri.UriSchemeHttps || origin.UserInfo.Length != 0 || origin.PathAndQuery != "/")
            throw new ArgumentException("Hub origin faqat https://host[:port] bo'lishi kerak.", nameof(origin));
        _origin = origin;
        _caPem = caPem;
        _signer = signer;
        Locator = locator ?? HubLocator.For(origin, caPem);
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            UseProxy = false,
            AutomaticDecompression = DecompressionMethods.None,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            ConnectCallback = async (context, ct) =>
            {
                var stream = await Locator.ConnectAsync(context.DnsEndPoint, ct);
                if (stream is NetworkStream { Socket.LocalEndPoint: IPEndPoint { Address: var ip } })
                    LocalAddress = (ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip).ToString();
                return stream;
            },
            SslOptions = { RemoteCertificateValidationCallback = (_, c, ch, e) => ValidateServer(c as X509Certificate2, ch, e) },
        };
        _http = new HttpClient(handler, disposeHandler: true) { Timeout = Timeout.InfiniteTimeSpan };
    }

    public Uri Origin => _origin;
    public HubLocator Locator { get; }
    // Hubga ulangan tarmoq kartasining manzili (oxirgi ulanishdagi); hali ulanmagan bo'lsa null.
    public string? LocalAddress { get; private set; }
    // Miniatura soketi ham shu TLS qoidasi va topilgan manzil bilan ulanadi.
    internal HttpMessageInvoker Transport => _http;

    // WebSocket handshake (miniatura) HTTPS so'rovlari bilan bir xil imzo va TLS qoidalarini ishlatadi.
    internal IReadOnlyList<KeyValuePair<string, string>> Sign(HttpMethod method, string pathAndQuery, ReadOnlySpan<byte> body, bool retry = false) =>
        _signer?.Sign(method.Method, pathAndQuery, body, retry) ?? [];

    internal bool ValidateServer(X509Certificate2? leaf, X509Chain? chain, SslPolicyErrors errors)
    {
        var ok = PinnedCa.Validate(leaf, chain, errors, _caPem);
        if (!ok) Interlocked.Increment(ref _certRejections);
        Locator.Observe(ok);
        return ok;
    }

    public void Dispose()
    {
        _http.Dispose();
        _control.Dispose();
    }

    // Javob tanasi bo'sh (204) yoki `reply` null bo'lsa null qaytaradi.
    public async Task<T?> SendJsonAsync<T>(HttpMethod method, string path, object? body, JsonTypeInfo<T>? reply, HubCall call, CancellationToken ct)
        where T : class
    {
        var payload = body is null ? null : JsonSerializer.SerializeToUtf8Bytes(body, body.GetType(), JsonSerializerOptions.Web);
        var (status, bytes) = await SendRawAsync(method, path, payload, call, ct);
        if (reply == null || bytes.Length == 0) return null;
        try { return JsonSerializer.Deserialize(bytes, reply); }
        catch (JsonException) { throw new HubException(HubErrorKind.Http, status, "invalid_response", null, "hub answered with an unexpected body"); }
    }

    internal async Task<(int Status, byte[] Body)> SendRawAsync(HttpMethod method, string path, byte[]? payload, HubCall call, CancellationToken ct)
    {
        if (call.Lane == HubLane.Poll) return await ExchangeAsync(method, path, payload, call, ct);
        await _control.WaitAsync(ct);
        try { return await ExchangeAsync(method, path, payload, call, ct); }
        finally { _control.Release(); }
    }

    private async Task<(int Status, byte[] Body)> ExchangeAsync(HttpMethod method, string path, byte[]? payload, HubCall call, CancellationToken ct)
    {
        var res = await OnceAsync(method, path, payload, call, ct);
        // 401: soat noto'g'ri yoki imzolar tartibi buzilgan bo'lishi mumkin. Soat Date bilan moslangan, bir marta qayta imzolanadi.
        // Imzosiz so'rovda qayta urinilmaydi (rad etilgan token hub cheklovini ikki marta urmasin).
        if (res.Status == 401 && _signer != null)
        {
            await Task.Delay(RetryDelay, ct);
            res = await OnceAsync(method, path, payload, call, ct, retry: true);
        }
        return res.Status is >= 200 and < 300 ? res : throw HttpError(res.Status, res.Body);
    }

    private async Task<(int Status, byte[] Body)> OnceAsync(HttpMethod method, string path, byte[]? payload, HubCall call, CancellationToken ct, bool retry = false)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(call.Timeout);
        var rejections = Volatile.Read(ref _certRejections);
        try
        {
            using var request = Signed(method, path, payload, retry);
            if (payload != null)
            {
                request.Content = new ByteArrayContent(payload);
                request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            }
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            SyncClock(response);
            var status = (int)response.StatusCode;
            var ok = status is >= 200 and < 300;
            return (status, await ReadCappedAsync(response, ok ? MaxResponseBytes : MaxErrorBytes, ok, deadline.Token));
        }
        catch (Exception e) when (e is not HubException) { throw Wrap(e, ct, rejections); }
    }

    // Javob tanasini `limit` gacha o'qiydi. `strict`: oshsa xato; aks holda (xato konverti) qolgani tashlanadi.
    private static async Task<byte[]> ReadCappedAsync(HttpResponseMessage response, int limit, bool strict, CancellationToken ct)
    {
        if (strict && response.Content.Headers.ContentLength > limit) throw TooLarge();
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await stream.ReadAsync(chunk, ct)) > 0)
        {
            if (buffer.Length + read > limit)
            {
                if (strict) throw TooLarge();
                buffer.Write(chunk, 0, (int)(limit - buffer.Length));
                break;
            }
            buffer.Write(chunk, 0, read);
        }
        return buffer.ToArray();
    }

    private static HubException TooLarge() =>
        new(HubErrorKind.Network, null, "response_too_large", null, "hub response too large");

    // Hub vaqti bilan imzo soatini moslash: har javobdagi Date (soniya aniqligida).
    private void SyncClock(HttpResponseMessage response)
    {
        if (response.Headers.Date is { } date) _signer?.SyncClock(date.ToUnixTimeMilliseconds());
    }

    // Imzolangan matn aynan yuboriladigan `PathAndQuery`: Uri normalizatsiyasi imzoni buzmasin.
    private HttpRequestMessage Signed(HttpMethod method, string path, byte[]? payload, bool retry)
    {
        if (!path.StartsWith('/') || path.StartsWith("//", StringComparison.Ordinal) || path.Contains('#'))
            throw new ArgumentException("Yo'l '/' bilan boshlanishi kerak.", nameof(path));
        var uri = new Uri(_origin, path);
        var request = new HttpRequestMessage(method, uri);
        request.Headers.Accept.ParseAdd("application/json");
        foreach (var (name, value) in Sign(method, uri.PathAndQuery, payload ?? [], retry))
            request.Headers.TryAddWithoutValidation(name, value);
        return request;
    }

    // Hub xato konverti `{ error: { code, message, reason } }`; JSON bo'lmasa faqat status qoladi.
    private static HubException HttpError(int status, byte[] body)
    {
        string? code = null, reason = null, message = null;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("error", out var error) &&
                error.ValueKind == JsonValueKind.Object)
            {
                string? Text(string name) => error.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
                code = Text("code");
                reason = Text("reason");
                message = Text("message");
            }
        }
        catch (JsonException) { }
        return new HubException(HubErrorKind.Http, status, code, reason, message ?? $"hub answered {status}");
    }

    // Chaqiruvchi bekor qilsa OperationCanceledException qoladi. TLS xatosi (zanjir, nom, CA) hech qachon qayta urinilmaydi.
    private Exception Wrap(Exception e, CancellationToken ct, int rejectionsBefore)
    {
        if (e is OperationCanceledException)
        {
            if (ct.IsCancellationRequested) return e;
            Locator.Observe(false); // hub manzilidagi begona qurilma ulanishni qabul qilib, jim turgan bo'lishi mumkin
            return new HubException(HubErrorKind.Timeout, null, null, null, "hub request timed out", e);
        }
        for (var inner = e; inner != null; inner = inner.InnerException)
            if (inner is AuthenticationException || (inner is HttpRequestException { HttpRequestError: HttpRequestError.SecureConnectionError }))
            {
                Locator.Observe(false);
                if (Volatile.Read(ref _certRejections) != rejectionsBefore) return new HubException(HubErrorKind.Tls, null, null, null, e.Message, e);
                break;
            }
        return new HubException(HubErrorKind.Network, null, null, null, e.Message, e);
    }

    // Dars fayllari oqim bilan, control navbatini to'smaydi. Imzo bo'sh tana ustida; baytlar oldin imzolangan
    // e'londagi SHA-256 bilan bog'langan. `size` e'lon qilingan hajm: oshsa uziladi.
    public Task DownloadAsync(string path, string tempFile, long size, CancellationToken ct) =>
        StreamAsync(HttpMethod.Get, path, null, 0, async (response, idle) =>
        {
            FileStream? file = null;
            try
            {
                file = new FileStream(tempFile, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                await using var body = await response.Content.ReadAsStreamAsync(idle.Token);
                var chunk = new byte[64 * 1024];
                long total = 0;
                for (;;)
                {
                    int read;
                    try { read = await body.ReadAsync(chunk, idle.Token); }
                    catch (Exception e) when (e is not HubException) { throw Wrap(e, ct, _certRejections); }
                    if (read == 0) break;
                    idle.CancelAfter(StreamIdle);
                    total += read;
                    if (total > size) throw new InvalidDataException("file is larger than declared");
                    await file.WriteAsync(chunk.AsMemory(0, read), CancellationToken.None);
                }
                file.Flush(true); // diskka yetmay turib SHA-256 tekshiruvi va "(2)" qaroriga o'tilmasin
            }
            catch
            {
                // Faqat o'zimiz yaratgan yarim faylni o'chiramiz (mavjud fayl xatosida file null).
                if (file != null)
                {
                    await file.DisposeAsync();
                    try { File.Delete(tempFile); } catch (IOException) { }
                }
                throw;
            }
            await file.DisposeAsync();
        }, ct);

    public Task UploadAsync(string path, Stream from, long size, CancellationToken ct) =>
        StreamAsync(HttpMethod.Put, path, from, size, (_, _) => Task.CompletedTask, ct);

    private async Task StreamAsync(HttpMethod method, string path, Stream? from, long size,
        Func<HttpResponseMessage, CancellationTokenSource, Task> consume, CancellationToken ct)
    {
        using var idle = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var start = from is { CanSeek: true } ? from.Position : 0;
        for (var attempt = 0; ; attempt++)
        {
            idle.CancelAfter(StreamIdle);
            HttpResponseMessage response;
            var rejections = Volatile.Read(ref _certRejections);
            try
            {
                using var request = Signed(method, path, null, attempt > 0);
                if (from != null) request.Content = new IdleContent(from, size, idle, StreamIdle);
                response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, idle.Token);
            }
            catch (Exception e) when (e is not HubException) { throw Wrap(e, ct, rejections); }
            using (response)
            {
                SyncClock(response);
                var status = (int)response.StatusCode;
                // 401: parallel so'rov imzo tartibini buzgan bo'lishi mumkin; oqimni qaytadan o'qib bo'lsa, bir marta qayta imzolanadi.
                if (status == 401 && attempt == 0 && (from == null || from.CanSeek))
                {
                    if (from != null) from.Position = start;
                    await Task.Delay(RetryDelay, ct);
                    continue;
                }
                if (status is < 200 or >= 300)
                {
                    byte[] body;
                    try { body = await ReadCappedAsync(response, MaxErrorBytes, false, idle.Token); }
                    catch (Exception e) when (e is not HubException) { throw Wrap(e, ct, _certRejections); }
                    throw HttpError(status, body);
                }
                await consume(response, idle);
                return;
            }
        }
    }

    // Yuklash tanasi: har bo'lakdan keyin jimlik taymeri yangilanadi.
    private sealed class IdleContent : HttpContent
    {
        private readonly Stream _from;
        private readonly long _size;
        private readonly CancellationTokenSource _idle;
        private readonly TimeSpan _limit;

        public IdleContent(Stream from, long size, CancellationTokenSource idle, TimeSpan limit)
        {
            (_from, _size, _idle, _limit) = (from, size, idle, limit);
            Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            SerializeToStreamAsync(stream, context, CancellationToken.None);

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken ct)
        {
            var chunk = new byte[64 * 1024];
            long left = _size;
            while (left > 0)
            {
                var read = await _from.ReadAsync(chunk.AsMemory(0, (int)Math.Min(chunk.Length, left)), ct);
                if (read == 0) throw new EndOfStreamException("upload source is shorter than declared");
                await stream.WriteAsync(chunk.AsMemory(0, read), ct);
                left -= read;
                _idle.CancelAfter(_limit);
            }
        }

        protected override bool TryComputeLength(out long length)
        {
            length = _size;
            return true;
        }
    }
}
