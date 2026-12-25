using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;

namespace NetSchool.Device;

// Har so'rov imzosi: `NSDEV1\n{method}\n{pathWithQuery}\n{timestamp}\n{sha256hex(body)}`, Ed25519, base64url.
// Hub `ts > last_signed_ts` talab qiladi: timestamp qat'iy o'sadi, soat noto'g'ri bo'lsa hub `Date` offseti qo'shiladi.
// Companion `identity.ts` va helper `hub/signer.go` bilan bir xil. Ko'p oqimdan xavfsiz.
public sealed class RequestSigner(DeviceKey key, Guid deviceId, string? signer, Func<long> wallMs, Func<long>? monotonicMs = null)
{
    // Hub `Date` (soniya aniqligida) bilan qurilma soati shundan ko'p farq qilsa, imzo soati tuzatiladi.
    public const long ClockSkewToleranceMs = 5_000;
    // Hub imzo oynasi (device-verifier.ts SIGNATURE_WINDOW_MS): undan uzoqdagi timestamp hech qachon qabul qilinmagan.
    public const long HubWindowMs = 30_000;

    private readonly Lock _gate = new();
    private long _offsetMs;
    private long _last;
    // Oxirgi `Date` dagi hub minus mahalliy (o'lik zonasiz).
    private long? _skewMs;
    private readonly Func<long> _monotonicMs = monotonicMs ?? (() => Environment.TickCount64);
    // Monotonik soat noli paytidagi hub vaqti: kompyuter sanasi keyin sursa ham hub vaqti siljimaydi.
    private long _hubAtZeroMs;

    public long HubTimeMs()
    {
        lock (_gate) return wallMs() + _offsetMs;
    }

    // null: hub `Date` hali ko'rilmagan, ya'ni faqat kompyuter soati bor.
    public long? KnownHubTimeMs()
    {
        lock (_gate) return _skewMs == null ? null : _monotonicMs() + _hubAtZeroMs;
    }

    // Media token muddatini tekshirish uchun hub farqi: imzodagi 5 s o'lik zona bu yerga yaramaydi (hub 600 s token beradi,
    // Media.exe 600 s dan uzunini rad etadi), `Date` esa soniyaga kesiladi, shuning uchun ustiga 1 s. `Date` hali yo'q: 0.
    public long HubOffsetCeilingMs()
    {
        lock (_gate) return _skewMs is { } skew ? skew + 1_000 : 0;
    }

    // `retry`: hub 401 berdi. Shu kalit bilan boshqa jarayon ham imzolagan bo'lishi mumkin (Setup va xizmat), `Date` esa soniyaga
    // kesilgani uchun bizning hub vaqtimiz unikidan 1 s gacha orqada: hub vaqtining yuqori chegarasi olinadi. Soat oldinda bo'lsa u
    // jarayon hali moslanmagan xom soat bilan imzolagan bo'lishi mumkin (hub 30 s gacha qabul qiladi): bunda xom soat olinadi.
    // 1 s zaxira: `Date` kesilishi farqni 1 s ga tebratadi, chegarada esa SyncClock `_last` ni orqaga tortib yuborardi.
    public IReadOnlyList<KeyValuePair<string, string>> Sign(string method, string pathWithQuery, ReadOnlySpan<byte> body, bool retry = false)
    {
        long ts;
        lock (_gate)
        {
            var offset = !retry || _skewMs is not { } skew ? _offsetMs : Math.Max(skew > 1_000 - HubWindowMs ? 0 : _offsetMs, skew + 1_000);
            ts = Math.Max(wallMs() + offset, _last + 1);
            _last = ts;
        }
        var timestamp = ts.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var input = $"NSDEV1\n{method}\n{pathWithQuery}\n{timestamp}\n{Convert.ToHexStringLower(SHA256.HashData(body))}";
        var headers = new List<KeyValuePair<string, string>>
        {
            new("x-ns-device-id", deviceId.ToString()),
            new("x-ns-timestamp", timestamp),
            new("x-ns-signature", Base64Url.EncodeToString(key.Sign(Encoding.UTF8.GetBytes(input)))),
        };
        if (signer != null) headers.Add(new("x-ns-signer", signer));
        return headers;
    }

    // Hub vaqtiga moslash: farq 5 s dan oshsa offset shunga o'rnatiladi, aks holda nolga qaytadi.
    // Oxirgi timestamp tuzatilgan soatga faqat hub oynasidan tashqarida qolsa tortiladi: bunday timestamp'lar rad etilgan
    // va yozilmagan. Oyna ichidagisi hub'da last_signed_ts bo'lib qolgan, uni kamaytirish keyingi imzoni rad ettirardi
    // (Date soniyaga kesiladi, shuning uchun 5 s chegarasida offset 0 va ~5 s orasida almashib turishi mumkin).
    public void SyncClock(long hubMs)
    {
        lock (_gate)
        {
            var now = wallMs();
            var skew = hubMs - now;
            _skewMs = skew;
            _hubAtZeroMs = hubMs - _monotonicMs();
            var offset = Math.Abs(skew) > ClockSkewToleranceMs ? skew : 0;
            if (offset == _offsetMs) return;
            _offsetMs = offset;
            if (_last > now + offset + HubWindowMs) _last = now + offset - 1;
        }
    }
}
