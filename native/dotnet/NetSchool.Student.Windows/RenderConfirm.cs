using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

// "Xabar ko'rindi" tasdig'i (Companion `message-presentation.ts`): matnli yorliqning birinchi `Paint` hodisasi tugaydi,
// compositor ikki marta `DwmFlush` bilan yangilanadi, so'ng oyna haqiqatan ko'rinib turgani (yopilmagan, kichraytirilmagan,
// ekranga sig'adi) tekshiriladi. Muddat (10 s yoki TTL), oyna yopilishi yoki bekor qilish `false` beradi.
// UI oqimidan chaqiriladi; kutish oynani bloklamaydi.
internal static class RenderConfirm
{
    internal static readonly TimeSpan MaxWait = TimeSpan.FromSeconds(10);

    // Compositor yangilanishini kutish. Sinov ko'rinishdan oldingi oraliqda oynani yopishi/kichraytirishi uchun almashtiriladi.
    internal static Func<CancellationToken, Task> Flush { get; set; } = FlushCompositorAsync;

    internal static async Task<bool> WaitAsync(Form window, Control text, TimeSpan timeout, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout < MaxWait ? timeout : MaxWait);
        var painted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Davomi UI navbatiga qo'yiladi: joriy WM_PAINT to'liq tugagach ishlaydi.
        void OnPaint(object? sender, PaintEventArgs e) => painted.TrySetResult();
        void OnClosed(object? sender, FormClosedEventArgs e) => painted.TrySetCanceled();
        text.Paint += OnPaint;
        window.FormClosed += OnClosed;
        try
        {
            if (window.IsDisposed) return false;
            // Birinchi chizish allaqachon bo'lgan bo'lishi mumkin emas (oyna endi ko'rsatilgan), lekin so'rov uni kafolatlaydi.
            text.Invalidate();
            await painted.Task.WaitAsync(deadline.Token);
            await Flush(deadline.Token);
            deadline.Token.ThrowIfCancellationRequested();
            return IsShown(window);
        }
        catch (OperationCanceledException)
        {
            return false;
        }
        finally
        {
            text.Paint -= OnPaint;
            window.FormClosed -= OnClosed;
        }
    }

    internal static bool IsShown(Form window) =>
        !window.IsDisposed && window.IsHandleCreated && window.Visible && window.WindowState != FormWindowState.Minimized &&
        IsWindowVisible(window.Handle) && !IsIconic(window.Handle) &&
        Screen.AllScreens.Any(screen => screen.Bounds.IntersectsWith(window.Bounds));

    private static async Task FlushCompositorAsync(CancellationToken ct)
    {
        // DwmFlush compositor kadrini kutadi: UI oqimini bloklamaslik uchun pool'da. Kompozitsiya o'chiq bo'lsa
        // (xato kodi yoki DLL yo'q) bir kadr (16 ms) kutiladi.
        for (var i = 0; i < 2; i++)
            await Task.Run(() =>
            {
                try
                {
                    if (DwmFlush() != 0) Thread.Sleep(16);
                }
                catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException)
                {
                    Thread.Sleep(16);
                }
            }, ct);
    }

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmFlush();

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint window);

    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(nint window);
}
