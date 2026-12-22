// NetProbe: UDP RTT va paket yo'qotishini o'lchaydi (F04, G04, G05: K01 va K07).
// Faqat UDP paket yuboradi va qabul qiladi. IT o'z vositasi bilan ishga tushiradi; NetSchool API uni bajarmaydi.
//   NetProbe --echo :7999                                  javob beruvchi server
//   NetProbe --to HOST:7999 --room 101 [--rate 50] [--seconds 600] [--out fayl.json]
//   NetProbe --self-test
// Chiqish kodi: 0 o'lchandi va chegarada; 1 o'lchandi, lekin chegaradan oshdi yoki tartib buzildi; 2 o'lchanmadi
// (fayl yozilmaydi). Dalil holatini bu dastur bermaydi: `evidence.py from-netprobe`.
using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

try { return Probe.Run(args); }
catch (Exception error) when (error is ProbeError or SocketException or IOException or UnauthorizedAccessException)
{
    Console.Error.WriteLine($"NetProbe: {error.Message}");
    return 2;
}

sealed class ProbeError(string message) : Exception(message);

/// <summary>Rtt: vaqtida kelgan javoblar, millisekundda, o'sish tartibida.</summary>
sealed record Measurement(int Sent, double[] Rtt, int Late, int Duplicates, int Reordered, int SendErrors,
    DateTime Started, DateTime Finished);

static class Probe
{
    const string Usage = "NetProbe --echo :PORT | --to HOST:PORT --room XONA [--rate 50] [--seconds 600] [--out FAYL] | --self-test";
    const int PacketSize = 64;
    const byte Request = 1, Reply = 2;
    const double TimeoutMs = 1000; // bundan kech kelgan javob yo'qotilgan
    const double StallMs = 1000;   // yuborish shuncha kechiksa o'lchov uzilgan (uyqu rejimi, band PC)

    public static int Run(string[] args)
    {
        if (args is ["--self-test"]) return SelfTest();
        var options = new Dictionary<string, string>();
        for (var i = 0; i < args.Length; i += 2)
            if (i + 1 >= args.Length || args[i] is not ("--echo" or "--to" or "--room" or "--rate" or "--seconds" or "--out")
                || !options.TryAdd(args[i], args[i + 1]))
                throw new ProbeError(Usage);

        if (options.TryGetValue("--echo", out var listen) && options.Count == 1)
        {
            using var server = Server(Endpoint(listen));
            Console.WriteLine($"echo: UDP {server.LocalEndPoint}");
            Echo(server);
        }
        if (!options.TryGetValue("--to", out var target) || options.ContainsKey("--echo")
            || !options.TryGetValue("--room", out var room) || string.IsNullOrWhiteSpace(room))
            throw new ProbeError(Usage);

        var address = Endpoint(target);
        if (address.Address.Equals(IPAddress.Any)) throw new ProbeError(Usage);
        var rate = Number("--rate", 50, 1000);
        var seconds = Number("--seconds", 600, 3600);
        var output = options.GetValueOrDefault("--out");
        if (output is not null)
        {
            if (File.Exists(output)) throw new ProbeError($"{output} mavjud: ustidan yozilmaydi, eskisini olib qo'ying");
            using (File.Create(output + ".tmp", 1, FileOptions.DeleteOnClose)) { } // 10 daqiqadan keyin emas, oldin bilinadi
        }

        var measured = Measure(address, rate, seconds);
        if (measured.Rtt.Length == 0)
            throw new ProbeError($"server javob bermadi: {measured.Sent} paketga 0 javob (manzil, port yoki firewall?)");

        var lost = measured.Sent - measured.Rtt.Length;
        var loss = 100.0 * lost / measured.Sent;
        var p95 = Micro(Percentile(measured.Rtt, 0.95));
        var report = new JsonObject
        {
            ["schema"] = "netschool-netprobe/1",
            ["pc"] = Environment.MachineName,
            ["room"] = room.Trim(),
            ["target"] = target,
            ["startedAt"] = Iso(measured.Started),
            ["finishedAt"] = Iso(measured.Finished),
            ["rate"] = rate,
            ["seconds"] = seconds,
            ["sent"] = measured.Sent,
            ["received"] = measured.Rtt.Length,
            ["lost"] = lost,
            ["late"] = measured.Late,
            ["duplicates"] = measured.Duplicates,
            ["reordered"] = measured.Reordered,
            ["sendErrors"] = measured.SendErrors,
            ["rttMs"] = new JsonObject
            {
                ["min"] = Micro(measured.Rtt[0]),
                ["p50"] = Micro(Percentile(measured.Rtt, 0.50)),
                ["p95"] = p95,
                ["p99"] = Micro(Percentile(measured.Rtt, 0.99)),
                ["max"] = Micro(measured.Rtt[^1]),
            },
            ["steps"] = new JsonArray(
                new JsonObject { ["id"] = "K01", ["stat"] = "p95", ["value"] = p95, ["limit"] = 2, ["unit"] = "ms" },
                new JsonObject { ["id"] = "K07", ["stat"] = "ratio", ["value"] = loss, ["limit"] = 0.1, ["unit"] = "%" }),
        };
        using (var stream = output is null ? Console.OpenStandardOutput() : new FileStream(output, FileMode.CreateNew))
        using (var writer = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true }))
            report.WriteTo(writer);

        Console.Error.WriteLine($"yuborildi {measured.Sent}, yo'qoldi {lost} ({loss:0.####} %), kech {measured.Late}, " +
            $"tartibi buzilgan {measured.Reordered}, takror {measured.Duplicates}, RTT p95 {p95} ms");
        var bad = loss > 0.1 || p95 > 2 || measured.Reordered + measured.Duplicates > 0;
        if (bad) Console.Error.WriteLine("DIQQAT: K01/K07 chegarasidan oshdi yoki paket tartibi buzildi (kod 1)");
        else if (lost > 0) Console.Error.WriteLine($"DIQQAT: {lost} paket yo'qoldi (chegara ichida)");
        return bad ? 1 : 0;

        int Number(string name, int fallback, int max) =>
            !options.TryGetValue(name, out var text) ? fallback
            : int.TryParse(text, out var value) && value >= 1 && value <= max ? value
            : throw new ProbeError($"{name}: 1..{max} oralig'ida butun son kerak");
    }

    static double Micro(double ms) => Math.Ceiling(ms * 1000) / 1000; // yuqoriga: chegarani yaxlitlab o'tkazmaydi
    static string Iso(DateTime utc) => utc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");

    /// <summary>ceil(q*N)-o'rindagi qiymat (scripts/migration/evidence.py dagi percentile).</summary>
    static double Percentile(double[] sorted, double q) => sorted[Math.Max((int)Math.Ceiling(q * sorted.Length), 1) - 1];

    static IPEndPoint Endpoint(string value)
    {
        var colon = value.LastIndexOf(':');
        if (colon < 0 || !ushort.TryParse(value[(colon + 1)..], out var port))
            throw new ProbeError($"manzil HOST:PORT bo'lishi kerak: {value}");
        if (colon == 0) return new IPEndPoint(IPAddress.Any, port);
        var host = Dns.GetHostAddresses(value[..colon]).FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork)
            ?? throw new ProbeError($"IPv4 manzil topilmadi: {value}");
        return new IPEndPoint(host, port);
    }

    static Socket Server(IPEndPoint listen)
    {
        var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp) { ReceiveBufferSize = 4 << 20 };
        socket.Bind(listen);
        return socket;
    }

    static bool IsPacket(byte[] data, byte kind) => data.AsSpan(0, 4).SequenceEqual("NSP1"u8) && data[4] == kind;

    // `drop` va `hold` faqat self-test uchun: javobni tashlash yoki keyingisidan keyin yuborish.
    static void Echo(Socket socket, Func<uint, bool>? drop = null, Func<uint, bool>? hold = null)
    {
        var buffer = new byte[65535];
        (byte[] Packet, EndPoint To)? held = null;
        while (true)
        {
            try
            {
                EndPoint from = new IPEndPoint(IPAddress.Any, 0);
                var size = socket.ReceiveFrom(buffer, ref from);
                // Faqat so'rovga javob: javobga javob berilmaydi (halqa yo'q) va hajm kattalashmaydi.
                if (size != PacketSize || !IsPacket(buffer, Request)) continue;
                var seq = BinaryPrimitives.ReadUInt32BigEndian(buffer.AsSpan(16));
                buffer[4] = Reply;
                if (drop?.Invoke(seq) == true) continue;
                if (hold?.Invoke(seq) == true) { held = (buffer[..PacketSize], from); continue; }
                socket.SendTo(buffer.AsSpan(0, PacketSize), SocketFlags.None, from);
                if (held is { } late) { socket.SendTo(late.Packet, late.To); held = null; }
            }
            catch (SocketException error)
            {
                // Bitta mijozning xatosi serverni to'xtatmaydi. ConnectionReset: Windows'da mijoz portini yopgan.
                if (error.SocketErrorCode != SocketError.ConnectionReset) Console.Error.WriteLine($"echo: {error.SocketErrorCode}");
            }
        }
    }

    static Measurement Measure(IPEndPoint target, int rate, int seconds)
    {
        var total = rate * seconds;
        using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp)
            { ReceiveBufferSize = 1 << 20, ReceiveTimeout = 200 };
        socket.Connect(target);
        var session = RandomNumberGenerator.GetBytes(8); // eski yurishning kechikkan javobi sanalmaydi
        var sentAt = new long[total];
        var rtt = new double[total];
        var seen = new bool[total];
        Array.Fill(rtt, double.NaN);
        int late = 0, duplicates = 0, reordered = 0, sendErrors = 0, highest = -1;
        var stop = false;

        // Alohida bloklovchi oqim: vaqt javob kelgan zahoti olinadi, yuborish pauzasiga bog'liq emas.
        var receiver = new Thread(() =>
        {
            var buffer = new byte[65535];
            while (!Volatile.Read(ref stop))
            {
                int size;
                try { size = socket.Receive(buffer); }
                catch (SocketException) { continue; } // kutish muddati yoki ICMP (port yopiq): javob yo'q
                var now = Stopwatch.GetTimestamp();
                if (size != PacketSize || !IsPacket(buffer, Reply) || !buffer.AsSpan(8, 8).SequenceEqual(session)) continue;
                var seq = (int)BinaryPrimitives.ReadUInt32BigEndian(buffer.AsSpan(16));
                if ((uint)seq >= (uint)total || Volatile.Read(ref sentAt[seq]) == 0) continue;
                if (seen[seq]) { duplicates++; continue; }
                seen[seq] = true;
                if (seq < highest) reordered++; else highest = seq;
                var ms = Stopwatch.GetElapsedTime(sentAt[seq], now).TotalMilliseconds;
                if (ms > TimeoutMs) late++; else rtt[seq] = ms;
            }
        }) { IsBackground = true, Priority = ThreadPriority.AboveNormal };

        var packet = new byte[PacketSize];
        "NSP1"u8.CopyTo(packet);
        packet[4] = Request;
        session.CopyTo(packet, 8);
        var started = DateTime.UtcNow;
        var clock = Stopwatch.StartNew();
        receiver.Start();
        try
        {
            for (var seq = 0; seq < total; seq++)
            {
                var due = seq * 1000.0 / rate; // mutlaq jadval: kechikkan uyg'onish tezlikni pasaytirmaydi
                while (clock.Elapsed.TotalMilliseconds < due) Thread.Sleep(1);
                var behind = clock.Elapsed.TotalMilliseconds - due;
                if (behind > StallMs)
                    throw new ProbeError($"o'lchov uzildi: {seq}-paket {behind / 1000:F1} s kechikdi. Qayta yurgizing.");
                BinaryPrimitives.WriteUInt32BigEndian(packet.AsSpan(16), (uint)seq);
                Volatile.Write(ref sentAt[seq], Stopwatch.GetTimestamp());
                try { socket.Send(packet); }
                catch (SocketException) { sendErrors++; } // ketmagan paket ham yo'qotilgan
            }
            Thread.Sleep((int)TimeoutMs + 200);
        }
        finally
        {
            Volatile.Write(ref stop, true);
            receiver.Join();
        }
        var measured = rtt.Where(ms => !double.IsNaN(ms)).Order().ToArray();
        return new Measurement(total, measured, late, duplicates, reordered, sendErrors, started, DateTime.UtcNow);
    }

    static int SelfTest()
    {
        static void Check(bool ok, string what)
        {
            if (!ok) throw new ProbeError($"self-test yiqildi: {what}");
        }

        var list = Enumerable.Range(1, 21).Select(v => (double)v).ToArray();
        Check(Percentile(list, 0.95) == 20 && Percentile(list[..20], 0.95) == 19, "p95 = ceil(0.95 N)-o'rin");

        var scratch = Directory.CreateTempSubdirectory("netprobe-");
        try
        {
            (int Code, JsonNode? Report) Loopback(string name, int rate, int seconds, Func<uint, bool>? drop = null,
                Func<uint, bool>? hold = null)
            {
                var server = Server(new IPEndPoint(IPAddress.Loopback, 0));
                new Thread(() => Echo(server, drop, hold)) { IsBackground = true }.Start();
                var file = Path.Combine(scratch.FullName, name + ".json");
                int code;
                try
                {
                    code = Run(["--to", server.LocalEndPoint!.ToString()!, "--room", "self", "--rate", $"{rate}",
                        "--seconds", $"{seconds}", "--out", file]);
                }
                catch (ProbeError) { code = 2; }
                return (code, File.Exists(file) ? JsonNode.Parse(File.ReadAllText(file)) : null);
            }

            var lossy = Loopback("lossy", 500, 2, drop: seq => seq % 100 == 99);
            Check(lossy.Report is not null, "o'lchov fayli yozilmadi");
            var steps = lossy.Report!["steps"]!.AsArray();
            Check((int)lossy.Report["sent"]! == 1000 && Math.Abs((double)steps[1]!["value"]! - 1) <= 0.1,
                "har 100-paket tashlanganda yo'qotish 1 % ± 0,1");
            Check((double)steps[0]!["value"]! > 0, "RTT p95 > 0");
            Check(lossy.Code == 1 && (int)lossy.Report["reordered"]! == 0, "0.1 % dan oshgan yo'qotish kod 1 beradi");

            var swapped = Loopback("swapped", 500, 1, hold: seq => seq % 100 == 50);
            Check(swapped.Code == 1 && (int)swapped.Report!["reordered"]! == 5 && (int)swapped.Report["lost"]! == 0,
                "tartibi buzilgan paketlar sanaladi va kod 1 beradi");

            var silent = Loopback("silent", 100, 1, drop: _ => true);
            Check(silent.Code == 2 && silent.Report is null, "javob bermagan server: kod 2, fayl yo'q");

            var again = Loopback("lossy", 100, 1);
            Check(again.Code == 2 && (int)again.Report!["sent"]! == 1000, "mavjud fayl ustidan yozilmaydi");
        }
        finally { scratch.Delete(recursive: true); }

        Console.WriteLine("self-test: o'tdi");
        return 0;
    }
}
