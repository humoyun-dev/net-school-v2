#:property PublishAot=false

using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;

const int fullSamples = 15 * 60;
const long ramLimitBytes = 80_000_000;

if (args is ["--self-test"])
{
    double[] values = Enumerable.Range(1, 20).Reverse().Select(i => (double)i).ToArray();
    if (Percentile95(values) != 19 || Percentile95([0]) != 0 || CpuPercent(0.25, 1, 4) != 6.25)
        throw new InvalidOperationException("p95 yoki CPU hisobi xato.");
    return 0;
}

if (args.Length is < 2 or > 3 ||
    !int.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out var pid) || pid <= 0 ||
    args[1] is not ("self-contained" or "native-aot") || (args.Length == 3 && args[2] != "--smoke"))
{
    Console.Error.WriteLine("ServiceIdle <PID> <self-contained|native-aot> [--smoke]");
    return 2;
}

bool smoke = args.Length == 3;
if (!smoke && !OperatingSystem.IsWindows())
{
    Console.Error.WriteLine("B03 to‘liq o‘lchovi Windows xizmatida bajariladi.");
    return 2;
}

try
{
    using var process = Process.GetProcessById(pid);
    var processName = process.ProcessName;
    var startTime = process.StartTime.ToUniversalTime();
    if (!smoke && (process.SessionId != 0 || !string.Equals(processName, "NetSchool.Service", StringComparison.OrdinalIgnoreCase)))
        throw new InvalidOperationException("PID Windows xizmatlar sessiyasidagi NetSchool.Service ga mos kelmadi.");

    int processors = LogicalProcessorCount();
    var startedAt = DateTimeOffset.UtcNow;
    var samples = new Sample[smoke ? 5 : fullSamples];
    var previousCpu = process.TotalProcessorTime;
    var previousTick = Stopwatch.GetTimestamp();
    for (int i = 0; i < samples.Length; i++)
    {
        await Task.Delay(TimeSpan.FromSeconds(1));
        process.Refresh();
        if (process.HasExited || process.StartTime.ToUniversalTime() != startTime)
            throw new InvalidOperationException("O‘lchov tugashidan oldin jarayon yopildi yoki almashdi.");
        var cpu = process.TotalProcessorTime;
        long tick = Stopwatch.GetTimestamp();
        double interval = Stopwatch.GetElapsedTime(previousTick, tick).TotalSeconds;
        long memory = process.WorkingSet64;
        if (cpu < previousCpu || interval <= 0 || memory <= 0)
            throw new InvalidOperationException("Jarayon hisoblagichidan yaroqli o‘lchov olinmadi.");
        samples[i] = new(interval, CpuPercent((cpu - previousCpu).TotalSeconds, interval, processors), memory);
        previousCpu = cpu;
        previousTick = tick;
    }

    long peakWorkingSetBytes = process.PeakWorkingSet64;
    // Windows jarayonning butun umridagi xotira cho‘qqisini ham qaytaradi.
    long maxRam = Math.Max(peakWorkingSetBytes, samples.Max(s => s.WorkingSetBytes));
    double cpuP95 = Percentile95(samples.Select(s => s.MachineCpuPercent).ToArray());
    bool? withinLimits = smoke ? null : cpuP95 <= 1 && maxRam <= ramLimitBytes;
    var result = new {
        profile = args[1], smoke, startedAt, processName, processStartUtc = startTime,
        os = RuntimeInformation.OSDescription, architecture = RuntimeInformation.OSArchitecture.ToString(),
        logicalProcessors = processors, sampleCount = samples.Length, elapsedSeconds = samples.Sum(s => s.IntervalSeconds),
        cpuP95MachinePercent = cpuP95, cpuP95OneCorePercent = cpuP95 * processors,
        peakWorkingSetBytes, maxSampleWorkingSetBytes = samples.Max(s => s.WorkingSetBytes),
        ramLimitBytes, cpuLimitMachinePercent = 1, withinLimits, samples
    };
    Console.WriteLine(JsonSerializer.Serialize(result, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
    return withinLimits == false ? 1 : 0;
}
catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception or IOException)
{
    Console.Error.WriteLine($"O‘lchov yakunlanmadi. {ex.Message}");
    return 2;
}

static int LogicalProcessorCount()
{
    if (!OperatingSystem.IsWindows()) return Environment.ProcessorCount;

    const ushort allProcessorGroups = ushort.MaxValue;
    uint count = GetActiveProcessorCount(allProcessorGroups);
    if (count == 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
    return checked((int)count);
}

[DllImport("kernel32.dll", EntryPoint = "GetActiveProcessorCount", ExactSpelling = true, SetLastError = true)]
static extern uint GetActiveProcessorCount(ushort groupNumber);

static double CpuPercent(double processorSeconds, double intervalSeconds, int processors) =>
    100 * processorSeconds / intervalSeconds / processors;

static double Percentile95(double[] values)
{
    Array.Sort(values);
    return values[(int)Math.Ceiling(values.Length * 0.95) - 1];
}

record Sample(double IntervalSeconds, double MachineCpuPercent, long WorkingSetBytes);
