using System.Windows;

namespace NetSchool.Teacher;

public partial class App : Application
{
    private SingleInstance? instance;
    private readonly CancellationTokenSource stop = new();

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        instance = SingleInstance.Acquire(SingleInstance.TeacherName);
        if (!instance.IsFirst)
        {
            // Mavjud oyna oldinga chiqadi. Xabar yetmasa ham ikkinchi nusxa ochilmaydi.
            try { SingleInstance.SignalFirstAsync(SingleInstance.TeacherName, TimeSpan.FromSeconds(3)).GetAwaiter().GetResult(); }
            catch (Exception) { }
            Shutdown();
            return;
        }
        var window = new MainWindow();
        MainWindow = window;
        window.Show();
        _ = instance.ListenAsync(() => Dispatcher.InvokeAsync(window.BringForward), stop.Token)
            .ContinueWith(_ => { }, TaskScheduler.Default);
    }

    protected override void OnExit(ExitEventArgs e)
    {
        stop.Cancel();
        instance?.Dispose();
        base.OnExit(e);
    }
}
