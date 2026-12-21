using System.Buffers.Binary;
using System.Text.Json;

namespace NetSchool.Device.Ipc;

// Quvur kadri: 4 baytli LE sarlavha uzunligi, UTF-8 JSON sarlavha (`PipeMessage`), so'ng `header.bytes` ta xom bayt.
// Chegaradan oshgan, buzilgan yoki noma'lum sarlavha InvalidDataException beradi, oqim e'lon qilinganidan oldin tugasa
// EndOfStreamException. Ikkalasida ham chaqiruvchi ulanishni uzadi. Bir oqimga bir vaqtda faqat bitta yozuvchi.
public static class PipeFrame
{
    public const int MaxHeaderBytes = 64 * 1024;
    public const int MaxPayloadBytes = 32 * 1024 * 1024;

    public static async Task WriteAsync(Stream s, PipeMessage header, ReadOnlyMemory<byte> bytes, CancellationToken ct = default)
    {
        if (bytes.Length > MaxPayloadBytes) throw new InvalidDataException($"quvur baytlari {bytes.Length} > {MaxPayloadBytes}");
        var json = JsonSerializer.SerializeToUtf8Bytes(header with { Bytes = bytes.Length }, PipeJson.Default.PipeMessage);
        if (json.Length > MaxHeaderBytes) throw new InvalidDataException($"quvur sarlavhasi {json.Length} > {MaxHeaderBytes}");
        // Uzunlik va sarlavha bitta yozuvda: yarim kadr kamroq.
        var frame = new byte[4 + json.Length];
        BinaryPrimitives.WriteInt32LittleEndian(frame, json.Length);
        json.CopyTo(frame, 4);
        await s.WriteAsync(frame, ct);
        if (!bytes.IsEmpty) await s.WriteAsync(bytes, ct);
        await s.FlushAsync(ct);
    }

    public static async Task<(PipeMessage Header, byte[] Bytes)> ReadAsync(Stream s, CancellationToken ct = default)
    {
        var prefix = new byte[4];
        await s.ReadExactlyAsync(prefix, ct);
        var length = BinaryPrimitives.ReadInt32LittleEndian(prefix);
        if (length is <= 0 or > MaxHeaderBytes) throw new InvalidDataException($"quvur sarlavhasi uzunligi {length} yaroqsiz");
        var json = new byte[length];
        await s.ReadExactlyAsync(json, ct);
        PipeMessage header;
        try
        {
            header = JsonSerializer.Deserialize(json, PipeJson.Default.PipeMessage) ?? throw new InvalidDataException("quvur sarlavhasi null");
        }
        catch (Exception e) when (e is JsonException or NotSupportedException or ArgumentException)
        {
            throw new InvalidDataException($"quvur sarlavhasi rad etildi: {e.Message}", e);
        }
        if (header.Bytes is < 0 or > MaxPayloadBytes) throw new InvalidDataException($"quvur baytlari {header.Bytes} yaroqsiz");
        var bytes = header.Bytes == 0 ? [] : new byte[header.Bytes];
        await s.ReadExactlyAsync(bytes, ct);
        return (header, bytes);
    }
}
