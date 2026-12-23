namespace NetSchool.Media.Windows;

// Namoyish oqimi ochilmadi. `Code` xizmat jurnaliga boradi: `codec` (H.264 emas yoki SPS qo'llab-quvvatlanmaydi), `decoder_stream` (buzuq AU),
// `decoder_layout` (MFT chiqishi SPS ga mos emas), `decoder_held` (kadrlar qaytmadi), `decoder` (Media Foundation xatosi, `hr` bilan).
// `Details`: `kalit=raqam` juftliklari, kadr mazmuni emas.
public sealed class VideoStreamException(string code, string message, string details = "", Exception? inner = null) : Exception(message, inner)
{
    public string Code { get; } = code;
    public string Details { get; } = details;
}
