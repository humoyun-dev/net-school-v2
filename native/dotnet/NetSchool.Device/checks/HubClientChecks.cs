using System.Net;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using NetSchool.Device;

internal static class HubClientChecks
{
    public static async Task RunAsync()
    {
        var ca = TestCa.Create("NetSchool test CA");
        var foreign = TestCa.Create("Begona CA");
        await Tls(ca, foreign);
        await Responses(ca);
        await Lanes(ca);
        await Streams(ca);
        await SignedBody(ca);
        Transient();
    }

    // SendJsonAsync tana bilan: server qabul qilgan metod, yo'l, timestamp va tana baytlari ustidan imzoni tekshiradi.
    private static async Task SignedBody(TestCa ca)
    {
        await using var hub = new TestHub(ca.Issue("localhost"), _ => TestReply.Json(200, "{\"ok\":true}"));
        var (key, publicKey) = DeviceKey.Generate();
        var id = Guid.NewGuid();
        using var client = new HubClient(hub.Origin, ca.Pem, new RequestSigner(key, id, null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        var reply = await client.SendJsonAsync(HttpMethod.Post, "/api/v1/device/heartbeat?x=a%20b", new { note = "o‘quvchi", n = 1 },
            CheckJson.Default.JsonNode, HubCall.Default, CancellationToken.None);
        Check.Eq(reply?["ok"]?.GetValue<bool>(), true, "tanali POST javobi o'qiladi");
        var seen = hub.Requests.Single();
        Check.Eq(seen.Headers["content-type"], "application/json", "tana content-type");
        var input = $"NSDEV1\nPOST\n{seen.Path}\n{seen.Headers["x-ns-timestamp"]}\n{Convert.ToHexStringLower(SHA256.HashData(seen.Body))}";
        var verifier = new Org.BouncyCastle.Crypto.Signers.Ed25519Signer();
        verifier.Init(false, new Org.BouncyCastle.Crypto.Parameters.Ed25519PublicKeyParameters(System.Buffers.Text.Base64Url.DecodeFromChars(publicKey)[^32..], 0));
        verifier.BlockUpdate(Encoding.UTF8.GetBytes(input));
        Check.True(verifier.VerifySignature(System.Buffers.Text.Base64Url.DecodeFromChars(seen.Headers["x-ns-signature"])), "imzo yuborilgan metod, yo'l va tana baytlarini qamraydi");
        Check.Eq(seen.Headers["x-ns-device-id"], id.ToString(), "tanali POST: qurilma id");
    }

    private static HubClient Client(TestHub hub, string? caPem, Func<long>? wall = null) =>
        new(hub.Origin, caPem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, wall ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())));

    private static Task<System.Text.Json.Nodes.JsonNode?> Get(HubClient c, string path = "/x", TimeSpan? timeout = null, HubLane lane = HubLane.Control) =>
        c.SendJsonAsync(HttpMethod.Get, path, null, CheckJson.Default.JsonNode,
            new HubCall { Lane = lane, Timeout = timeout ?? TimeSpan.FromSeconds(10) }, CancellationToken.None);

    private static async Task Tls(TestCa ca, TestCa foreign)
    {
        await using var hub = new TestHub(ca.Issue("localhost"), _ => TestReply.Json(200, "{\"ok\":true}"));
        using var good = Client(hub, ca.Pem);
        var reply = await Get(good);
        Check.Eq(reply?["ok"]?.GetValue<bool>(), true, "to'g'ri CA bilan javob 200");
        var seen = hub.Requests.Single();
        Check.True(seen.Headers.ContainsKey("x-ns-device-id") && seen.Headers.ContainsKey("x-ns-timestamp") &&
            seen.Headers.ContainsKey("x-ns-signature"), "so'rov imzolangan");

        var before = hub.Requests.Count;
        using var other = Client(hub, foreign.Pem);
        var e = await Check.ThrowsAsync<HubException>(() => Get(other), "begona CA: HubException");
        Check.Eq(e.Kind, HubErrorKind.Tls, "begona CA: Kind=Tls");
        using var system = Client(hub, null);
        e = await Check.ThrowsAsync<HubException>(() => Get(system), "CA berilmasa tizim ildizlari: rad");
        Check.Eq(e.Kind, HubErrorKind.Tls, "CA berilmasa: Kind=Tls");
        Check.Eq(hub.Requests.Count, before, "TLS rad etilganda so'rov hubga yetmaydi");

        await using var wrongName = new TestHub(ca.Issue("other.example"), _ => TestReply.Json(200, "{}"));
        using var named = Client(wrongName, ca.Pem);
        e = await Check.ThrowsAsync<HubException>(() => Get(named), "nomi mos kelmagan sertifikat rad etiladi");
        Check.Eq(e.Kind, HubErrorKind.Tls, "nom mos kelmasa Kind=Tls");
        Check.Eq(wrongName.Requests.Count, 0, "nom mos kelmasa so'rov yuborilmaydi");

        Check.True(!PinnedCa.Validate(null, null, System.Net.Security.SslPolicyErrors.RemoteCertificateNameMismatch, ca.Pem), "PinnedCa: nom mos kelmasa rad");
        Check.True(!PinnedCa.Validate(null, null, System.Net.Security.SslPolicyErrors.RemoteCertificateNotAvailable, null), "PinnedCa: sertifikat yo'q rad");
        Check.True(PinnedCa.Validate(null, null, System.Net.Security.SslPolicyErrors.None, null), "PinnedCa: CA yo'q, xato yo'q qabul");
        Check.True(!PinnedCa.Validate(null, null, System.Net.Security.SslPolicyErrors.RemoteCertificateChainErrors, null), "PinnedCa: CA yo'q, zanjir xatosi rad");
        Check.True(!PinnedCa.Validate(null, null, System.Net.Security.SslPolicyErrors.None, ca.Pem), "PinnedCa: CA bor, sertifikat yo'q rad");
        using var leaf = ca.Issue("localhost");
        Check.True(PinnedCa.Validate(leaf, null, System.Net.Security.SslPolicyErrors.RemoteCertificateChainErrors, ca.Pem), "PinnedCa: CA zanjiri qabul");
        Check.True(!PinnedCa.Validate(leaf, null, System.Net.Security.SslPolicyErrors.None, foreign.Pem), "PinnedCa: begona CA rad");
        Check.True(!PinnedCa.Validate(leaf, null, System.Net.Security.SslPolicyErrors.None, "bu PEM emas"), "PinnedCa: buzuq CA rad");

        // Maktab sinovidagi kabi: sertifikatning o'zi ildiz sifatida berilsa ham ishlaydi.
        using var self = TestCa.SelfSignedLeaf("localhost");
        await using var selfHub = new TestHub(self.Cert, _ => TestReply.Json(200, "{}"));
        using var selfClient = Client(selfHub, self.Pem);
        await Get(selfClient);
        Check.True(true, "o'z-o'zidan imzolangan hub sertifikati CA sifatida berilsa qabul");
    }

    private static async Task Responses(TestCa ca)
    {
        const int Limit = 2 * 1024 * 1024;
        byte[] Padded(int total) => Encoding.UTF8.GetBytes("{\"p\":\"" + new string('a', total - 8) + "\"}");
        await using var hub = new TestHub(ca.Issue("localhost"), r => r.Path switch
        {
            "/big" => new TestReply(200, Padded(Limit + 1), IsJson: true),
            "/edge" => new TestReply(200, Padded(Limit), IsJson: true),
            "/unauth" => TestReply.Json(401, "{\"error\":{\"code\":\"unauthenticated\",\"message\":\"Unauthenticated\"}}"),
            "/conflict" => TestReply.Json(409, "{\"error\":{\"code\":\"conflict\",\"message\":\"m\",\"reason\":\"mesh_node_not_found\"}}"),
            "/huge-error" => new TestReply(500, new byte[1024 * 1024]),
            "/garbled" => TestReply.Json(200, "bu json emas"),
            "/empty" => new TestReply(204, []),
            "/late" => TestReply.Json(200, "{}") with { DelayMs = 5_000 },
            "/ahead" => TestReply.Json(200, "{}") with { Date = DateTimeOffset.UtcNow.AddSeconds(60) },
            _ => TestReply.Json(200, "{}"),
        });
        using var client = Client(hub, ca.Pem);

        var big = await Check.ThrowsAsync<HubException>(() => Get(client, "/big"), "2 MiB+1 bayt javob xato bilan tugaydi");
        Check.Eq(big.Kind, HubErrorKind.Network, "katta javob: Kind=Network");
        Check.True((await Get(client, "/edge")) is not null, "aynan 2 MiB javob qabul qilinadi");

        var before = hub.Requests.Count;
        var denied = await Check.ThrowsAsync<HubException>(() => Get(client, "/unauth"), "401 HubException beradi");
        Check.Eq(denied.Status, 401, "401: Status");
        Check.Eq(denied.Code, "unauthenticated", "401: Code");
        Check.Eq(denied.Kind, HubErrorKind.Http, "401: Kind=Http");
        Check.Eq(hub.Requests.Count - before, 2, "401 da bir marta qayta imzolab yuboriladi");
        var stamps = hub.Requests.Skip(before).Select(r => long.Parse(r.Headers["x-ns-timestamp"])).ToArray();
        Check.True(stamps[1] > stamps[0], "qayta yuborishda timestamp yangi");

        var conflict = await Check.ThrowsAsync<HubException>(() => Get(client, "/conflict"), "409 xato konverti");
        Check.True(conflict is { Status: 409, Code: "conflict", Reason: "mesh_node_not_found" }, "409: code va reason alohida");
        var huge = await Check.ThrowsAsync<HubException>(() => Get(client, "/huge-error"), "katta xato tanasi");
        Check.True(huge is { Status: 500, Code: null }, "64 KiB dan katta xato tanasi o'qilmaydi, status qoladi");
        var garbled = await Check.ThrowsAsync<HubException>(() => Get(client, "/garbled"), "buzuq javob tanasi");
        Check.Eq(garbled.Code, "invalid_response", "buzuq javob: invalid_response");
        Check.True((await Get(client, "/empty")) is null, "204 javob null qaytaradi");

        await Get(client, "/p?wait=25&x=a%20b");
        Check.Eq(hub.Requests.Last().Path, "/p?wait=25&x=a%20b", "so'rov yo'li va so'rovi aynan yuboriladi");

        var timeout = await Check.ThrowsAsync<HubException>(() => Get(client, "/late", TimeSpan.FromMilliseconds(300)), "javob kechiksa Timeout");
        Check.Eq(timeout.Kind, HubErrorKind.Timeout, "Kind=Timeout");
        using var cancelled = new CancellationTokenSource(150);
        await Check.ThrowsAsync<OperationCanceledException>(
            () => client.SendJsonAsync(HttpMethod.Get, "/late", null, CheckJson.Default.JsonNode, new HubCall(), cancelled.Token),
            "chaqiruvchi bekor qilsa OperationCanceledException");

        // Hub vaqti 60 s oldinda: keyingi timestamp hub vaqtiga suriladi.
        await Get(client, "/ahead");
        await Get(client, "/next");
        var last = long.Parse(hub.Requests.Last().Headers["x-ns-timestamp"]);
        var skew = last - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Check.True(skew is > 55_000 and < 65_000, $"Date sarlavhasi imzo soatini suradi ({skew} ms)");
    }

    private static async Task Lanes(TestCa ca)
    {
        var active = 0;
        var maxActive = 0;
        await using var hub = new TestHub(ca.Issue("localhost"), r =>
        {
            if (r.Path == "/poll") return TestReply.Json(200, "{}") with { DelayMs = 800 };
            var now = Interlocked.Increment(ref active);
            maxActive = Math.Max(maxActive, now);
            return TestReply.Json(200, "{}") with { DelayMs = 100, After = () => Interlocked.Decrement(ref active) };
        });
        using var client = Client(hub, ca.Pem);
        var poll = Get(client, "/poll", TimeSpan.FromSeconds(5), HubLane.Poll);
        await Task.Delay(100);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => Get(client, "/control")));
        Check.True(!poll.IsCompleted, "poll yo'lagi control tugaguncha davom etadi");
        Check.Eq(maxActive, 1, "control yo'lagi so'rovlarni ketma-ket bajaradi");
        Check.True(watch.ElapsedMilliseconds >= 280, "control so'rovlari navbatda");
        await poll;
    }

    private static async Task Streams(TestCa ca)
    {
        var payload = RandomNumberGenerator.GetBytes(300_000);
        var uploaded = new List<byte[]>();
        await using var hub = new TestHub(ca.Issue("localhost"), r =>
        {
            if (r.Method == "PUT") { uploaded.Add(r.Body); return new TestReply(204, []); }
            return r.Path == "/missing" ? TestReply.Json(404, "{\"error\":{\"code\":\"not_found\"}}") : new TestReply(200, payload);
        });
        using var client = Client(hub, ca.Pem);
        var dir = Directory.CreateTempSubdirectory("ns-stream-").FullName;
        var file = Path.Combine(dir, "a.bin");
        await client.DownloadAsync("/file/1", file, payload.Length, CancellationToken.None);
        Check.True(File.ReadAllBytes(file).SequenceEqual(payload), "fayl yuklab olinadi");
        await Check.ThrowsAsync<IOException>(() => client.DownloadAsync("/file/1", file, payload.Length, CancellationToken.None), "mavjud vaqtinchalik faylni bosib ketmaydi");
        var small = Path.Combine(dir, "b.bin");
        await Check.ThrowsAsync<InvalidDataException>(() => client.DownloadAsync("/file/1", small, payload.Length - 1, CancellationToken.None), "e'londan katta fayl uziladi");
        Check.True(!File.Exists(small), "uzilgan yuklab olishdan fayl qolmaydi");
        var e = await Check.ThrowsAsync<HubException>(() => client.DownloadAsync("/missing", Path.Combine(dir, "c.bin"), 10, CancellationToken.None), "yuklab olishda 404");
        Check.Eq(e.Code, "not_found", "yuklab olish xatosi: Code");

        await client.UploadAsync("/file/2", new MemoryStream(payload), payload.Length, CancellationToken.None);
        Check.True(uploaded.Single().SequenceEqual(payload), "fayl yuklanadi");
        Check.True(hub.Requests.Last().Headers["content-type"] == "application/octet-stream", "yuklash content-type");
    }

    private static void Transient()
    {
        Check.True(new HubException(HubErrorKind.Network, null, null, null).IsTransient, "Network vaqtinchalik");
        Check.True(new HubException(HubErrorKind.Timeout, null, null, null).IsTransient, "Timeout vaqtinchalik");
        foreach (var s in new[] { 401, 408, 425, 429, 500, 503 })
            Check.True(new HubException(HubErrorKind.Http, s, null, null).IsTransient, $"HTTP {s} vaqtinchalik");
        foreach (var s in new[] { 400, 403, 404, 409 })
            Check.True(!new HubException(HubErrorKind.Http, s, null, null).IsTransient, $"HTTP {s} doimiy");
    }
}
