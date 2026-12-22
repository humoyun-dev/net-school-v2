namespace NetSchool.Student.Windows;

// "Ekraningiz sinfga ko'rsatilmoqda" belgisi (ADR 0020): o'quvchidan rozilik so'ralmaydi, shuning uchun u parol terayotganini butun sinf
// ko'rayotganidan bexabar qolmasligi kerak. Yuqori o'ng burchakda, "yozib olinmoqda" belgisining ostida (ikkalasi bir-birini yopmasin),
// eng ustda, fokus olmaydi. Chizilishi `RenderConfirm` bilan tasdiqlanadi va
// shundan keyingina ekran olinadi; yo'qolsa uzatish darhol to'xtaydi. Oyna `RecordingIndicator` bilan bitta (bir xil qoidalar), faqat matn boshqa
// va u `WS_EX_TRANSPARENT` + qatlamli oyna: sichqoncha boshqa jarayon oynalariga ham o'tadi (`WM_NCHITTEST = HTTRANSPARENT` faqat shu ipdagi
// oynalarga o'tkazadi, shuning uchun u yetarli emas).
internal sealed class PresentIndicator : RecordingIndicator
{
    private const int WsExTransparent = 0x20;

    internal PresentIndicator(Strings strings, Rectangle? area = null) : base(strings, area, "showPresenting")
    {
        // Qatlamli oyna: Opacity WinForms'ga `SetLayeredWindowAttributes` ni chaqirtiradi (qatlamli oyna usiz ko'rinmaydi).
        Opacity = 0.99;
        Top += Height;
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var p = base.CreateParams;
            p.ExStyle |= WsExTransparent;
            return p;
        }
    }
}
