using System.Buffers.Text;
using System.Text.Json;
using NetSchool.Device;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;

internal static class SignerChecks
{
    public static void Run()
    {
        Vectors();
        Monotonic();
        ClockSync();
        HelperHeader();
        Claim();
    }

    private static string Header(IReadOnlyList<KeyValuePair<string, string>> headers, string name) =>
        headers.SingleOrDefault(h => h.Key == name).Value;

    private static void Vectors()
    {
        using var doc = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("packages/contracts/fixtures/device-signature.json")));
        var count = 0;
        foreach (var v in doc.RootElement.GetProperty("vectors").EnumerateArray())
        {
            var name = v.GetProperty("name").GetString()!;
            var ts = v.GetProperty("timestamp").GetInt64();
            var signer = new RequestSigner(DeviceKey.FromPem(v.GetProperty("privateKeyPem").GetString()!),
                Guid.Parse(v.GetProperty("deviceId").GetString()!), null, () => ts);
            var headers = signer.Sign(v.GetProperty("method").GetString()!, v.GetProperty("pathWithQuery").GetString()!,
                Convert.FromBase64String(v.GetProperty("bodyBase64").GetString()!));
            Check.Eq(Header(headers, "x-ns-signature"), v.GetProperty("expectedSignature").GetString()!, $"NSDEV1 imzosi: {name}");
            Check.Eq(Header(headers, "x-ns-timestamp"), ts.ToString(), $"NSDEV1 timestamp: {name}");
            Check.Eq(Header(headers, "x-ns-device-id"), v.GetProperty("deviceId").GetString()!, $"NSDEV1 qurilma id: {name}");
            Check.True(headers.All(h => h.Key != "x-ns-signer"), $"signer berilmasa sarlavha yo'q: {name}");
            count++;
        }
        Check.True(count >= 3, "fixture vektorlari o'qildi");
    }

    private static RequestSigner Fresh(Func<long> wall, string? signer = null) =>
        new(DeviceKey.Generate().Key, Guid.NewGuid(), signer, wall);

    private static void Monotonic()
    {
        var signer = Fresh(() => 5_000);
        var stamps = Enumerable.Range(0, 3).Select(_ => Header(signer.Sign("GET", "/x", []), "x-ns-timestamp")).ToArray();
        Check.True(stamps.SequenceEqual(["5000", "5001", "5002"]), "bir millisekundda timestamp qat'iy o'sadi");
    }

    private static void ClockSync()
    {
        long now = 1_800_000_000_000;
        var signer = Fresh(() => now);
        signer.SyncClock(now + 10_000);
        Check.Eq(signer.HubTimeMs() - now, 10_000L, "soat farqi 5 s dan oshsa hub vaqtiga suriladi");
        signer.SyncClock(now + 3_000);
        Check.Eq(signer.HubTimeMs() - now, 0L, "soat farqi 5 s ichida bo'lsa offset nolga qaytadi");

        // Date soniyaga kesilgani uchun 5 s chegarasida offset almashib turadi: timestamp hech qachon kamaymasligi kerak.
        signer = Fresh(() => now);
        var last = 0L;
        var monotone = true;
        for (var i = 0; i < 20; i++)
        {
            signer.SyncClock(now + (i % 2 == 0 ? 5_200 : 4_300));
            var ts = long.Parse(Header(signer.Sign("GET", "/x", []), "x-ns-timestamp"));
            monotone &= ts > last;
            last = ts;
        }
        Check.True(monotone, "5 s chegarasida offset almashsa ham timestamp kamaymaydi");

        // Oldinda ketgan soat bilan yozilgan timestamp'lar to'g'rilangan soatdan davom etadi.
        signer = Fresh(() => now);
        signer.SyncClock(now + 60_000);
        var ahead = long.Parse(Header(signer.Sign("GET", "/x", []), "x-ns-timestamp"));
        signer.SyncClock(now);
        var back = long.Parse(Header(signer.Sign("GET", "/x", []), "x-ns-timestamp"));
        Check.True(ahead == now + 60_000 && back <= now + 1, "offset qaytganda timestamp kelajakda qolib ketmaydi");

        // Media token tekshiruvi (`hello.clockOffsetMs`): imzodagi 5 s o'lik zona yaramaydi, chunki hub 600 s token beradi.
        signer = Fresh(() => now);
        Check.True(signer.HubOffsetCeilingMs() == 0 && signer.KnownHubTimeMs() == null, "hub `Date` hali ko'rilmagan: media offset 0, hub vaqti noma'lum");
        long wall = now, ticks = 500;
        var stepped = new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => wall, () => ticks);
        stepped.SyncClock(now - 60_000);
        Check.Eq(stepped.KnownHubTimeMs(), now - 60_000, "hub `Date` ko'rilgach hub vaqti ma'lum");
        (wall, ticks) = (now + 30L * 86_400_000, 1_500);
        Check.Eq(stepped.KnownHubTimeMs(), now - 59_000, "hub uzilganda kompyuter sanasi 30 kun oldinga sursa ham hub vaqti siljimaydi");
        foreach (var behind in new[] { 0L, 1_000L, 5_000L, 300_000L })
        {
            // `Date` soniyaga kesilgan: haqiqiy farqdan 999 ms gacha kam ko'rsatadi.
            signer.SyncClock(now + behind - 999);
            var offset = signer.HubOffsetCeilingMs();
            Check.True(offset >= behind && offset <= behind + 1_000, $"kompyuter {behind} ms orqada: media offset {offset} farqdan kam emas, 1 s dan ortiq oshmaydi");
        }
        signer.SyncClock(now + 4_001);
        Check.True(signer.HubTimeMs() == now && signer.HubOffsetCeilingMs() == 5_001, "5 s ichidagi farqda imzo soati tuzatilmaydi, media offset esa beriladi");
    }

    private static void HelperHeader()
    {
        const long ts = 1_800_000_000_000;
        var pem = JsonDocument.Parse(File.ReadAllBytes(Check.RepoFile("packages/contracts/fixtures/device-signature.json")))
            .RootElement.GetProperty("vectors")[0].GetProperty("privateKeyPem").GetString()!;
        var id = Guid.NewGuid();
        var plain = new RequestSigner(DeviceKey.FromPem(pem), id, null, () => ts).Sign("GET", "/api/v1/device/lock", []);
        var helper = new RequestSigner(DeviceKey.FromPem(pem), id, "helper", () => ts).Sign("GET", "/api/v1/device/lock", []);
        Check.Eq(Header(helper, "x-ns-signer"), "helper", "x-ns-signer: helper qo'shiladi");
        Check.Eq(Header(helper, "x-ns-signature"), Header(plain, "x-ns-signature"), "signer imzo baytlarini o'zgartirmaydi");
    }

    private static void Claim()
    {
        var (key, publicKey) = DeviceKey.Generate();
        Check.Eq(publicKey.Length, 59, "Ed25519 SPKI base64url uzunligi");
        Check.True(publicKey.StartsWith("MCowBQYDK2VwAyEA", StringComparison.Ordinal), "Ed25519 SPKI sarlavhasi");
        var again = DeviceKey.FromPem(key.ToPem());
        Check.Eq(again.PublicKey, publicKey, "PKCS#8 PEM aylanishi kalitni saqlaydi");
        var proof = key.ClaimProof("nse_token", publicKey);
        var verifier = new Ed25519Signer();
        verifier.Init(false, new Ed25519PublicKeyParameters(Base64Url.DecodeFromChars(publicKey)[^32..], 0));
        var message = System.Text.Encoding.UTF8.GetBytes($"NSCLAIM1\nnse_token\n{publicKey}");
        verifier.BlockUpdate(message, 0, message.Length);
        Check.True(verifier.VerifySignature(Base64Url.DecodeFromChars(proof)), "ClaimProof NSCLAIM1 matnini imzolaydi");
        Check.Throws<FormatException>(() => DeviceKey.FromPem("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"), "PKCS#8 bo'lmagan PEM rad etiladi");
    }
}
