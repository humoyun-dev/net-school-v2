using System.Diagnostics;

namespace NetSchool.Device;

// Soatlar alohida port: overlay ijarasi va sinovlar vaqtni boshqara olishi uchun (Companion `core/clock.ts`).
public interface IClock
{
    // Qayta yuklashdan va soat o'zgarishidan mustaqil, faqat oldinga.
    long MonotonicMs { get; }
    // Tizim ishga tushganidan beri (reboot belgisi).
    long UptimeMs { get; }
    long WallMs { get; }
    long BootWallMs => WallMs - UptimeMs;
}

public sealed class DeviceClock : IClock
{
    public long MonotonicMs => (long)(Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency);
    public long UptimeMs => Environment.TickCount64;
    public long WallMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    public long BootWallMs => WallMs - UptimeMs;
}
