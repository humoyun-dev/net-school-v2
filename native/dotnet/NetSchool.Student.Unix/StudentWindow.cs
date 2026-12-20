using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;

namespace NetSchool.Student.Unix;

internal sealed class StudentWindow : Window
{
    internal StudentWindow(string? helperPath)
    {
        Title = "NetSchool · Talaba";
        Width = 420;
        SizeToContent = SizeToContent.Height;
        var version = new TextBlock { Text = "Tekshirilmoqda…", TextWrapping = TextWrapping.Wrap };
        var service = new TextBlock { Text = "Xizmatning ishlashi — tekshirilmoqda…", TextWrapping = TextWrapping.Wrap };
        Content = new StackPanel
        {
            Margin = new Thickness(24), Spacing = 10,
            Children =
            {
                new TextBlock { Text = "Mahalliy Go helper", FontSize = 22, FontWeight = FontWeight.SemiBold },
                version,
                service,
                new Separator { Margin = new Thickness(0, 6) },
                new TextBlock { Text = "Hub sozlamasi — noma’lum" },
                new TextBlock { Text = "Hubga ulanish — noma’lum" }
            }
        };
        Opened += async (_, _) => version.Text = await HelperVersion.ReadAsync(helperPath);
        Opened += async (_, _) => service.Text = $"Xizmatning ishlashi — {await ServiceStatus.ReadAsync()}";
    }
}
