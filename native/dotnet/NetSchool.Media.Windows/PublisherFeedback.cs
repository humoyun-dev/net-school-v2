using System.Buffers.Binary;
using System.IO;

namespace NetSchool.Media.Windows;

// Media.exe `publish` rolining stdout bloklari: `published` (trek ro'yxatga olindi) va `keyframe` (PLI/FIR so'rovi). Teacher va talaba taqdimoti umumiy.

public sealed class PublisherFeedback
{
    private static readonly byte[] Published = "published"u8.ToArray();
    private static readonly byte[] Keyframe = "keyframe"u8.ToArray();
    // 0 — so‘rov yo‘q, 1 — keyingi ruxsatli kadr uchun so‘rov bor, -1 — kanal yopilgan.
    private int pending;

    public static Task ReadPublishedAsync(Stream output, CancellationToken token) =>
        MatchBlockAsync(output, new byte[Published.Length], 0, Published, token);

    public async Task ReadRequestsAsync(Stream output, Action abortChild, CancellationToken token)
    {
        var buffer = new byte[Keyframe.Length];
        using var stalled = new CancellationTokenSource();
        using var read = CancellationTokenSource.CreateLinkedTokenSource(token, stalled.Token);
        // Windows sinxron stdout pipe o‘qishi token bilan uzilmasa, yozuvchi jarayonni yopamiz.
        using var abort = read.Token.Register(abortChild);
        try
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                // Hech kim tayanch kadr so‘ramasa kutish davom etadi. Faqat boshlangan blok vaqt bilan cheklangan.
                int count = await output.ReadAsync(buffer.AsMemory(0, 4), read.Token).ConfigureAwait(false);
                if (count == 0) throw new EndOfStreamException("Media aloqa kanali yopildi.");
                stalled.CancelAfter(TimeSpan.FromSeconds(5));
                await MatchBlockAsync(output, buffer, count, Keyframe, read.Token).ConfigureAwait(false);
                stalled.CancelAfter(Timeout.InfiniteTimeSpan);
                read.Token.ThrowIfCancellationRequested();
                Interlocked.Exchange(ref pending, 1);
            }
        }
        finally { Interlocked.Exchange(ref pending, -1); }
    }

    private static async Task MatchBlockAsync(Stream output, byte[] buffer, int count, byte[] expected, CancellationToken token)
    {
        await output.ReadExactlyAsync(buffer.AsMemory(count, 4 - count), token).ConfigureAwait(false);
        if (BinaryPrimitives.ReadUInt32BigEndian(buffer) != expected.Length)
            throw new InvalidDataException("Media javobi uzunligi yaroqsiz.");
        await output.ReadExactlyAsync(buffer.AsMemory(0, expected.Length), token).ConfigureAwait(false);
        if (!buffer.AsSpan(0, expected.Length).SequenceEqual(expected))
            throw new InvalidDataException("Media jarayonidan kutilmagan javob keldi.");
    }

    public void CheckActive(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (Volatile.Read(ref pending) < 0) throw new IOException("Media aloqa kanali yopildi.");
    }

    public bool TakeRequest(CancellationToken token)
    {
        CheckActive(token);
        return Interlocked.CompareExchange(ref pending, 0, 1) == 1;
    }
}
