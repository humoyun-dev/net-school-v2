using Avalonia;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Themes.Fluent;

namespace NetSchool.Student.Unix;

internal sealed class StudentApp : Application
{
    [STAThread]
    public static void Main() =>
        AppBuilder.Configure<StudentApp>().UsePlatformDetect().StartWithClassicDesktopLifetime([]);

    public override void Initialize() => Styles.Add(new FluentTheme());

    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is IClassicDesktopStyleApplicationLifetime desktop)
            desktop.MainWindow = new StudentWindow(InstalledHelper.InstalledPath);
        base.OnFrameworkInitializationCompleted();
    }
}
