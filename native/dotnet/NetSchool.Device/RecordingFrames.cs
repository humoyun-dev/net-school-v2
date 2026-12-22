namespace NetSchool.Device;

// Yozuv kadri o'lchami. B02 H.264 kodlovchisi faqat ikki profilni qabul qiladi (1280x720/15 va 1920x1080/30, o'rtacha bit tezligi 3 va 6 Mbit/s);
// hubning `fps`, `maxWidth` va `bitrateKbps` yo'riqnomasi shunga moslanadi: `fps` olish tezligi, `maxWidth` profil tanlovi, bit tezligi
// kodlovchining o'zida (E02 gacha o'zgarmaydi). Kodlovchi kadrlarni o'z nominal tezligida vaqtlaydi, MP4 esa haqiqiy olish vaqtini oladi
// (`Mp4SegmentWriter`), shuning uchun video tezligi buzilmaydi.
public sealed record RecordingProfile(int Width, int Height, int NominalFps)
{
    public static readonly RecordingProfile P720 = new(1280, 720, 15);
    public static readonly RecordingProfile P1080 = new(1920, 1080, 30);

    // Eng ko'pi `min(maxWidth, ekran eni)` ga yetadigan profil: ekran 1920 dan kichik bo'lsa 1080p ga kattalashtirilmaydi.
    public static RecordingProfile Choose(int maxWidth, int screenWidth) => Math.Min(maxWidth, screenWidth) >= P1080.Width ? P1080 : P720;

    // Ekran nisbati saqlanib profil qutisiga sig'adi (16:10 va 4:3 da qora hoshiya; kodlovchi faqat shu o'lchamlarni qabul qilgani uchun kichik ekran kattalashtiriladi), markazda, juft koordinatalar.
    public (int X, int Y, int Width, int Height) Fit(int screenWidth, int screenHeight)
    {
        var scale = Math.Min(Width / (double)screenWidth, Height / (double)screenHeight);
        var width = Math.Clamp((int)Math.Round(screenWidth * scale) & ~1, 2, Width);
        var height = Math.Clamp((int)Math.Round(screenHeight * scale) & ~1, 2, Height);
        return (((Width - width) / 2) & ~1, ((Height - height) / 2) & ~1, width, height);
    }
}

public static class FramePixels
{
    // Barcha piksel qora ("bo'sh") mi: qulflangan seans, ekran saqlagich, himoyalangan (DRM) oyna yoki o'chgan monitor shunday kadr beradi. Bunday
    // kadr yozilmaydi va yuborilmaydi. Faqat qora tekshiriladi, bir xil rangli (oq, to'q sariq...) kadr emas: to'liq ekranli bir rangli slayd
    // haqiqiy kadr. `tolerance`: kanal qiymati shundan oshmasa qora. Rang baytlari B, G, R; 4-bayt (X/alfa) hisobga olinmaydi.
    // Birinchi yorug' piksel topilishi bilan to'xtaydi: oddiy ish stolida birinchi qatorning o'zida.
    public static bool IsBlank(ReadOnlySpan<byte> pixels, int stride, int width, int height, int bytesPerPixel, int tolerance = 8)
    {
        var row = width * bytesPerPixel;
        if (width <= 0 || height <= 0 || bytesPerPixel < 3 || stride < row || pixels.Length < (height - 1) * stride + row) throw new ArgumentException("kadr o'lchami yaroqsiz");
        for (var y = 0; y < height; y++)
        {
            var line = pixels.Slice(y * stride, row);
            for (var i = 0; i < line.Length; i += bytesPerPixel)
                if (line[i] > tolerance || line[i + 1] > tolerance || line[i + 2] > tolerance) return false;
        }
        return true;
    }
}
