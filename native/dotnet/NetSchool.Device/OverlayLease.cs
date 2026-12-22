using System.Numerics;
using System.Text.RegularExpressions;

namespace NetSchool.Device;

public sealed record OverlayView(bool Locked, string? Message, Guid? LessonId);

// Yumshoq overlay holati (spec §10), Companion `overlay.ts`: ijara tugasa yoki dars tugasa o'zi tushadi, faqat yangiroq
// `sequence` holatni o'zgartiradi, reboot'dan keyin eskirgan lock qaytmaydi. Ijara ikki soat bilan o'lchanadi: monoton
// (jarayon ichida) va OS uptime (restart va uyqudan keyin ham); qaysi biri oldin tugasa overlay tushadi. Devor soatiga
// bog'lanmaydi, shuning uchun OS soatini surib ijarani uzaytirib bo'lmaydi.
// Ko'p oqimdan xavfsiz. `onChange` ichki qulfsiz chaqiriladi (undan agentga qaytish mumkin) va doim joriy ko'rinishni beradi.
public sealed partial class OverlayLease(IClock clock, string statePath, Action<OverlayView> onChange, Action<string>? log = null)
{
    // Buyruq bilan kelgan lock ham heartbeat ijarasi qadar turadi (hub OVERLAY_LEASE_MS = 120 s).
    public const long DefaultLeaseMs = 120_000;
    // Bir boot ekanini aniqlashda devor soati aniqligi.
    public const long BootToleranceMs = 2_000;
    public const long MaxRestoreMs = 600_000;
    private static readonly BigInteger NoSequence = BigInteger.MinusOne;

    private sealed record State(bool Locked, string? Message, Guid? LessonId, BigInteger Sequence, long DeadlineMs, long DeadlineUptimeMs);

    private static readonly State Idle = new(false, null, null, NoSequence, 0, 0);

    private readonly Lock _gate = new();
    private readonly Lock _notify = new();
    private State _state = Idle;
    private OverlayView _delivered = new(false, null, null);

    public OverlayView View
    {
        get { lock (_gate) return ViewOf(_state); }
    }

    // Ijaradan qolgan vaqt (lock yo'q bo'lsa 0): holat oynasi hisoblagichi uchun.
    public long RemainingMs
    {
        get
        {
            lock (_gate)
                return _state.Locked ? Math.Max(0, Math.Min(_state.DeadlineMs - clock.MonotonicMs, _state.DeadlineUptimeMs - clock.UptimeMs)) : 0;
        }
    }

    // Server qiymati: butun son qatori yoki null (hali holat yo'q → -1). Boshqa narsa noma'lum: `null` qaytadi va e'tiborsiz qoldiriladi.
    // Faqat ASCII raqamlar: .NET `\d` Unicode raqamlarni ham qabul qiladi, `$` esa oxirgi `\n` oldidan mos keladi.
    public static BigInteger? ParseSequence(string? value)
    {
        if (value == null) return NoSequence;
        return SequenceShape().IsMatch(value) ? BigInteger.Parse(value, System.Globalization.CultureInfo.InvariantCulture) : null;
    }

    [GeneratedRegex(@"\A[0-9]{1,30}\z")]
    private static partial Regex SequenceShape();

    // Ishga tushganda: saqlangan lock faqat shu boot ichida va ijara tugamagan bo'lsa tiklanadi.
    public void Restore()
    {
        lock (_gate)
        {
            OverlayFile? saved;
            try { saved = JsonFile.Read(statePath, DeviceJson.Default.OverlayFile); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // O'qib bo'lmadi: xavfsiz tomon (lock tiklanmaydi), sabab kodi jurnalga (fayl mazmuni emas).
                Log($"overlay state unreadable ({e.GetType().Name})");
                return;
            }
            if (saved == null) return;
            var sameBoot = Math.Abs(saved.BootTimeMs - clock.BootWallMs) <= BootToleranceMs;
            // Buzilgan/qalbaki fayl ijarani uzaytira olmasin: heartbeat ijarasi 120 s, hech qachon `MaxRestoreMs` dan ko'p tiklanmaydi.
            var remaining = Math.Min(saved.DeadlineUptimeMs - clock.UptimeMs, MaxRestoreMs);
            if (!saved.Locked || !sameBoot || remaining <= 0)
            {
                Persist(Idle);
                return;
            }
            Commit(new State(true, saved.Message, saved.LessonId, ParseSequence(saved.Sequence) ?? NoSequence,
                clock.MonotonicMs + remaining, clock.UptimeMs + remaining));
        }
        Notify();
    }

    public void ApplyHeartbeat(HeartbeatLesson? lesson)
    {
        lock (_gate)
        {
            if (lesson == null)
            {
                // Dars tugadi (yoki qurilma darsda emas): overlay darhol tushadi, sequence ham unutiladi.
                Commit(Idle);
            }
            else if (ParseSequence(lesson.Overlay.Sequence) is { } sequence)
            {
                var current = lesson.Id == _state.LessonId ? _state : Idle with { LessonId = lesson.Id };
                // Eskiroq sequence holatni ham, ijarani ham o'zgartirmaydi (yangi lock/unlock allaqachon qo'llangan).
                if (sequence < current.Sequence)
                {
                    if (!ReferenceEquals(current, _state)) Commit(current);
                }
                else
                {
                    var locked = lesson.Overlay.Locked;
                    var (deadline, deadlineUptime) = locked ? Deadlines(lesson.Overlay.LeaseSeconds * 1000L) : (0, 0);
                    // Xabar buyruq bilan keladi; heartbeat shu lock'ni yangilasa saqlanadi, yangi lock bo'lsa noma'lum.
                    Commit(new State(locked, locked && sequence == current.Sequence ? current.Message : null, lesson.Id, sequence, deadline, deadlineUptime));
                }
            }
        }
        Notify();
    }

    // `false`: eskirgan (qurilma allaqachon yangiroq holatda); chaqiruvchi buni ham muvaffaqiyat deb hisoblaydi.
    public bool ApplyCommand(string type, string sequence, Guid lessonId, string? message)
    {
        bool applied;
        lock (_gate)
        {
            if (ParseSequence(sequence) is not { } number || number < _state.Sequence) return false;
            var locked = type == "overlay.lock";
            var (deadline, deadlineUptime) = locked ? Deadlines(DefaultLeaseMs) : (0, 0);
            Commit(new State(locked, locked && !string.IsNullOrEmpty(message) ? message : null, lessonId, number, deadline, deadlineUptime));
            applied = true;
        }
        Notify();
        return applied;
    }

    // Har 1 s: ijarasi tugagan lock tushadi. Sequence saqlanadi: hub lock'ni tasdiqlasa heartbeat uni qaytaradi.
    public void Tick()
    {
        lock (_gate)
        {
            var s = _state;
            if (!s.Locked) return;
            if (clock.MonotonicMs < s.DeadlineMs && clock.UptimeMs < s.DeadlineUptimeMs) return;
            Commit(s with { Locked = false, Message = null, DeadlineMs = 0, DeadlineUptimeMs = 0 });
        }
        Notify();
    }

    private (long, long) Deadlines(long leaseMs) => (clock.MonotonicMs + leaseMs, clock.UptimeMs + leaseMs);

    private static OverlayView ViewOf(State s) => new(s.Locked, s.Message, s.LessonId);

    private void Commit(State next)
    {
        _state = next;
        Persist(next);
    }

    // Faqat lock saqlanadi: ochiq holatda fayl yo'q (qayta ishga tushgandan keyin qulf o'zi paydo bo'lmasin).
    // shortcut: yozish xatosi jim yutiladi (lock saqlanmasa qayta ishga tushganda tushadi, ya'ni xavfsiz tomonga); xato jurnali Task 3 da.
    private void Persist(State s)
    {
        try
        {
            if (s is { Locked: true, LessonId: { } lesson })
                JsonFile.Write(statePath, new OverlayFile
                {
                    LessonId = lesson,
                    Locked = true,
                    Sequence = s.Sequence == NoSequence ? null : s.Sequence.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    Message = s.Message,
                    BootTimeMs = clock.BootWallMs,
                    DeadlineUptimeMs = s.DeadlineUptimeMs,
                }, DeviceJson.Default.OverlayFile);
            else File.Delete(statePath);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    private void Log(string message)
    {
        try { log?.Invoke(message); }
        catch (Exception) { }
    }

    // Ko'rinish o'zgargan bo'lsa bir marta xabar beradi; oqimlar o'rtasida tartib buzilmasligi uchun doim joriy holat olinadi.
    private void Notify()
    {
        lock (_notify)
        {
            var now = View;
            if (now == _delivered) return;
            _delivered = now;
            // UI xatosi ijara holatini buzmasin: ijara tugashi UI'ga bog'liq emas.
            try { onChange(now); }
            catch (Exception) { }
        }
    }
}
