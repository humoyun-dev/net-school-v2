using System.IO.Compression;
using NetSchool.Media.Windows;

// Soxta backend COM chaqirmaydi; faqat shu tekshiruvlar Linux’da ham bajariladi.
#pragma warning disable CA1416
internal static partial class Program
{
    // libx264, 720p Baseline, bitta mustaqil SPS/PPS/IDR. FFmpeg bilan alohida
    // dekodlanganda barcha 921600 piksel mos ravishda qora (0) yoki oq (253).
    private static readonly byte[] BlackIdr = InflatePicture("H4sIAAAAAAAA/2NgYGBMdzogf5MhgHU3YxYLC1MDAwMzA5Dgd++RVGEASmecbj6tAGKkdrSw7JmxgMFisTp1QWzp9VE0ikbRKBpFo2gUjaJRNIrIRg0A7hVJ69YKAAA=");
    private static readonly byte[] WhiteIdr = InflatePicture("H4sIAAAAAAAA/2NgYGBMdzogf5MhgHU3YxYLC1MDAwMzA5Dgd++RVGEASmecbj6tAGKkdrSw7HHTYOA9Engg5QlVwet1u0bRKBpFo2gUjaJRNIpG0SgiG30AAKyrwErYCgAA");

    private static byte[] InflatePicture(string data)
    {
        using var compressed = new MemoryStream(Convert.FromBase64String(data));
        using var gzip = new GZipStream(compressed, CompressionMode.Decompress);
        using var result = new MemoryStream();
        gzip.CopyTo(result);
        return result.ToArray();
    }

    private sealed class TestEncoder(int? next) : IEncoderBackend
    {
        public int? NextIndex => next;
        public List<(byte Tag, EncoderFrame Frame)> Inputs { get; } = [];
        public List<int> Requests { get; } = [];
        public int Disposals;
        public Action<List<EncodedFrame>>? OnDrain;
        public Action<byte, EncoderFrame, List<EncodedFrame>> OnInput = (tag, frame, list) =>
            list.Add(new EncodedFrame(frame.Time, tag % 2 == 0 ? BlackIdr : WhiteIdr));

        public void Encode(ReadOnlySpan<byte> bgra, int stride, EncoderFrame frame, List<EncodedFrame> output)
        {
            Check(Disposals == 0 && bgra[0] == bgra[stride]);
            Inputs.Add((bgra[0], frame));
            OnInput(bgra[0], frame, output);
        }

        public bool TryRequestKeyFrame() { Requests.Add(Inputs.Count); return true; }
        public void Drain(List<EncodedFrame> output) => OnDrain?.Invoke(output);
        public void Dispose() => Disposals++;
    }

    private static void EncoderSelectionPortable()
    {
        const int stride = 1280 * 4 + 32;
        byte[] frame = new byte[stride * 720];
        void Push(H264Encoder e, byte tag, Action<byte[]> emit)
        {
            frame[0] = frame[stride] = tag;
            e.Encode(frame, stride, emit);
        }
        static H264Encoder Open(Func<int, IEncoderBackend?> hw, Func<IEncoderBackend> sw,
            CancellationToken token = default, EncoderPreference preference = EncoderPreference.PreferHardware)
            => new(1280, 720, 15, token, preference, hw, sw);
        static IEncoderBackend UnexpectedSoftware() => throw new Exception("Dasturiy fallback kutilmagan.");
        static void UnexpectedOutput(byte[] _) => throw new Exception("Chiqish kutilmagan.");

        // Aktivatsiya muvaffaqiyatsiz. Birinchi kadr oddiy dasturiy yo‘lga bir marta beriladi.
        var software = new TestEncoder(null);
        using (var e = Open(_ => throw new NotSupportedException(), () => software))
        {
            Check(!e.IsHardwareAccelerated);
            Push(e, 1, au => Check(au.AsSpan().SequenceEqual(WhiteIdr)));
            e.Drain(UnexpectedOutput);
        }
        Check(software.Inputs.Count == 1 && software.Disposals == 1);
        Reject<NotSupportedException>(() => Open(_ => null, UnexpectedSoftware, preference: EncoderPreference.HardwareOnly));

        // Birinchi drayver P kadr berdi; ikkinchisida vaqt noto‘g‘ri. Iste’molchi faqat mustaqil yangi IDR oladi.
        var badStart = new TestEncoder(1) { OnInput = (_, f, o) => o.Add(new(f.Time, Delta)) };
        var badTime = new TestEncoder(2) { OnInput = (_, f, o) => o.Add(new(f.Time + 1, WhiteIdr)) };
        software = new TestEncoder(null);
        var attempts = new List<int>();
        using (var e = Open(i => { attempts.Add(i); return i switch { 0 => badStart, 1 => badTime, _ => null }; }, () => software))
        {
            int calls = 0;
            Check(e.IsHardwareAccelerated);
            Push(e, 1, au => { calls++; Check(!e.IsHardwareAccelerated && au.AsSpan().SequenceEqual(WhiteIdr)); });
            Check(calls == 1 && attempts.SequenceEqual([0, 1, 2]));
        }
        Check(badStart.Disposals == 1 && badTime.Disposals == 1 && software.Disposals == 1);

        // Birinchi AU yuborilgan. Drayver ikkinchisini kechiktirib, uchinchi chaqiruvda xato beradi.
        // O‘zgargan BGRA massividan foydalanilganida qayta ishlangan ikkinchi rasm oq bo‘lib qolardi.
        var hardware = new TestEncoder(1);
        hardware.OnInput = (tag, f, o) =>
        {
            if (tag == 1) o.Add(new(f.Time, WhiteIdr));
            if (tag == 3)
            {
                o.Add(new(hardware.Inputs[1].Frame.Time, BlackIdr));
                throw new TimeoutException();
            }
        };
        software = new TestEncoder(null);
        var seen = new List<byte[]>();
        using (var e = Open(i => i == 0 ? hardware : throw new Exception(), () => software))
        {
            Push(e, 1, seen.Add);
            Check(e.TryRequestKeyFrame());
            Push(e, 2, UnexpectedOutput);
            Push(e, 3, au => { Check(!e.IsHardwareAccelerated); seen.Add(au); });
            Push(e, 4, seen.Add);
            e.Drain(UnexpectedOutput);
            Check(seen.SequenceEqual([WhiteIdr, BlackIdr, WhiteIdr, BlackIdr]));
            Check(DecoderHeaders.Validate(seen[1], null).Height == 720);
        }
        Check(software.Inputs.Select(x => x.Tag).SequenceEqual((byte[])[2, 3, 4]));
        Check(software.Requests.SequenceEqual([0]) && hardware.Requests.SequenceEqual([1]));
        Check(software.Inputs.Select(x => x.Frame).SequenceEqual([
            new EncoderFrame(666666, 666667), new EncoderFrame(1333333, 666667), new EncoderFrame(2000000, 666666)]));

        // Drain paytida navbatda qolgan rasmni ham tiklaymiz.
        hardware = new TestEncoder(1) { OnInput = (_, _, _) => { }, OnDrain = _ => throw new InvalidDataException() };
        software = new TestEncoder(null);
        using (var e = Open(i => i == 0 ? hardware : null, () => software))
        {
            Push(e, 2, UnexpectedOutput);
            e.Drain(au => Check(!e.IsHardwareAccelerated && au.AsSpan().SequenceEqual(BlackIdr)));
        }
        Check(software.Inputs.Count == 1);

        // Uzoq jim turgan apparat cheksiz BGRA navbatini yig‘maydi.
        hardware = new TestEncoder(1) { OnInput = (_, _, _) => { } };
        software = new TestEncoder(null);
        using (var e = Open(i => i == 0 ? hardware : throw new Exception(), () => software))
        {
            var tags = new List<byte>();
            for (byte i = 0; i < 9; i++)
                Push(e, i, au => tags.Add(au.AsSpan().SequenceEqual(BlackIdr) ? (byte)0 : (byte)1));
            Check(hardware.Inputs.Count == 8 && software.Inputs.Count == 9 &&
                tags.SequenceEqual((byte[])[0, 1, 0, 1, 0, 1, 0, 1, 0]));
        }

        // Boshqa oqim kodekni ishlatmaydi yoki COM egasining obyektini yopmaydi.
        hardware = new TestEncoder(1);
        using (var e = Open(_ => hardware, UnexpectedSoftware))
        {
            Exception? wrongThread = null;
            var thread = new Thread(() =>
            {
                try { e.Dispose(); }
                catch (Exception ex) { wrongThread = ex; }
            });
            thread.Start();
            thread.Join();
            Check(wrongThread is InvalidOperationException && hardware.Disposals == 0);
            Push(e, 1, _ => Reject<InvalidOperationException>(() => e.TryRequestKeyFrame()));
        }

        // Callback ham kodek xatosi bilan bir xil turdagi exception bera oladi.
        hardware = new TestEncoder(1);
        using (var e = Open(_ => hardware, UnexpectedSoftware))
        {
            int calls = 0;
            Reject<InvalidDataException>(() => Push(e, 1, _ => { calls++; throw new InvalidDataException(); }));
            Reject<InvalidOperationException>(() => Push(e, 2, UnexpectedOutput));
            Check(calls == 1 && hardware.Inputs.Count == 1);
        }
        using var cancel = new CancellationTokenSource();
        hardware = new TestEncoder(1) { OnInput = (_, _, _) => cancel.Cancel() };
        using (var e = Open(_ => hardware, UnexpectedSoftware, cancel.Token))
            Reject<OperationCanceledException>(() => Push(e, 1, UnexpectedOutput));

        TestEncoderPump();
    }

    private static void TestEncoderPump()
    {
        Queue<EncoderEvent> events = new([EncoderEvent.NeedInput, EncoderEvent.NeedInput]);
        var pump = new EncoderEventPump(() => events.TryDequeue(out var e) ? e : EncoderEvent.None, default);
        int outputs = 0;
        void Pull() => outputs++;
        pump.WaitForInput(Pull);
        pump.BeforeInput(Pull);
        pump.AfterInput(Pull);
        pump.BeforeInput(Pull);
        events.Enqueue(EncoderEvent.HaveOutput);
        pump.AfterInput(Pull);
        Check(outputs == 1);
        events.Enqueue(EncoderEvent.NeedInput);
        events.Enqueue(EncoderEvent.HaveOutput);
        events.Enqueue(EncoderEvent.DrainComplete);
        pump.Drain(Pull);
        Check(outputs == 2 && events.Count == 0);

        using var cancel = new CancellationTokenSource();
        var stopping = new EncoderEventPump(() => { cancel.Cancel(); return EncoderEvent.None; }, cancel.Token);
        Reject<OperationCanceledException>(() => stopping.BeforeInput(Pull));
        var flood = new EncoderEventPump(() => EncoderEvent.Other, default);
        Reject<TimeoutException>(() => flood.Drain(Pull));
        var extra = new EncoderEventPump(() => EncoderEvent.NeedInput, default);
        Reject<InvalidDataException>(() => extra.BeforeInput(Pull));
    }
}
