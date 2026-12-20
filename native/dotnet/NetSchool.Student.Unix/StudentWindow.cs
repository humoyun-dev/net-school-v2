using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;

namespace NetSchool.Student.Unix;

internal sealed class StudentWindow : Window
{
    private readonly TextBlock version = Label("Tekshirilmoqda…");
    private readonly TextBlock service = Label("Xizmatning ishlashi — tekshirilmoqda…");
    private readonly TextBlock configuration = Label("Hub sozlamasi — tekshirilmoqda…");
    private readonly TextBlock connection = Label("Hubga ulanish — tekshirilmoqda…");
    private readonly string? helperPath;
    private readonly TimeSpan refreshInterval;
    private CancellationTokenSource? lifetime;
    internal Task Updates { get; private set; } = Task.CompletedTask;

    internal StudentWindow(string? helperPath, TimeSpan? refreshInterval = null)
    {
        this.helperPath = helperPath;
        this.refreshInterval = refreshInterval ?? TimeSpan.FromSeconds(30);
        Title = "NetSchool · Talaba";
        Width = 420;
        SizeToContent = SizeToContent.Height;
        Content = new StackPanel
        {
            Margin = new Thickness(24), Spacing = 10,
            Children =
            {
                new TextBlock { Text = "Mahalliy Go helper", FontSize = 22, FontWeight = FontWeight.SemiBold },
                version, service, new Separator { Margin = new Thickness(0, 6) }, configuration, connection
            }
        };
        Opened += (_, _) =>
        {
            if (lifetime != null) return;
            lifetime = new();
            Updates = ObserveAsync(lifetime.Token);
        };
        Closed += (_, _) =>
        {
            lifetime?.Cancel();
            lifetime?.Dispose();
            lifetime = null;
        };
    }

    private static TextBlock Label(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap };

    private async Task ObserveAsync(CancellationToken token)
    {
        try { await Task.WhenAll(ReadVersionAsync(token), ReadServiceAsync(token), RefreshHubAsync(token)); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private async Task ReadVersionAsync(CancellationToken token)
    {
        var text = await InstalledHelper.ReadVersionAsync(helperPath, token);
        if (!token.IsCancellationRequested) version.Text = text;
    }

    private async Task ReadServiceAsync(CancellationToken token)
    {
        var text = await ServiceStatus.ReadAsync(token);
        if (!token.IsCancellationRequested) service.Text = $"Xizmatning ishlashi — {text}";
    }

    private async Task RefreshHubAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            var status = await InstalledHelper.ReadHubStatusAsync(helperPath, token);
            token.ThrowIfCancellationRequested();
            configuration.Text = $"Hub sozlamasi — {status.Configuration}";
            connection.Text = $"Hubga ulanish — {status.Connection}";
            await Task.Delay(refreshInterval, token);
        }
    }
}
