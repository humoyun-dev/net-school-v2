using Avalonia;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using NetSchool.Student.Unix;

if (args is ["--helper-io", var helperPath, var expectedVersion])
{
    if (!Path.IsPathFullyQualified(helperPath))
        throw new ArgumentException("Sinov helper’ining to‘liq yo‘lini bering.");
    var result = await HelperVersion.ReadAsync(helperPath);
    if (result != $"Versiya {expectedVersion}")
        throw new InvalidOperationException($"Helper javobi kutilgan versiyaga mos kelmadi: {result}");
    Console.WriteLine(result);
    return;
}

if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("Sinov Linux Xvfb uchun.");
if (args.Length != 2 || !Path.IsPathFullyQualified(args[0]))
    throw new ArgumentException("Sinov helper’ining to‘liq yo‘li va kutilgan versiyani bering.");

AppBuilder.Configure<StudentApp>().UsePlatformDetect().SetupWithoutStarting();
var temp = Directory.CreateTempSubdirectory();
try
{
    CheckWindow(args[0], $"Versiya {args[1]}");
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

static void CheckWindow(string path, string expected)
{
    var window = new StudentWindow(path);
    using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    var matched = false;
    var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(25) };
    timer.Tick += (_, _) =>
    {
        var labels = window.GetVisualDescendants().OfType<TextBlock>().Select(t => t.Text).ToArray();
        matched = window.IsVisible && labels.Contains(expected)
            && labels.Contains("Xizmatning ishlashi — noma’lum")
            && labels.Contains("Hub sozlamasi — noma’lum") && labels.Contains("Hubga ulanish — noma’lum");
        if (matched) stop.Cancel();
    };
    window.Show();
    timer.Start();
    try { Dispatcher.UIThread.MainLoop(stop.Token); }
    finally { timer.Stop(); window.Close(); }
    if (!matched) throw new InvalidOperationException($"Oynada kutilgan holat topilmadi: {expected}");
}
