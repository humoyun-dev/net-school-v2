using Avalonia;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using NetSchool.Student.Unix;

if (args is ["--helper-io", var helperPath, var expectedVersion])
{
    if (!Path.IsPathFullyQualified(helperPath))
        throw new ArgumentException("Sinov helper’ining to‘liq yo‘lini bering.");
    var result = await InstalledHelper.ReadVersionAsync(helperPath);
    if (result != $"Versiya {expectedVersion}")
        throw new InvalidOperationException($"Helper javobi kutilgan versiyaga mos kelmadi: {result}");
    Console.WriteLine(result);
    return;
}

if (OperatingSystem.IsWindows())
    throw new PlatformNotSupportedException("Sinov X11 yoki macOS grafik sessiyasini talab qiladi.");
if (args is ["--portable"])
{
    await ServiceStatusChecks.RunAsync();
    await HubStatusChecks.RunAsync();
    return;
}
if (args is ["--hub-window"] or ["--installed-hub-window", _])
{
    AppBuilder.Configure<StudentApp>().UsePlatformDetect().SetupWithoutStarting();
    if (args.Length == 1) HubWindowChecks.RunTransitions();
    else HubWindowChecks.RunInstalled(args[1]);
    return;
}
if (args.Length is not (2 or 3) || !Path.IsPathFullyQualified(args[0]))
    throw new ArgumentException("Helper yo‘li, kutilgan versiya va ixtiyoriy xizmat holatini bering.");
string? expectedState = args.Length == 3 ? args[2] : null;

// Aqua boshlang‘ich oqimda ochilishi kerak; jarayon sinovlari UI dispatcher o‘rnatilishidan oldin tugaydi.
ServiceStatusChecks.RunAsync().GetAwaiter().GetResult();
AppBuilder.Configure<StudentApp>().UsePlatformDetect().SetupWithoutStarting();
var temp = Directory.CreateTempSubdirectory();
try
{
    CheckWindow(args[0], $"Versiya {args[1]}", anyHubState: true);
    var path = Path.Combine(temp.FullName, "netschool-helper");
    CheckWindow(path, "Belgilangan joyda helper topilmadi.");
    File.WriteAllText(path, "");
    CheckWindow(path, "Helper fayli topildi, versiyasini o‘qib bo‘lmadi.");
    File.WriteAllText(path, "#!/bin/sh\nprintf 'birinchi\\nikkinchi\\n'\n");
    File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    CheckWindow(path, "Helper versiyasining formati noma’lum.");
    File.WriteAllText(path, "#!/bin/sh\nexec /bin/sleep 30\n");
    CheckWindow(path, "Helper belgilangan vaqtda javob bermadi.");
    Console.WriteLine("Oynada helper versiyasi va to‘rtta xato holati tekshirildi.");
}
finally { temp.Delete(true); }

void CheckWindow(string path, string expected, bool anyHubState = false)
{
    var window = new StudentWindow(path);
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    var matched = false;
    var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(25) };
    timer.Tick += (_, _) =>
    {
        var labels = window.GetVisualDescendants().OfType<TextBlock>().Select(t => t.Text).ToArray();
        const string prefix = "Xizmatning ishlashi — ";
        var label = labels.FirstOrDefault(text => text?.StartsWith(prefix, StringComparison.Ordinal) == true);
        var state = label?[prefix.Length..];
        var ready = state is "faol" or "faol emas" or "topilmadi" or "noma’lum"
            or "o‘qishga ruxsat yo‘q" or "xizmat boshqaruvchisi mavjud emas";
        var handle = window.TryGetPlatformHandle();
        matched = handle != null && handle.Handle != IntPtr.Zero && window.IsVisible && labels.Contains(expected)
            && ready && (expectedState == null || state == expectedState)
            && (anyHubState ? HubStatusChecks.States.Any(s => HubWindowChecks.Shows(window, s.Status))
                : HubWindowChecks.Shows(window, HubStatus.Unknown));
        if (matched)
        {
            Console.WriteLine($"{handle!.HandleDescriptor} · {expected} · {label}");
            stop.Cancel();
        }
    };
    window.Show();
    timer.Start();
    try { Dispatcher.UIThread.MainLoop(stop.Token); }
    finally { timer.Stop(); window.Close(); }
    if (!matched) throw new InvalidOperationException($"Oynada kutilgan holat topilmadi: {expected}");
}
