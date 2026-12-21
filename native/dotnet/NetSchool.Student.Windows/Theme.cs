using NetSchool.Device;

namespace NetSchool.Student.Windows;

// Companion `styles.css` ranglari. Oynalarda matn hech qachon HTML emas: hamma yorliq `UseMnemonic=false`
// (hubdan kelgan "&" belgisi pastki chiziqqa aylanmasin).
internal static class Theme
{
    internal static readonly Color Back = Color.FromArgb(0x14, 0x18, 0x1f);
    internal static readonly Color Fore = Color.FromArgb(0xe8, 0xed, 0xf5);
    internal static readonly Color Muted = Color.FromArgb(0x9a, 0xa7, 0xb8);
    internal static readonly Color ButtonBack = Color.FromArgb(0x1f, 0x27, 0x35);
    internal static readonly Color Border = Color.FromArgb(0x3a, 0x46, 0x58);
    internal static readonly Color Primary = Color.FromArgb(0x2f, 0x6f, 0xeb);
    internal static readonly Color Online = Color.FromArgb(0x3f, 0xb9, 0x50);
    internal static readonly Color Warn = Color.FromArgb(0xd2, 0x99, 0x22);
    internal static readonly Color Bad = Color.FromArgb(0xf8, 0x51, 0x49);

    // Tizim UI shrifti (Windows'da Segoe UI; shrift nomi qattiq yozilmaydi). Har holat uchun bitta nusxa: GDI dastaklari oqib ketmasin.
    private static readonly Dictionary<(float, bool), Font> Fonts = [];

    private static Font FontFor(float size, bool bold)
    {
        if (!Fonts.TryGetValue((size, bold), out var font))
            Fonts[(size, bold)] = font = new Font(SystemFonts.MessageBoxFont?.FontFamily ?? SystemFonts.DefaultFont.FontFamily, size, bold ? FontStyle.Bold : FontStyle.Regular);
        return font;
    }

    internal static Label Label(string text, bool muted = false, float size = 9f, bool bold = false) => new()
    {
        Text = text,
        AutoSize = true,
        UseMnemonic = false,
        ForeColor = muted ? Muted : Fore,
        BackColor = Back,
        Font = FontFor(size, bold),
        Margin = new Padding(0, 3, 0, 3),
    };

    internal static Button PushButton(string text, bool primary = false) => new()
    {
        Text = text,
        AutoSize = true,
        UseMnemonic = false,
        FlatStyle = FlatStyle.Flat,
        ForeColor = Fore,
        BackColor = primary ? Primary : ButtonBack,
        Padding = new Padding(10, 4, 10, 4),
        Margin = new Padding(0, 6, 0, 6),
        FlatAppearance = { BorderColor = primary ? Primary : Border },
        UseVisualStyleBackColor = false,
    };

    internal static Color Dot(HubState hub) => hub switch
    {
        HubState.Online => Online,
        HubState.TlsError or HubState.Rejected => Bad,
        _ => Warn,
    };
}
