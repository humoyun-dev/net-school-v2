using System.Buffers.Binary;
using System.ComponentModel;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text;
using System.Text.Json.Serialization;
using NetSchool.Device;
using NetSchool.Device.Helper;
using NetSchool.Device.Ipc;
using NetSchool.Service;

internal static class PipeChecks
{
    private static readonly Guid Lesson = Guid.Parse("1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5");
    private static readonly Guid Command = Guid.Parse("00000000-0000-4000-8000-0000000000c1");

    public static readonly AgentStatus Status = new(HubState.TlsError, 1_800_000_000_000, Lesson,
        new OverlayView(true, "Diqqat", Lesson), 5_000, Enforcement.Hard, new HelpState(Command, "2026-12-21T08:00:00.000Z"), "off", "off");

    public static async Task RunPortableAsync()
    {
        await RoundTrip();
        await Limits();
        await Strict();
        Schema();
        await WallpaperRoundTrip();
        Security();
        await Session();
        await EnrollmentSession();
        await WallpaperSession();
        await LeaseAging();
        await ThumbnailSession();
        await FileSession();
        await StudentFileSession();
        await OutcomeRouting();
        await RecordingPipeChecks.RunAsync();
        await ShowPipeChecks.RunAsync();
    }

    // 4 baytli LE uzunlik + sarlavha + ixtiyoriy baytlar (sinov uchun uzunlik ataylab buzilishi mumkin).
    private static byte[] Raw(string json, byte[]? payload = null, int? declared = null)
    {
        var header = Encoding.UTF8.GetBytes(json);
        var frame = new byte[4 + header.Length + (payload?.Length ?? 0)];
        BinaryPrimitives.WriteInt32LittleEndian(frame, declared ?? header.Length);
        header.CopyTo(frame, 4);
        payload?.CopyTo(frame, 4 + header.Length);
        return frame;
    }

    private static Task<(PipeMessage Header, byte[] Bytes)> Read(byte[] raw) => PipeFrame.ReadAsync(new MemoryStream(raw));

    private static async Task<T> Echo<T>(T message) where T : PipeMessage
    {
        var stream = new MemoryStream();
        await PipeFrame.WriteAsync(stream, message, ReadOnlyMemory<byte>.Empty);
        stream.Position = 0;
        var (header, bytes) = await PipeFrame.ReadAsync(stream);
        Check.True(bytes.Length == 0 && stream.Position == stream.Length, $"{typeof(T).Name}: kadr to'liq o'qildi");
        return (T)header;
    }

    private static async Task RoundTrip()
    {
        Check.Eq(await Echo(new StatusMessage { Status = Status }), new StatusMessage { Status = Status }, "status round trip (AgentStatus to'liq)");
        var show = new ShowMessage { CommandId = Command, Text = "Salom, o'quvchi", TtlMs = 60_000 };
        Check.Eq(await Echo(show), show, "message round trip");
        Check.Eq(await Echo(new NoticeMessage { Kind = NoticeKind.FileReceived, Name = "dars.pdf" }),
            new NoticeMessage { Kind = NoticeKind.FileReceived, Name = "dars.pdf" }, "notice round trip (nom bilan)");
        Check.Eq(await Echo(new NoticeMessage { Kind = NoticeKind.DiskFull }), new NoticeMessage { Kind = NoticeKind.DiskFull }, "notice round trip (nomsiz)");
        Check.Eq(await Echo(new EnrollmentMessage { Issue = EnrollmentIssue.Broken }), new EnrollmentMessage { Issue = EnrollmentIssue.Broken }, "enrollment round trip");
        Check.Eq(await Echo(new HelloMessage { Version = "0.2.0" }), new HelloMessage { Version = "0.2.0" }, "hello round trip");
        Check.Eq(await Echo(new RenderedMessage { CommandId = Command, Ok = true }), new RenderedMessage { CommandId = Command, Ok = true }, "rendered round trip");
        Check.Eq(await Echo(new HelpMessage { Action = HelpAction.Withdraw }), new HelpMessage { Action = HelpAction.Withdraw }, "help round trip");
        Check.Eq(await Echo(new CaptureThumbnailMessage { Id = 7, MaxWidth = 480 }), new CaptureThumbnailMessage { Id = 7, MaxWidth = 480 }, "captureThumbnail round trip");
        Check.Eq(await Echo(new ThumbnailNoneMessage { Id = 7 }), new ThumbnailNoneMessage { Id = 7 }, "thumbnailNone round trip");
        var start = new RecordingStartMessage { Gen = 3, SegmentSeconds = 60, Fps = 2, MaxWidth = 1920, BitrateKbps = 600, LeaseMs = 19_000 };
        Check.Eq(await Echo(start), start, "recording round trip");
        Check.Eq(await Echo(new RecordingStopMessage { Gen = 3 }), new RecordingStopMessage { Gen = 3 }, "recordingStop round trip");
        Check.Eq(await Echo(new RecordingLeaseMessage { Gen = 3, LeaseMs = 19_000 }), new RecordingLeaseMessage { Gen = 3, LeaseMs = 19_000 }, "recordingLease round trip");
        Check.Eq(await Echo(new RecordingStartedMessage { Gen = 3 }), new RecordingStartedMessage { Gen = 3 }, "recordingStarted round trip");
        Check.Eq(await Echo(new RecordingFailedMessage { Gen = 3, Reason = "indicator_hidden" }), new RecordingFailedMessage { Gen = 3, Reason = "indicator_hidden" }, "recordingFailed round trip");
        Check.Eq(await Echo(new RecordingStoppedMessage { Gen = 3 }), new RecordingStoppedMessage { Gen = 3 }, "recordingStopped round trip");
        var save = new SaveMessage { Id = 4, Name = "dars.pdf", Size = 10, Sha256 = new string('a', 64) };
        Check.Eq(await Echo(save), save, "saveFile round trip");
        var reply = new SaveReplyMessage { Id = 4, State = SaveState.DiskFull };
        Check.Eq(await Echo(reply), reply, "saveReply round trip (nomsiz)");
        Check.Eq(await Echo(new SubmitReplyMessage { Id = 2, Ok = true }), new SubmitReplyMessage { Id = 2, Ok = true }, "submitReply round trip");
        var chunkFrame = new MemoryStream();
        await PipeFrame.WriteAsync(chunkFrame, new SaveDataMessage { Id = 4, Chunk = new byte[] { 9, 9 } }, new byte[] { 1, 2, 3 });
        Check.Eq(Encoding.UTF8.GetString(chunkFrame.ToArray(), 4, (int)chunkFrame.Length - 4 - 3), """{"type":"saveData","id":4,"bytes":3}""", "saveData sarlavhasida baytlar maydoni yo'q (faqat `bytes` soni)");
        var submit = new MemoryStream();
        await PipeFrame.WriteAsync(submit, new SubmitMessage { Id = 2, LessonId = Lesson, Name = "ish.txt", Size = 3, Offset = 0 }, new byte[] { 1, 2, 3 });
        submit.Position = 0;
        var (submitted, submitBytes) = await PipeFrame.ReadAsync(submit);
        Check.True(submitted is SubmitMessage { Id: 2, Name: "ish.txt", Size: 3, Offset: 0, Bytes: 3 } s && s.LessonId == Lesson && submitBytes is [1, 2, 3], "submit round trip: baytlar sarlavhadan keyin");
        byte[] mp4 = [0, 0, 0, 24, .. "ftypisom"u8, 1, 2, 3];
        var segmentFrame = new MemoryStream();
        await PipeFrame.WriteAsync(segmentFrame, new RecordingSegmentMessage { Gen = 3, StartedAt = 1_800_000_000_000, DurationMs = 59_000 }, mp4);
        segmentFrame.Position = 0;
        var (segment, segmentBytes) = await PipeFrame.ReadAsync(segmentFrame);
        Check.True(segment is RecordingSegmentMessage { Gen: 3, StartedAt: 1_800_000_000_000, DurationMs: 59_000, Bytes: 15 } && segmentBytes.SequenceEqual(mp4) && segmentFrame.Position == segmentFrame.Length, "recordingSegment round trip: MP4 baytlari sarlavhadan keyin");
        var jpeg = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3 };
        var framed = new MemoryStream();
        await PipeFrame.WriteAsync(framed, new ThumbnailMessage { Id = 9 }, jpeg);
        framed.Position = 0;
        var (thumb, thumbBytes) = await PipeFrame.ReadAsync(framed);
        Check.True(thumb is ThumbnailMessage { Id: 9, Bytes: 7 } && thumbBytes.SequenceEqual(jpeg) && framed.Position == framed.Length, "thumbnail round trip: JPEG baytlari sarlavhadan keyin, kadr to'liq o'qildi");

        var stream = new MemoryStream();
        await PipeFrame.WriteAsync(stream, new HelpMessage { Action = HelpAction.Raise }, ReadOnlyMemory<byte>.Empty);
        var raw = stream.ToArray();
        Check.Eq(BinaryPrimitives.ReadInt32LittleEndian(raw), raw.Length - 4, "uzunlik 4 baytli LE");
        Check.Eq(Encoding.UTF8.GetString(raw, 4, raw.Length - 4), """{"type":"help","action":"raise","bytes":0}""", "sarlavha matni: tur birinchi, camelCase, enum nomi");
        var capture = new MemoryStream();
        await PipeFrame.WriteAsync(capture, new CaptureThumbnailMessage { Id = 3, MaxWidth = 320 }, ReadOnlyMemory<byte>.Empty);
        Check.Eq(Encoding.UTF8.GetString(capture.ToArray(), 4, (int)capture.Length - 4), """{"type":"captureThumbnail","id":3,"maxWidth":320,"bytes":0}""", "captureThumbnail sarlavhasi (maxWidth)");
    }

    private static async Task Limits()
    {
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("{}", declared: PipeFrame.MaxHeaderBytes + 1)),
            "64 KiB+1 baytli sarlavha o'qilmasdan rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("", declared: 0)), "bo'sh sarlavha rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("{}", declared: -1)), "manfiy uzunlik rad etiladi");

        const string prefix = "{\"type\":\"hello\",\"bytes\":0,\"version\":\"";
        var exact = prefix + new string('v', PipeFrame.MaxHeaderBytes - prefix.Length - 2) + "\"}";
        var (hello, _) = await Read(Raw(exact));
        Check.True(Encoding.UTF8.GetByteCount(exact) == PipeFrame.MaxHeaderBytes && hello is HelloMessage, "aynan 64 KiB sarlavha qabul qilinadi");

        var big = new MemoryStream();
        await Check.ThrowsAsync<InvalidDataException>(() => PipeFrame.WriteAsync(big,
            new ShowMessage { CommandId = Command, Text = new string('x', 70_000), TtlMs = 1 }, ReadOnlyMemory<byte>.Empty), "64 KiB dan katta sarlavha yozilmaydi");
        Check.Eq(big.Length, 0L, "rad etilgan kadrdan hech narsa yozilmaydi");

        await Check.ThrowsAsync<EndOfStreamException>(() => Read(Raw("""{"type":"hello","bytes":0,"version":"1"}""", declared: 80)),
            "e'lon qilinganidan qisqa sarlavha EndOfStreamException");
        // Miniatura kadridan boshqa hamma tur bayt tashimaydi: e'lon bufer ajratilishidan (va baytlar o'qilishidan) oldin rad etiladi.
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("""{"type":"hello","bytes":5,"version":"1"}""")),
            "bayt tashimaydigan turda bytes>0 bufer ajratilishidan oldin rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => PipeFrame.WriteAsync(new MemoryStream(), new HelloMessage { Version = "1" }, new byte[1]),
            "bayt tashimaydigan turga bayt yozilmaydi");
        // Miniatura: aynan 262144 bayt qabul qilinadi, +1 bufer ajratilishidan oldin rad etiladi; boshqa turlar bayt tashimaydi.
        var maxFrame = new byte[ThumbnailLimits.MaxBytes];
        var (_, atLimit) = await Read(Raw($$"""{"type":"thumbnail","id":1,"bytes":{{ThumbnailLimits.MaxBytes}}}""", maxFrame));
        Check.Eq(atLimit.Length, ThumbnailLimits.MaxBytes, "aynan 262144 baytli thumbnail qabul qilinadi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw($$"""{"type":"thumbnail","id":1,"bytes":{{ThumbnailLimits.MaxBytes + 1}}}""")),
            "262145 baytli thumbnail e'loni bufer ajratilishidan oldin rad etiladi (EOF emas, InvalidDataException)");
        await Check.ThrowsAsync<InvalidDataException>(() => PipeFrame.WriteAsync(new MemoryStream(), new ThumbnailMessage { Id = 1 }, new byte[ThumbnailLimits.MaxBytes + 1]),
            "262145 baytli thumbnail yozilmaydi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("""{"type":"thumbnailNone","id":1,"bytes":4}""", [1, 2, 3, 4])), "thumbnailNone bayt tashimaydi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("""{"type":"captureThumbnail","id":1,"maxWidth":320,"bytes":4}""", [1, 2, 3, 4])), "captureThumbnail bayt tashimaydi");
        // Fayl bo'laklari 1 MiB gacha; javob turlari bayt tashimaydi.
        var submitHeader = $$"""{"type":"submit","id":1,"lessonId":"{{Lesson}}","name":"a","size":9,"offset":0,"bytes":""";
        var (_, chunkAtLimit) = await Read(Raw(submitHeader + SubmissionQueue.ChunkBytes + "}", new byte[SubmissionQueue.ChunkBytes]));
        Check.Eq(chunkAtLimit.Length, SubmissionQueue.ChunkBytes, "aynan 1 MiB topshiriq bo'lagi qabul qilinadi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw(submitHeader + (SubmissionQueue.ChunkBytes + 1) + "}")), "1 MiB+1 topshiriq bo'lagi e'loni rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => PipeFrame.WriteAsync(new MemoryStream(), new SaveDataMessage { Id = 1 }, new byte[SubmissionQueue.ChunkBytes + 1]), "1 MiB+1 fayl bo'lagi yozilmaydi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw("""{"type":"saveReply","id":1,"state":"next","bytes":4}""", [1, 2, 3, 4])), "saveReply bayt tashimaydi");
        // Yozuv bo'lagi: aynan 32 MiB qabul qilinadi, +1 bufer ajratilishidan oldin rad etiladi; boshqa yozuv turlari bayt tashimaydi.
        var maxSegment = new byte[RecordingLimits.MaxSegmentBytes];
        var (_, segmentAtLimit) = await Read(Raw($$"""{"type":"recordingSegment","gen":1,"startedAt":1,"durationMs":1,"bytes":{{RecordingLimits.MaxSegmentBytes}}}""", maxSegment));
        Check.Eq(segmentAtLimit.Length, RecordingLimits.MaxSegmentBytes, "aynan 32 MiB yozuv bo'lagi qabul qilinadi");
        await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw($$"""{"type":"recordingSegment","gen":1,"startedAt":1,"durationMs":1,"bytes":{{RecordingLimits.MaxSegmentBytes + 1}}}""")),
            "32 MiB+1 yozuv bo'lagi e'loni bufer ajratilishidan oldin rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => PipeFrame.WriteAsync(new MemoryStream(), new RecordingSegmentMessage { Gen = 1, StartedAt = 1, DurationMs = 1 }, new byte[RecordingLimits.MaxSegmentBytes + 1]),
            "32 MiB+1 yozuv bo'lagi yozilmaydi");
        foreach (var json in new[] { """{"type":"recordingStarted","gen":1,"bytes":4}""", """{"type":"recordingStopped","gen":1,"bytes":4}""", """{"type":"recordingFailed","gen":1,"reason":"x","bytes":4}""", """{"type":"recording","gen":1,"segmentSeconds":60,"fps":2,"maxWidth":1920,"bitrateKbps":600,"leaseMs":1,"bytes":4}""" })
            await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw(json, [1, 2, 3, 4])), $"bayt tashimaydigan yozuv turi bayt bilan rad etiladi: {json[9..json.IndexOf('"', 9)]}");
        // Bayt tashiydigan tur (11-vazifa: fayl) qoidasi: sinov o'z chegarasini beradi.
        Task<(PipeMessage, byte[])> Carrying(byte[] raw) => PipeFrame.ReadAsync(new MemoryStream(raw), _ => PipeFrame.MaxPayloadBytes, CancellationToken.None);
        await Check.ThrowsAsync<EndOfStreamException>(() => Carrying(Raw("""{"type":"hello","bytes":5,"version":"1"}""", [1, 2])),
            "e'lon qilinganidan qisqa baytlar EndOfStreamException");
        await Check.ThrowsAsync<InvalidDataException>(() => Carrying(Raw($$"""{"type":"hello","bytes":{{PipeFrame.MaxPayloadBytes + 1}},"version":"1"}""")),
            "32 MiB dan katta bayt e'loni rad etiladi");
        await Check.ThrowsAsync<InvalidDataException>(() => Carrying(Raw("""{"type":"hello","bytes":-1,"version":"1"}""")), "manfiy bytes rad etiladi");
        var (_, payload) = await Carrying(Raw("""{"type":"hello","bytes":3,"version":"1"}""", [7, 8, 9]));
        Check.Eq(Convert.ToHexString(payload), "070809", "e'lon qilingan baytlar sarlavhadan keyin o'qiladi");
    }

    private static async Task Strict()
    {
        var id = Command.ToString();
        var bad = new (string Json, string Why)[]
        {
            ("""{"type":"submit","bytes":0,"lessonId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","path":"C:\\Users\\Public\\x.docx"}""", "`submit` sarlavhasidagi `path` maydoni rad etiladi"),
            ($$"""{"type":"rendered","bytes":0,"commandId":"{{id}}","ok":true,"path":"C:\\Windows\\win.ini"}""", "ma'lum turdagi ortiqcha `path` maydoni rad etiladi"),
            ("""{"type":"evil","bytes":0}""", "noma'lum tur rad etiladi"),
            ("""{"bytes":0,"version":"1"}""", "tursiz sarlavha rad etiladi"),
            ("""{"bytes":0,"type":"hello","version":"1"}""", "tur birinchi bo'lmasa rad etiladi"),
            ("""{"type":"hello","bytes":0,"version":"1","version":"2"}""", "takroriy maydon rad etiladi"),
            ("""{"type":"help","bytes":0,"action":0}""", "raqamli enum rad etiladi"),
            ("""{"type":"help","bytes":0,"action":"jump"}""", "noma'lum enum qiymati rad etiladi"),
            ($$"""{"type":"rendered","bytes":0,"commandId":"{{id}}","ok":"true"}""", "bool o'rnidagi matn rad etiladi"),
            ($$"""{"type":"message","bytes":0,"commandId":"{{id}}","text":"x","ttlMs":"5"}""", "raqam o'rnidagi matn rad etiladi"),
            ($$"""{"type":"message","bytes":0,"commandId":"{{id}}","text":null,"ttlMs":5}""", "majburiy matn null bo'lmaydi"),
            ("""{"type":"rendered","bytes":0,"ok":true}""", "majburiy maydon yetishmasa rad etiladi"),
            ("""{"type":"hello","bytes":0,"version":"1"} x""", "JSON dan keyingi ortiqcha matn rad etiladi"),
            ("""{"type":"status","bytes":0,"status":{"hub":"Online","lastSeenAt":null,"lessonId":null,"overlay":{"locked":false,"message":null,"lessonId":null},"overlayRemainingMs":0,"enforcement":"Soft","help":null,"thumbnails":"off"}}""", "AgentStatus maydoni yetishmasa rad etiladi"),
            ("""{"type":"thumbnail","bytes":0,"id":1,"path":"C:\\Windows\\win.ini"}""", "`thumbnail` sarlavhasidagi `path` maydoni rad etiladi"),
            ("""{"type":"thumbnail","bytes":0}""", "`thumbnail` id siz rad etiladi"),
            ("""{"type":"thumbnailNone","bytes":0,"id":"1"}""", "raqam o'rnidagi matn id rad etiladi"),
            ("""{"type":"captureThumbnail","bytes":0,"id":1}""", "`captureThumbnail` maxWidth siz rad etiladi"),
            ("""{"type":"captureThumbnail","bytes":0,"id":1,"maxWidth":"320"}""", "matnli maxWidth rad etiladi"),
            ("""{"type":"captureThumbnail","bytes":0,"id":1,"maxWidth":320.5}""", "kasr maxWidth rad etiladi"),
            ("""{"type":"recordingSegment","bytes":0,"gen":1,"startedAt":1,"durationMs":1,"path":"C:\\Windows\\win.ini"}""", "`recordingSegment` sarlavhasidagi `path` maydoni rad etiladi"),
            ("""{"type":"recordingSegment","bytes":0,"gen":1,"startedAt":1,"durationMs":1,"lessonId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5"}""", "UI dars identifikatorini bera olmaydi (ortiqcha maydon)"),
            ("""{"type":"recordingSegment","bytes":0,"gen":1,"startedAt":1}""", "`recordingSegment` durationMs siz rad etiladi"),
            ("""{"type":"recordingStarted","bytes":0,"gen":"1"}""", "raqam o'rnidagi matn gen rad etiladi"),
            ("""{"type":"recordingFailed","bytes":0,"gen":1}""", "`recordingFailed` reason siz rad etiladi"),
            ("""{"type":"recordingLease","bytes":0,"gen":1}""", "`recordingLease` leaseMs siz rad etiladi"),
            ("""{"type":"recordingFailed","bytes":0,"gen":1,"reason":null}""", "reason null bo'lmaydi"),
            ("""{"type":"recording","bytes":0,"gen":1,"segmentSeconds":60,"fps":2,"maxWidth":1920,"bitrateKbps":600}""", "`recording` leaseMs siz rad etiladi"),
            ($$"""{"type":"submit","bytes":0,"id":1,"lessonId":"{{Lesson}}","name":"a","size":1,"offset":0,"path":"C:\\x"}""", "to'liq `submit` + `path` rad etiladi"),
            ($$"""{"type":"submit","bytes":0,"id":1,"name":"a","size":1,"offset":0}""", "`submit` lessonId siz rad etiladi"),
            ("""{"type":"saveReply","bytes":0,"id":1,"state":0}""", "raqamli holat rad etiladi"),
            ("""{"type":"saveReply","bytes":0,"id":1,"state":"done"}""", "noma'lum holat rad etiladi"),
            ("""{"type":"saveFile","bytes":0,"id":1,"name":"a","size":1}""", "`saveFile` sha256 siz rad etiladi"),
            ("""{"type":"wallpaper","bytes":0}""", "`wallpaper` lock siz rad etiladi"),
            ("""{"type":"wallpaper","bytes":0,"lock":true,"image":{"sha256":"a","contentType":"image/png","size":1,"path":"C:\x.png"}}""", "`wallpaper` rasmida `path` maydoni rad etiladi"),
            ("[1]", "obyekt bo'lmagan sarlavha rad etiladi"),
        };
        foreach (var (json, why) in bad)
            await Check.ThrowsAsync<InvalidDataException>(() => Read(Raw(json)), why);
    }

    private static async Task WallpaperRoundTrip()
    {
        var sent = new WallpaperMessage { Lock = true, Image = new WallpaperImage(new string('a', 64), "image/jpeg", 5) };
        var stream = new MemoryStream();
        await PipeFrame.WriteAsync(stream, sent, ReadOnlyMemory<byte>.Empty);
        var text = Encoding.UTF8.GetString(stream.ToArray()[4..]);
        Check.True(text.Contains("\"type\":\"wallpaper\"") && !text.Contains("fileName", StringComparison.OrdinalIgnoreCase) && !text.Contains("valid"),
            "`wallpaper` sarlavhasida hisoblangan maydonlar yo'q");
        var (read, _) = await Read(stream.ToArray());
        Check.True(read.Equals(sent) && !PipeMessages.FromUi(read), "`wallpaper` qayta o'qiladi va uni faqat xizmat yuboradi");
    }

    private static void Schema()
    {
        var types = typeof(PipeMessage).GetCustomAttributes<JsonDerivedTypeAttribute>().Select(a => a.DerivedType).ToList();
        var pathy = types.SelectMany(t => t.GetProperties().Select(p => $"{t.Name}.{p.Name}"))
            .Where(n => n.Contains("path", StringComparison.OrdinalIgnoreCase) || n.Contains("file", StringComparison.OrdinalIgnoreCase) ||
                        n.Contains("dir", StringComparison.OrdinalIgnoreCase)).ToList();
        Check.True(types.Count == 27 && pathy.Count == 0, $"hech bir quvur turida fayl yo'li maydoni yo'q ({string.Join(',', pathy)})");
        var fromUi = types.Where(t => PipeMessages.FromUi((PipeMessage)System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(t)))
            .Select(t => t.Name).Order();
        Check.Eq(string.Join(',', fromUi), "HelloMessage,HelpMessage,RecordingFailedMessage,RecordingSegmentMessage,RecordingStartedMessage,RecordingStoppedMessage,RenderedMessage,SaveReplyMessage,ShowFailedMessage,SubmitMessage,ThumbnailMessage,ThumbnailNoneMessage",
            "UI faqat hello, rendered, help, thumbnail, thumbnailNone, yozuv javoblarini (started, segment, failed, stopped), saveReply, submit va showFailed yuboradi");
    }

    private static void Security()
    {
        const string sid = "S-1-5-21-1-2-3-1001";
        Check.Eq(ProcessSecurity.ProtectedSddl(sid), $"D:P(A;;0x1fffff;;;SY)(A;;0x1fffff;;;BA)(A;;0x121000;;;OW)(A;;0x121000;;;{sid})",
            "UI jarayoni SDDL (Go sddl.go bilan bir xil)");
        Check.Eq(ProcessSecurity.ThreadSddl(sid), $"D:P(A;;0x1fffff;;;SY)(A;;0x1fffff;;;BA)(A;;0x120800;;;OW)(A;;0x120800;;;{sid})", "UI ipi SDDL");
        Check.Eq(ProcessSecurity.ProtectedSddl(""), "D:P(A;;0x1fffff;;;SY)(A;;0x1fffff;;;BA)(A;;0x121000;;;OW)", "foydalanuvchisiz SDDL (SYSTEM jarayoni)");
        // Foydalanuvchida to'xtatish, xotira, ip, dastak, DACL/egasi huquqlari yo'q.
        const int processForbidden = 0x0001 | 0x0002 | 0x0008 | 0x0010 | 0x0020 | 0x0040 | 0x0080 | 0x0200 | 0x0800 | 0x40000 | 0x80000;
        const int threadForbidden = 0x0001 | 0x0002 | 0x0008 | 0x0010 | 0x0020 | 0x0100 | 0x0200 | 0x40000 | 0x80000;
        Check.True((ProcessSecurity.UserProcessAccess & processForbidden) == 0 && (ProcessSecurity.UserThreadAccess & threadForbidden) == 0,
            "o'quvchi huquqlarida taqiqlangan bitlar yo'q");
        foreach (var bad in new[] { "S-1-5-21-1)(A;;GA;;;WD", "WD", "S-1-5-21-1;x", "s-1-5-21-1", "S-1-5-21-1\n" })
        {
            Check.Throws<ArgumentException>(() => ProcessSecurity.ProtectedSddl(bad), $"jarayon SDDL'iga {bad.Trim()} kiritilmaydi");
            Check.Throws<ArgumentException>(() => StudentPipeServer.Sddl(bad), $"quvur SDDL'iga {bad.Trim()} kiritilmaydi");
        }
        Check.Throws<ArgumentException>(() => StudentPipeServer.Sddl(""), "quvur SDDL foydalanuvchisiz bo'lmaydi");
        Check.Eq(StudentPipeServer.Sddl(sid), $"D:P(A;;GA;;;SY)(A;;GRGW;;;{sid})", "quvur SDDL: faqat SYSTEM va sessiya foydalanuvchisi");
        var name = StudentPipeServer.NewName(3);
        Check.True(StudentPipeClient.IsValidName(name) && name.StartsWith("netschool-student-3-", StringComparison.Ordinal) && name.Length == 20 + 32,
            $"quvur nomi sessiya va 128 bit tasodifiy qismdan iborat ({name})");
        Check.True(StudentPipeServer.NewName(3) != name, "har quvur uchun yangi nom");
        foreach (var bad in new[] { "netschool-student-3", "netschool-student-3-" + new string('A', 32), "netschool-student-3-" + new string('a', 31),
                     "netschool-student-3-" + new string('a', 32) + "\n", @"..\netschool-student-3-" + new string('a', 32) })
            Check.True(!StudentPipeClient.IsValidName(bad), $"UI boshqa shakldagi quvur nomiga ulanmaydi: {bad.Trim()}");

        var adr = File.ReadAllText(Check.RepoFile("docs/adr/0014-windows-helper.md"));
        Check.True(adr.Contains($"`{ProcessSecurity.ServiceSddl}`", StringComparison.Ordinal), "xizmat DACL ADR 0014 dagi satr bilan bir xil");
        Check.Eq(string.Join(',', ProcessSecurity.RecoveryDelaysMs), "1000,1000,5000", "qulaganda 1 s, 1 s, 5 s");
        Check.Eq(ProcessSecurity.RecoveryResetSeconds, 86_400, "hisoblagich 86400 s da nollanadi");
    }

    // Bir-biriga ulangan quvur juftligi (Linux'da UDS, Windows'da nomli quvur).
    internal static async Task<(NamedPipeServerStream Server, NamedPipeClientStream Client)> Pair()
    {
        var name = "ns-check-" + Guid.NewGuid().ToString("N")[..12];
        var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await Task.WhenAll(server.WaitForConnectionAsync(), client.ConnectAsync(5_000));
        return (server, client);
    }

    internal static Task Send(Stream s, PipeMessage m) => PipeFrame.WriteAsync(s, m, ReadOnlyMemory<byte>.Empty);

    internal static async Task<T> Next<T>(Stream s) where T : PipeMessage
    {
        var (header, _) = await PipeFrame.ReadAsync(s).WaitAsync(TimeSpan.FromSeconds(5));
        return header as T ?? throw new InvalidOperationException($"YIQILDI: {typeof(T).Name} kutilgan, {header.GetType().Name} keldi");
    }

    private static async Task<(PipeNamed Pipe, Task Run)> Connect(PipeStudentUi ui, string? sid = null)
    {
        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None, sid);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        // hello qayta ishlanguncha (chiqish navbati ochilguncha) kutiladi.
        for (var i = 0; i < 200 && !ui.Connected; i++) await Task.Delay(10);
        return (new PipeNamed(server, client), run);
    }

    private sealed record PipeNamed(NamedPipeServerStream Server, NamedPipeClientStream Client) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync()
        {
            await Client.DisposeAsync();
            await Server.DisposeAsync();
        }
    }

    // Dars fayli (xizmat -> UI, so'rov-javob) va topshiriq (UI -> xizmat) quvur orqali.
    private static async Task FileSession()
    {
        var ui = new PipeStudentUi();
        var sha = new string('b', 64);
        Task<string> Save(byte[] body, string name = "dars.bin") => ui.SaveAsync(name, body.Length, sha, new MemoryStream(body), CancellationToken.None);
        Check.True(!ui.Ready, "UI ulanmagan: saqlashga tayyor emas");
        await Check.ThrowsAsync<TransientDeliveryException>(() => Save([1]), "UI ulanmagan: vaqtinchalik xato");

        var (pipe, run) = await Connect(ui);
        var client = pipe.Client;
        var body = System.Security.Cryptography.RandomNumberGenerator.GetBytes(SubmissionQueue.ChunkBytes + 500);
        var saving = Save(body);
        var offer = await Next<SaveMessage>(client);
        Check.True(offer is { Name: "dars.bin", Sha256: var h } && h == sha && offer.Size == body.Length, "saveFile: nom, hajm, SHA-256");
        // Begona id javobi e'tiborsiz.
        await Send(client, new SaveReplyMessage { Id = offer.Id + 100, State = SaveState.Failed });
        await Send(client, new SaveReplyMessage { Id = offer.Id, State = SaveState.Next });
        var got = new MemoryStream();
        while (got.Length < body.Length)
        {
            var (header, bytes) = await PipeFrame.ReadAsync(client).WaitAsync(TimeSpan.FromSeconds(5));
            Check.True(header is SaveDataMessage d && d.Id == offer.Id && bytes.Length is > 0 and <= SubmissionQueue.ChunkBytes, "bo'lak 1 MiB gacha");
            got.Write(bytes);
            await Send(client, got.Length < body.Length
                ? new SaveReplyMessage { Id = offer.Id, State = SaveState.Next }
                : new SaveReplyMessage { Id = offer.Id, State = SaveState.Saved, Name = "dars (2).bin" });
        }
        Check.True(await saving.WaitAsync(TimeSpan.FromSeconds(5)) == "dars (2).bin" && got.ToArray().SequenceEqual(body), "baytlar aynan bordi, UI bergan nom qaytdi");

        foreach (var (state, name, expected) in new (SaveState, string?, string)[]
        {
            (SaveState.Saved, null, "dars.bin"), (SaveState.Saved, new string('n', 300), "dars.bin"), (SaveState.Saved, "bor.bin", "bor.bin"),
        })
        {
            var quick = Save([1, 2, 3]);
            await Send(client, new SaveReplyMessage { Id = (await Next<SaveMessage>(client)).Id, State = state, Name = name });
            Check.Eq(await quick.WaitAsync(TimeSpan.FromSeconds(5)), expected, "allaqachon bor: baytsiz saqlangan; nom chegaralanadi");
        }
        var full = Save([1]);
        await Send(client, new SaveReplyMessage { Id = (await Next<SaveMessage>(client)).Id, State = SaveState.DiskFull });
        Check.Eq((await Check.ThrowsAsync<IOException>(() => full, "UI: disk to'la")).HResult & 0xFFFF, 112, "disk to'la HResult");
        var failed = Save([1]);
        await Send(client, new SaveReplyMessage { Id = (await Next<SaveMessage>(client)).Id, State = SaveState.Failed });
        await Check.ThrowsAsync<IOException>(() => failed, "UI saqlay olmadi: xato");
        var greedy = Save([1]);
        var id = (await Next<SaveMessage>(client)).Id;
        await Send(client, new SaveReplyMessage { Id = id, State = SaveState.Next });
        await Next<SaveDataMessage>(client);
        await Send(client, new SaveReplyMessage { Id = id, State = SaveState.Next });
        await Check.ThrowsAsync<IOException>(() => greedy, "hamma baytdan keyin yana `next`: xato (cheksiz sikl yo'q)");
        var cut = Save([1, 2]);
        await Next<SaveMessage>(client);
        await client.DisposeAsync();
        await Check.ThrowsAsync<TransientDeliveryException>(() => cut, "saqlash o'rtasida UI uzildi: vaqtinchalik");
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await pipe.DisposeAsync();

        // Topshiriq: navbat yo'q (agent ishga tushmagan) - rad.
        (pipe, run) = await Connect(ui, Alice);
        client = pipe.Client;
        SubmitMessage Part(long transfer, long size, long offset) => new() { Id = transfer, LessonId = Lesson, Name = "ish.txt", Size = size, Offset = offset };
        Task SendPart(SubmitMessage part, byte[] bytes) => PipeFrame.WriteAsync(client, part, bytes);
        await SendPart(Part(1, 2, 0), [1, 2]);
        Check.Eq(await Next<SubmitReplyMessage>(client), new SubmitReplyMessage { Id = 1, Ok = false }, "navbat yo'q: rad");
        var dir = Directory.CreateTempSubdirectory("ns-submit-").FullName;
        var ca = TestCa.Create("Pipe CA");
        using var hub = new HubClient(new Uri("https://localhost:1"), ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => 0));
        var queue = new SubmissionQueue(hub, dir, ui.Report);
        ui.Submissions = queue;
        await SendPart(Part(2, 4, 0), [1, 2]);
        Check.True((await Next<SubmitReplyMessage>(client)).Ok, "birinchi bo'lak qabul qilindi");
        await SendPart(Part(2, 4, 2), [3, 4]);
        Check.True((await Next<SubmitReplyMessage>(client)).Ok && queue.Count == 1, "topshiriq navbatga tushdi");
        await SendPart(Part(3, 4, 0), [1, 2]);
        Check.True((await Next<SubmitReplyMessage>(client)).Ok, "yarim topshiriq boshlandi");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await pipe.DisposeAsync();
        Check.True(queue.Count == 1 && Directory.GetDirectories(dir).Length == 1, "UI uzildi: tugamagan o'tkazma o'chirildi");
        Directory.Delete(dir, true);
    }

    private const string Alice = "S-1-5-21-1", Bob = "S-1-5-21-2";

    // Topshiriq natijasi faqat egasiga (quvur sessiyasining SID i) va u `rendered` bilan tasdiqlaguncha har ulanishda qayta beriladi.
    private static async Task OutcomeRouting()
    {
        var dir = Directory.CreateTempSubdirectory("ns-outcome-").FullName;
        var id = Guid.NewGuid();
        JsonFile.Write(Path.Combine(dir, id.ToString(), "result.json"), new SubmissionOutcome { Owner = Alice, Kind = NoticeKind.SubmitFailed, Name = "ish.txt" },
            DeviceJson.Default.SubmissionOutcome);
        var ca = TestCa.Create("Pipe CA 3");
        using var hub = new HubClient(new Uri("https://localhost:1"), ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => 0));
        var ui = new PipeStudentUi();
        var queue = new SubmissionQueue(hub, dir, ui.Report);
        var expected = new NoticeMessage { Kind = NoticeKind.SubmitFailed, Name = "ish.txt", Id = id };
        // Belgi: natija yuborilmaganini shu keyingi kadr ko'rsatadi.
        var marker = new NoticeMessage { Kind = NoticeKind.DiskFull };
        async Task<NoticeMessage> Visit(string sid, Func<PipeNamed, Task>? act = null)
        {
            var (pipe, run) = await Connect(ui, sid);
            ui.Notice(new StudentNotice(NoticeKind.DiskFull));
            var first = await Next<NoticeMessage>(pipe.Client);
            // Navbatda qolgan belgi ham o'qiladi: mijoz uni kutmay uzilsa, server yozuvi yiqilib o'qishni bekor qiladi va
            // endigina yuborilgan tasdiq o'qilmay qoladi (Linux'da taxminan har to'rtinchi yurish).
            if (first != marker) Check.Eq(await Next<NoticeMessage>(pipe.Client), marker, "natijadan keyin belgi keladi");
            if (act != null) await act(pipe);
            await pipe.Client.DisposeAsync();
            await run.WaitAsync(TimeSpan.FromSeconds(5));
            await pipe.DisposeAsync();
            return first;
        }
        ui.Submissions = queue;
        // Yuklash boshqa foydalanuvchi o'tirganda tugadi: jonli natija va rad javobi ham faqat egasiga.
        var (other, otherRun) = await Connect(ui, Bob);
        ui.Report(new SubmissionResult(Guid.NewGuid(), Alice, NoticeKind.Submitted, "begona.txt"));
        ui.Report(new SubmissionResult(null, Alice, NoticeKind.SubmitFailed, "rad.txt"));
        ui.Notice(new StudentNotice(NoticeKind.DiskFull));
        Check.Eq(await Next<NoticeMessage>(other.Client), marker, "egasi bo'lmagan foydalanuvchiga jonli natija yuborilmaydi");
        await other.Client.DisposeAsync();
        await otherRun.WaitAsync(TimeSpan.FromSeconds(5));
        await other.DisposeAsync();
        // Egasi noma'lum (SID siz) ulanishdan topshiriq qabul qilinmaydi.
        var (nameless, namelessRun) = await Connect(ui);
        await PipeFrame.WriteAsync(nameless.Client, new SubmitMessage { Id = 1, LessonId = Lesson, Name = "x", Size = 1, Offset = 0 }, new byte[] { 1 });
        Check.True(!(await Next<SubmitReplyMessage>(nameless.Client)).Ok && queue.Count == 0, "SID siz ulanishdan topshiriq rad etiladi");
        await nameless.Client.DisposeAsync();
        await namelessRun.WaitAsync(TimeSpan.FromSeconds(5));
        await nameless.DisposeAsync();
        Check.Eq(await Visit(Bob, p => Send(p.Client, new RenderedMessage { CommandId = id, Ok = true })), marker, "boshqa foydalanuvchiga natija yuborilmaydi");
        Check.Eq(await Visit(Alice), expected, "egasi ulanganda natija fayl nomi bilan keladi (begona tasdiq uni o'chirmagan)");
        Check.Eq(await Visit(Alice, p => Send(p.Client, new RenderedMessage { CommandId = id, Ok = false })), expected, "tasdiqlanmagan natija qayta beriladi");
        Check.Eq(await Visit(Alice, p => Send(p.Client, new RenderedMessage { CommandId = id, Ok = true })), expected, "ko'rsatilmadi (`ok:false`): saqlanib turadi");
        for (var i = 0; i < 200 && queue.Results(Alice).Count > 0; i++) await Task.Delay(10);
        Check.Eq(await Visit(Alice), marker, "tasdiqlangan natija qayta berilmaydi");
        Check.True(Directory.GetDirectories(dir).Length == 0, "yetkazilgan natija diskdan o'chdi");

        // Navbat UI ulangandan keyin paydo bo'lsa ham (agent kech ishga tushdi) natija yuboriladi.
        JsonFile.Write(Path.Combine(dir, id.ToString(), "result.json"), new SubmissionOutcome { Owner = Alice, Kind = NoticeKind.SubmitFailed, Name = "ish.txt" },
            DeviceJson.Default.SubmissionOutcome);
        var late = new PipeStudentUi();
        var (waiting, lateRun) = await Connect(late, Alice);
        late.Submissions = new SubmissionQueue(hub, dir, late.Report);
        Check.Eq(await Next<NoticeMessage>(waiting.Client), expected, "navbat keyin ulandi: natija darhol keladi");
        await waiting.Client.DisposeAsync();
        await lateRun.WaitAsync(TimeSpan.FromSeconds(5));
        await waiting.DisposeAsync();
        Directory.Delete(dir, true);
    }

    // Ikkala tomon birga: xizmatning `PipeStudentUi` si va UI ning `FileSaver` i haqiqiy quvurda.
    private static async Task StudentFileSession()
    {
        var ui = new PipeStudentUi();
        var (pipe, run) = await Connect(ui, Alice);
        var root = Directory.CreateTempSubdirectory("ns-student-").FullName;
        var folder = Path.Combine(root, "Documents", "NetSchool");
        // O'quvchi fayli birinchi bo'lak yuborilgach o'zgartiriladi (nusxalanayotgan yoki saqlanayotgan fayl).
        Action? meanwhile = null;
        var saver = new NetSchool.Student.Windows.FileSaver(() => folder, async (m, b) =>
        {
            await PipeFrame.WriteAsync(pipe.Client, m, b ?? ReadOnlyMemory<byte>.Empty);
            if (m is SubmitMessage { Offset: 0 }) meanwhile?.Invoke();
            return true;
        });
        // UI o'qish sikli (`ServiceLink` kabi).
        var reading = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    var (message, bytes) = await PipeFrame.ReadAsync(pipe.Client);
                    if (message is SaveMessage or SaveDataMessage) await Send(pipe.Client, saver.Save(message, bytes));
                    else if (message is SubmitReplyMessage reply) saver.Replied(reply);
                }
            }
            catch (Exception) { saver.Reset(); }
        });

        var body = System.Security.Cryptography.RandomNumberGenerator.GetBytes(2 * SubmissionQueue.ChunkBytes + 123);
        var sha = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(body));
        Task<string> Save(string name, byte[] content, string hash) => ui.SaveAsync(name, content.Length, hash, new MemoryStream(content), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(20));
        Check.Eq(await Save("..\\..\\CON.txt", body, sha), ".._.._CON.txt", "dars fayli UI orqali saqlandi (nom xavfsiz)");
        Check.True(File.ReadAllBytes(Path.Combine(folder, ".._.._CON.txt")).SequenceEqual(body), "mazmun aynan");
        Check.Eq(await Save("..\\..\\CON.txt", body, sha), ".._.._CON.txt", "qayta yetkazish: bir xil fayl ikkinchi marta yozilmaydi");
        Check.Eq(Directory.GetFileSystemEntries(folder).Length, 1, "bitta fayl, vaqtinchalik qoldiq yo'q");
        Check.True(Directory.GetFileSystemEntries(root, "*", SearchOption.AllDirectories).Length == 3, "papkadan tashqariga hech narsa yozilmadi");
        await Check.ThrowsAsync<IOException>(() => Save("yomon.bin", body, new string('0', 64)), "nazorat yig'indisi mos emas: UI saqlamaydi");
        Check.Eq(Directory.GetFileSystemEntries(folder).Length, 1, "yaroqsiz fayldan qoldiq yo'q");

        var dir = Directory.CreateTempSubdirectory("ns-submit2-").FullName;
        var ca = TestCa.Create("Pipe CA 2");
        using var hub = new HubClient(new Uri("https://localhost:1"), ca.Pem, new RequestSigner(DeviceKey.Generate().Key, Guid.NewGuid(), null, () => 0));
        var queue = new SubmissionQueue(hub, dir, ui.Report);
        ui.Submissions = queue;
        var work = Path.Combine(root, "Mening ishim.bin");
        File.WriteAllBytes(work, body);
        Check.True(await saver.SubmitAsync(work, Lesson).WaitAsync(TimeSpan.FromSeconds(20)), "topshiriq xizmatga berildi");
        var entry = Directory.GetDirectories(dir).Single();
        Check.True(File.ReadAllBytes(Path.Combine(entry, "data")).SequenceEqual(body) && File.ReadAllText(Path.Combine(entry, "meta.json")).Contains("Mening ishim.bin"),
            "xizmat navbatida aynan shu baytlar va fayl nomi (yo'lsiz)");
        Check.True(!File.ReadAllText(Path.Combine(entry, "meta.json")).Contains(root), "o'quvchi yo'li xizmatga bormaydi");
        // Yirtiq yoki qirqilgan fayl topshirilmaydi: o'qish paytida hajmi yoki yozilgan vaqti o'zgarsa.
        var other = System.Security.Cryptography.RandomNumberGenerator.GetBytes(body.Length);
        var queued = queue.Count;
        foreach (var (change, what) in new (Action, string)[]
                 {
                     (() => { using var s = new FileStream(work, FileMode.Append, FileAccess.Write, FileShare.ReadWrite); s.WriteByte(1); }, "o'qish paytida o'sgan fayl"),
                     (() =>
                     {
                         using (var s = new FileStream(work, FileMode.Open, FileAccess.Write, FileShare.ReadWrite)) s.Write([1, 2, 3, 4]);
                         File.SetLastWriteTimeUtc(work, DateTime.UtcNow.AddSeconds(5));
                     }, "hajmi o'sha, ustidan yozilgan fayl"),
                 })
        {
            File.WriteAllBytes(work, other);
            File.SetLastWriteTimeUtc(work, DateTime.UtcNow.AddMinutes(-1));
            meanwhile = change;
            Check.True(!await saver.SubmitAsync(work, Lesson).WaitAsync(TimeSpan.FromSeconds(20)), $"{what}: topshirilmaydi");
            meanwhile = null;
            Check.Eq(queue.Count, queued, $"{what}: navbatga tushmaydi");
        }
        File.WriteAllBytes(work, other);
        Check.True(await saver.SubmitAsync(work, Lesson).WaitAsync(TimeSpan.FromSeconds(20)) && queue.Count == queued + 1, "tinch turgan fayl keyin topshiriladi");
        File.WriteAllBytes(work, []);
        Check.True(!await saver.SubmitAsync(work, Lesson), "bo'sh fayl topshirilmaydi");
        Check.True(!await saver.SubmitAsync(Path.Combine(root, "yo'q.bin"), Lesson), "yo'q fayl: false");
        Check.True(!await saver.SubmitAsync(root, Lesson), "papka: false");

        await pipe.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await reading.WaitAsync(TimeSpan.FromSeconds(5));
        Directory.Delete(dir, true);
        Directory.Delete(root, true);
    }

    // Agent ishga tushmagan sabab UI ga boradi: ulanganda oxirgisi, o'zgarsa yangisi, takrori emas, holat kelsa bekor.
    private static async Task EnrollmentSession()
    {
        var ui = new PipeStudentUi();
        ui.Enrollment(EnrollmentIssue.NotEnrolled);
        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        Check.Eq((await Next<EnrollmentMessage>(client)).Issue, EnrollmentIssue.NotEnrolled, "hello'dan keyin ro'yxatdan o'tmaganlik sababi yuboriladi");
        ui.Enrollment(EnrollmentIssue.Broken);
        Check.Eq((await Next<EnrollmentMessage>(client)).Issue, EnrollmentIssue.Broken, "sabab o'zgarsa UI ga boradi");
        ui.Enrollment(EnrollmentIssue.Broken);
        ui.Notice(new StudentNotice(NoticeKind.DiskFull));
        Check.True(await Next<PipeMessage>(client) is NoticeMessage, "bir xil sabab qayta yuborilmaydi");
        ui.Publish(Status);
        await Next<StatusMessage>(client);
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        var (server2, client2) = await Pair();
        var run2 = ui.RunAsync(server2, CancellationToken.None);
        await Send(client2, new HelloMessage { Version = "0.2.0" });
        await Next<StatusMessage>(client2);
        ui.Notice(new StudentNotice(NoticeKind.DiskFull));
        Check.True(await Next<PipeMessage>(client2) is NoticeMessage, "holat kelgach eski sabab qayta yuborilmaydi");
        await client2.DisposeAsync();
        await run2.WaitAsync(TimeSpan.FromSeconds(5));
        await server2.DisposeAsync();
    }

    // Oboi holati: hello'dan keyin va o'zgarganda; agent to'xtagach (Release) eski holat keyingi UI ga bormaydi.
    private static async Task WallpaperSession()
    {
        var ui = new PipeStudentUi();
        var state = new WallpaperState(true, new WallpaperImage(new string('a', 64), "image/png", 9));
        ui.Wallpaper(state);
        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        var first = await Next<WallpaperMessage>(client);
        Check.True(first.Lock && first.Image == state.Image, "hello'dan keyin oboi holati yuboriladi");
        ui.Wallpaper(state);
        ui.Wallpaper(new WallpaperState(false, null));
        var second = await Next<WallpaperMessage>(client);
        Check.True(!second.Lock && second.Image == null, "o'zgargan holat yuboriladi, takrori emas");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();
        ui.Publish(Status);
        ui.Release();
        var (server2, client2) = await Pair();
        var run2 = ui.RunAsync(server2, CancellationToken.None);
        await Send(client2, new HelloMessage { Version = "0.2.0" });
        // Holat qayta yuboriladi (ulanish tayyor), undan keyin darhol bildirishnoma: oraliqda oboi xabari yo'q.
        await Next<StatusMessage>(client2);
        ui.Notice(new StudentNotice(NoticeKind.DiskFull));
        Check.True(await Next<PipeMessage>(client2) is NoticeMessage, "Release'dan keyin eski oboi holati yuborilmaydi");
        await client2.DisposeAsync();
        await run2.WaitAsync(TimeSpan.FromSeconds(5));
        await server2.DisposeAsync();
    }

    // Ijara qoldig'idan boshqa hamma maydon bir xil, qoldiq esa faqat kamaygan (qayta yuborish vaqtida o'tgan millisekundlar).
    private static void Same(AgentStatus actual, AgentStatus expected, string name) =>
        Check.True(actual with { OverlayRemainingMs = expected.OverlayRemainingMs } == expected
            && actual.OverlayRemainingMs <= expected.OverlayRemainingMs && actual.OverlayRemainingMs >= expected.OverlayRemainingMs - 2_000, name);

    // Eskirgan holat ijarani yangidan boshlamaydi: qayta ulangan UI faqat qolgan vaqtni oladi; agent to'xtasa lock bo'shaydi.
    private static async Task LeaseAging()
    {
        var ui = new PipeStudentUi();
        ui.Publish(Status with { OverlayRemainingMs = 3_000 });
        await Task.Delay(2_500);
        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        var replay = (await Next<StatusMessage>(client)).Status;
        Check.True(replay.Overlay.Locked && replay.OverlayRemainingMs is > 0 and <= 700, $"2,5 s dan keyin qayta yuborilgan holat 3000 emas, qolgani ({replay.OverlayRemainingMs} ms)");
        await client.DisposeAsync();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();

        await Task.Delay(700);
        var (server2, client2) = await Pair();
        var run2 = ui.RunAsync(server2, CancellationToken.None);
        await Send(client2, new HelloMessage { Version = "0.2.0" });
        Check.Eq((await Next<StatusMessage>(client2)).Status.OverlayRemainingMs, 0L, "ijara tugagach har qayta ulanishda 0 (yangi hisob boshlanmaydi)");

        // Yangi `Publish` ijarani yangilaydi.
        ui.Publish(Status with { OverlayRemainingMs = 60_000 });
        var fresh = (await Next<StatusMessage>(client2)).Status;
        Check.True(fresh.OverlayRemainingMs is > 58_000 and <= 60_000, "yangi holat ijarani yangilaydi");
        // Agent to'xtadi: UI ga bo'shatilgan holat boradi, qayta ulanganda ham.
        ui.Release();
        var released = (await Next<StatusMessage>(client2)).Status;
        Check.True(!released.Overlay.Locked && released.Overlay.Message == null && released.OverlayRemainingMs == 0 && released.Hub == Status.Hub,
            "agent to'xtadi: UI ga lock bo'shatilgan holat boradi");
        Check.True(ui.Latest is { Overlay.Locked: false, OverlayRemainingMs: 0 }, "keyingi ulanishlar ham bo'shatilgan holatni oladi");
        await client2.DisposeAsync();
        await run2.WaitAsync(TimeSpan.FromSeconds(5));
        await server2.DisposeAsync();
        Check.True(new PipeStudentUi().Latest == null, "holat yo'q: Release hech narsa yaratmaydi");
        new PipeStudentUi().Release();
    }

    private static async Task Session()
    {
        var ui = new PipeStudentUi();
        var helps = new List<HelpAction>();
        ui.Help = a =>
        {
            lock (helps) helps.Add(a);
            return Task.CompletedTask;
        };
        var t0 = DateTime.UtcNow;
        Check.True(!await ui.ShowMessageAsync(Command, "x", TimeSpan.FromSeconds(30), CancellationToken.None) && DateTime.UtcNow - t0 < TimeSpan.FromSeconds(1),
            "UI ulanmagan bo'lsa xabar darhol false");
        ui.Publish(Status);
        ui.Notice(new StudentNotice(NoticeKind.DiskFull));

        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        Same((await Next<StatusMessage>(client)).Status, Status, "hello'dan keyin oxirgi holat qayta yuboriladi");
        var online = Status with { Hub = HubState.Online, Help = null };
        ui.Publish(online);
        Same((await Next<StatusMessage>(client)).Status, online, "yangi holat UI ga boradi");

        var show = ui.ShowMessageAsync(Command, "Salom", TimeSpan.FromSeconds(30), CancellationToken.None);
        var shown = await Next<ShowMessage>(client);
        Check.True(shown is { Text: "Salom", TtlMs: 30_000 } && shown.CommandId == Command, "message UI ga boradi (ttlMs bilan)");
        await Send(client, new RenderedMessage { CommandId = Guid.NewGuid(), Ok = true });
        await Send(client, new RenderedMessage { CommandId = Command, Ok = true });
        Check.True(await show.WaitAsync(TimeSpan.FromSeconds(5)), "rendered{ok:true} xabarni tasdiqlaydi (begona commandId e'tiborsiz)");

        ui.Notice(new StudentNotice(NoticeKind.FileReceived, "dars.pdf"));
        Check.Eq(await Next<NoticeMessage>(client), new NoticeMessage { Kind = NoticeKind.FileReceived, Name = "dars.pdf" }, "notice UI ga boradi");

        await Send(client, new HelpMessage { Action = HelpAction.Raise });
        for (var i = 0; i < 100 && helps.Count == 0; i++) await Task.Delay(20);
        lock (helps) Check.Eq(string.Join(',', helps), "Raise", "help{raise} agentga uzatiladi");
        var hubCall = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ui.Help = a =>
        {
            lock (helps) helps.Add(a);
            return hubCall.Task;
        };
        await Send(client, new HelpMessage { Action = HelpAction.Raise });
        await Send(client, new HelpMessage { Action = HelpAction.Raise });
        await Send(client, new HelpMessage { Action = HelpAction.Withdraw });
        await Send(client, new RenderedMessage { CommandId = Guid.NewGuid(), Ok = false });
        await Task.Delay(200);
        lock (helps) Check.Eq(string.Join(',', helps), "Raise,Raise", "hub so'rovi tugamaguncha yangi help tashlanadi");
        hubCall.SetResult();
        await Task.Delay(100);
        await Send(client, new HelpMessage { Action = HelpAction.Withdraw });
        for (var i = 0; i < 100 && helps.Count < 3; i++) await Task.Delay(20);
        lock (helps) Check.Eq(string.Join(',', helps), "Raise,Raise,Withdraw", "so'rov tugagach keyingi help qabul qilinadi");

        var pending = ui.ShowMessageAsync(Guid.NewGuid(), "ikkinchi", TimeSpan.FromSeconds(30), CancellationToken.None);
        await Next<ShowMessage>(client);
        await client.DisposeAsync();
        Check.True(!await pending.WaitAsync(TimeSpan.FromSeconds(5)), "UI uzilsa kutilayotgan xabar false");
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        Check.True(run.IsCompletedSuccessfully, "UI uzilishi xato emas: sessiya tugaydi");
        await server.DisposeAsync();

        await Violation(ui, c => Send(c, new RenderedMessage { CommandId = Command, Ok = true }), "birinchi xabar hello bo'lmasa ulanish uziladi");
        await Violation(ui, async c => { await Send(c, new HelloMessage { Version = "1" }); await c.WriteAsync(Raw("""{"type":"evil","bytes":0}""")); },
            "noma'lum type ulanishni yopadi");
        await Violation(ui, async c => { await Send(c, new HelloMessage { Version = "1" }); await Send(c, new StatusMessage { Status = Status }); },
            "UI dan xizmat turidagi xabar ulanishni yopadi");
        await Violation(ui, async c => { await Send(c, new HelloMessage { Version = "1" }); await Send(c, new HelloMessage { Version = "2" }); },
            "ikkinchi hello ulanishni yopadi");
        await Violation(ui, c => c.WriteAsync(Raw("""{"type":"hello","bytes":3,"version":"1"}""", [1, 2, 3])).AsTask(),
            "bayt tashimaydigan turda bytes>0 ulanishni yopadi");
        await Violation(ui, async c => { await Send(c, new HelloMessage { Version = "1" }); await Send(c, new CaptureThumbnailMessage { Id = 1, MaxWidth = 320 }); },
            "UI dan captureThumbnail (xizmat turi) ulanishni yopadi");
        await Violation(ui, async c => { await Send(c, new HelloMessage { Version = "1" }); await c.WriteAsync(Raw($$"""{"type":"thumbnail","id":1,"bytes":{{ThumbnailLimits.MaxBytes + 1}}}""")); },
            "262145 baytli thumbnail e'loni ulanishni yopadi");
    }

    // `hello` o'qilib, chiqish navbati ochilguncha (xizmat shundan keyingina so'rov yubora oladi).
    internal static async Task Connected(PipeStudentUi ui)
    {
        for (var i = 0; i < 500 && !ui.Connected; i++) await Task.Delay(10);
        Check.True(ui.Connected, "UI hello yubordi: quvur ulangan");
    }

    // Xizmat so'raydi, UI javob beradi: har so'rov o'z `id` si bilan; kechikkan, begona va bo'sh javob kadr bo'lib o'tmaydi.
    private static async Task ThumbnailSession()
    {
        var ui = new PipeStudentUi();
        var source = new ThumbnailSource(ui);
        var t0 = DateTime.UtcNow;
        Check.True(await ui.CaptureThumbnailAsync(320, TimeSpan.FromSeconds(30), CancellationToken.None) == null && DateTime.UtcNow - t0 < TimeSpan.FromSeconds(1),
            "UI ulanmagan bo'lsa kadr darhol yo'q (null)");
        var jpeg = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 9, 8, 7 };
        var (server, client) = await Pair();
        var run = ui.RunAsync(server, CancellationToken.None);
        await Send(client, new HelloMessage { Version = "0.2.0" });
        await Connected(ui);

        var first = ui.CaptureThumbnailAsync(320, TimeSpan.FromSeconds(10), CancellationToken.None);
        var ask = await Next<CaptureThumbnailMessage>(client);
        Check.Eq(ask.MaxWidth, 320, "captureThumbnail UI ga maxWidth bilan boradi");
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = ask.Id + 1000 }, new byte[] { 1, 2, 3 });
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = ask.Id }, jpeg);
        Check.True((await first.WaitAsync(TimeSpan.FromSeconds(5)))!.SequenceEqual(jpeg), "thumbnail baytlari so'rovga qaytadi (begona id e'tiborsiz, ulanish tirik)");

        var none = ui.CaptureThumbnailAsync(480, TimeSpan.FromSeconds(10), CancellationToken.None);
        ask = await Next<CaptureThumbnailMessage>(client);
        await Send(client, new ThumbnailNoneMessage { Id = ask.Id });
        Check.True(await none.WaitAsync(TimeSpan.FromSeconds(5)) == null, "thumbnailNone: kadr yo'q (null)");

        var empty = ui.CaptureThumbnailAsync(480, TimeSpan.FromSeconds(10), CancellationToken.None);
        ask = await Next<CaptureThumbnailMessage>(client);
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = ask.Id }, ReadOnlyMemory<byte>.Empty);
        Check.True(await empty.WaitAsync(TimeSpan.FromSeconds(5)) == null, "bo'sh thumbnail kadr emas (null)");

        // UI sekin: so'rov muddatidan keyin null; keyin kelgan eski javob keyingi so'rovga kadr bo'lib o'tmaydi.
        var slow = ui.CaptureThumbnailAsync(320, TimeSpan.FromMilliseconds(200), CancellationToken.None);
        var old = await Next<CaptureThumbnailMessage>(client);
        Check.True(await slow.WaitAsync(TimeSpan.FromSeconds(5)) == null, "UI muddatida javob bermasa null");
        var next = ui.CaptureThumbnailAsync(320, TimeSpan.FromSeconds(10), CancellationToken.None);
        var fresh = await Next<CaptureThumbnailMessage>(client);
        Check.True(fresh.Id != old.Id, "har so'rov yangi id oladi");
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = old.Id }, new byte[] { 0xFF, 0xD8, 0xFF, 0xEE });
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = fresh.Id }, jpeg);
        Check.True((await next.WaitAsync(TimeSpan.FromSeconds(5)))!.SequenceEqual(jpeg), "kechikkan eski javob yangi so'rovga o'tmaydi");

        // Manba (Device ga ko'prik): bir xil yo'l, UI uzilsa kutilayotgan so'rov null bilan tugaydi.
        var viaSource = source.CaptureAsync(400, CancellationToken.None);
        ask = await Next<CaptureThumbnailMessage>(client);
        Check.Eq(ask.MaxWidth, 400, "ThumbnailSource so'rovni UI ga uzatadi");
        await PipeFrame.WriteAsync(client, new ThumbnailMessage { Id = ask.Id }, jpeg);
        Check.True((await viaSource.WaitAsync(TimeSpan.FromSeconds(5)))!.SequenceEqual(jpeg), "ThumbnailSource kadrni qaytaradi");
        var pending = ui.CaptureThumbnailAsync(320, TimeSpan.FromSeconds(30), CancellationToken.None);
        await Next<CaptureThumbnailMessage>(client);
        await client.DisposeAsync();
        Check.True(await pending.WaitAsync(TimeSpan.FromSeconds(5)) == null, "UI uzilsa kutilayotgan so'rov null");
        await run.WaitAsync(TimeSpan.FromSeconds(5));
        await server.DisposeAsync();

        using var cancel = new CancellationTokenSource();
        var (server2, client2) = await Pair();
        var run2 = ui.RunAsync(server2, CancellationToken.None);
        await Send(client2, new HelloMessage { Version = "0.2.0" });
        await Connected(ui);
        var cancelled = ui.CaptureThumbnailAsync(320, TimeSpan.FromSeconds(30), cancel.Token);
        await Next<CaptureThumbnailMessage>(client2);
        await cancel.CancelAsync();
        await Check.ThrowsAsync<OperationCanceledException>(() => cancelled, "agent to'xtasa kutilayotgan so'rov bekor qilinadi");
        await client2.DisposeAsync();
        await run2.WaitAsync(TimeSpan.FromSeconds(5));
        await server2.DisposeAsync();
    }

    internal static async Task Violation(PipeStudentUi ui, Func<Stream, Task> act, string why)
    {
        var (server, client) = await Pair();
        await using var _ = server;
        await using var __ = client;
        var run = ui.RunAsync(server, CancellationToken.None);
        await act(client);
        await Check.ThrowsAsync<InvalidDataException>(() => run.WaitAsync(TimeSpan.FromSeconds(5)), why);
    }

    // Wine/Windows: haqiqiy nomli quvur serveri. Har salbiy holatning ijobiy jufti bor (Wine xatosi "uzildi" deb o'qilmasin).
    [SupportedOSPlatform("windows")]
    public static async Task RunWindowsAsync()
    {
        var sid = WindowsIdentity.GetCurrent().User!.Value;
        foreach (var sddl in new[] { StudentPipeServer.Sddl(sid), ProcessSecurity.ProtectedSddl(sid), ProcessSecurity.ThreadSddl(sid), ProcessSecurity.ServiceSddl,
                     DataDir.PrivateDir, DataDir.ReadableDir })
        {
            using var sd = ProcessSecurity.Descriptor(sddl);
            Check.True(!sd.IsInvalid, $"SDDL ConvertStringSecurityDescriptorToSecurityDescriptorW dan o'tadi: {sddl}");
        }
        Check.Throws<Win32Exception>(() => ProcessSecurity.Descriptor("D:P(A;;GA;;;S-1-x)").Dispose(), "buzuq SDDL rad etiladi (salbiy nazorat)");

        var session = (uint)Random.Shared.Next(10_000, 60_000);
        var ui = new PipeStudentUi();
        ui.Publish(Status);
        using var server = StudentPipeServer.Listen(session, sid, ui);
        var self = Environment.ProcessId;

        server.ExpectedPid = self + 4;
        using (var stranger = StudentPipeClient.Connect(server.Name, self, TimeSpan.FromSeconds(5)))
        {
            var closed = await Closed(stranger);
            Check.True(closed && server.Rejected == 1, "boshqa PID dan kelgan ulanish uziladi");
        }

        server.ExpectedPid = self;
        using (var link = StudentPipeClient.Connect(server.Name, self, TimeSpan.FromSeconds(5)))
        {
            await Send(link, new HelloMessage { Version = "0.2.0" });
            Same((await Next<StatusMessage>(link)).Status, Status, "UI PID dan kelgan ulanish qabul qilinadi va hello aylanadi");
            ui.Report(new SubmissionResult(Guid.NewGuid(), "S-1-5-21-9", NoticeKind.SubmitFailed, "begona.txt"));
            ui.Report(new SubmissionResult(Guid.NewGuid(), sid, NoticeKind.Submitted, "meniki.txt"));
            Check.Eq((await Next<NoticeMessage>(link)).Name, "meniki.txt", "haqiqiy quvur: natija faqat sessiya egasiga (SID serverdan)");
            var squat = Check.Throws<Win32Exception>(() => StudentPipeServer.Listen(server.Name, sid, new PipeStudentUi()).Dispose(),
                "ikkinchi server nusxasi rad etiladi");
            Check.True(squat.NativeErrorCode is 5 or 231, $"rad etish kodi ERROR_ACCESS_DENIED/ERROR_PIPE_BUSY ({squat.NativeErrorCode})");
            var extra = Check.Throws<Win32Exception>(() => StudentPipeServer.CreateInstance(server.Name, sid, first: false).Dispose(),
                "bayroqsiz qo'shimcha nusxa ham rad etiladi (bitta nusxa)");
            Check.True(extra.NativeErrorCode is 5 or 231, $"qo'shimcha nusxa kodi ({extra.NativeErrorCode})");
        }

        Check.Throws<UnauthorizedAccessException>(() => StudentPipeClient.Connect(server.Name, self + 4, TimeSpan.FromSeconds(5)).Dispose(),
            "UI server PID si kutilganidan boshqa bo'lsa ulanmaydi");

        // O'quvchi nomni oldin egallagan: xizmat soxta quvurga ishonmaydi.
        var taken = StudentPipeServer.NewName(session);
        using (StudentPipeServer.CreateInstance(taken, sid, first: false))
        {
            var e = Check.Throws<Win32Exception>(() => StudentPipeServer.Listen(taken, sid, new PipeStudentUi()).Dispose(),
                "bitta nusxali soxta quvur egallagan nomda xizmat ochilmaydi");
            Check.True(e.NativeErrorCode is 5 or 231, $"egallangan nom kodi ({e.NativeErrorCode})");
        }
        // Cheksiz nusxali soxta quvurga faqat FILE_FLAG_FIRST_PIPE_INSTANCE to'sqinlik qiladi. Wine bu bayroqni e'tiborsiz
        // qoldiradi (mutatsiya m3 da ko'rilgan), shuning uchun bu holat faqat haqiqiy Windows'da tekshiriladi.
        var open = StudentPipeServer.NewName(session);
        using (StudentPipeServer.CreateInstance(open, sid, first: false, maxInstances: 255))
        {
            if (IsWine)
                Console.WriteLine("SKIP cheksiz nusxali soxta quvur: Wine FILE_FLAG_FIRST_PIPE_INSTANCE ni qo'llamaydi (Fizik Windows)");
            else
            {
                var e = Check.Throws<Win32Exception>(() => StudentPipeServer.Listen(open, sid, new PipeStudentUi()).Dispose(),
                    "cheksiz nusxali soxta quvur egallagan nomda FILE_FLAG_FIRST_PIPE_INSTANCE xizmatni to'xtatadi");
                Check.Eq(e.NativeErrorCode, 5, "FILE_FLAG_FIRST_PIPE_INSTANCE kodi ERROR_ACCESS_DENIED");
            }
        }
    }

    internal static bool IsWine =>
        System.Runtime.InteropServices.NativeLibrary.TryLoad("ntdll.dll", out var ntdll) &&
        System.Runtime.InteropServices.NativeLibrary.TryGetExport(ntdll, "wine_get_version", out _);

    // Server ulanishni uzdimi (o'qish 0 bayt yoki xato beradi).
    private static async Task<bool> Closed(Stream s)
    {
        try
        {
            await Send(s, new HelloMessage { Version = "x" });
            var buffer = new byte[16];
            return await s.ReadAsync(buffer).AsTask().WaitAsync(TimeSpan.FromSeconds(5)) == 0;
        }
        catch (IOException) { return true; }
    }
}
