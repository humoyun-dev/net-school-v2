using System.Globalization;

namespace NetSchool.Student.Windows;

// O'quvchi oynasi matnlari. Kalitlar va qiymatlar `apps/companion/src/core/i18n.ts` bilan bir xil
// (DeviceCheck `companion-vectors.json` bilan solishtiradi). `Extra` kalitlari Companion'da bo'lmagan oynalar uchun:
// uch tilda ham bir xil to'plam. Matn hech qachon HTML emas: oynalarda faqat `Label.Text` ga beriladi.
internal sealed class Strings
{
    // Companion'da bo'lmagan kalitlar (yozuv holati, band Ctrl+Alt+Y, topshiriq navbati, ochilmaydigan ko'rsatuv).
    internal static readonly string[] Extra = ["recordingOn", "recordingUploading", "recordingUnsupported", "hotkeyTaken", "fileSend", "fileQueued", "fileSubmitLessonEnded", "showUnsupported", "showDecodeFailed"];

    private static readonly Dictionary<string, string> Uz = new()
    {
        ["statusTitle"] = "NetSchool Companion",
        ["notEnrolled"] = "Kompyuter ro'yxatdan o'tmagan — IT xizmatiga murojaat qiling",
        ["enrollmentBroken"] = "Companion sozlamalari buzilgan yoki o'qib bo'lmaydi — IT xizmatiga murojaat qiling",
        ["hubOnline"] = "Ulangan",
        ["hubConnecting"] = "Ulanmoqda…",
        ["hubOffline"] = "Hub bilan aloqa yo'q",
        ["hubLastSeen"] = "Oxirgi aloqa",
        ["hubTlsError"] = "Xavfsiz ulanish tekshiruvidan o'tmadi",
        ["hubRejected"] = "Qurilma hub tomonidan rad etildi",
        ["lessonActive"] = "Dars davom etmoqda",
        ["lessonNone"] = "Hozir dars yo'q",
        ["overlayTitle"] = "Ekran o'qituvchi tomonidan vaqtincha qulflangan",
        ["overlayNote"] = "Yumshoq bloklash — dars davom etmoqda",
        ["overlayNoteHard"] = "Bloklangan — dars davom etmoqda",
        ["helpRaise"] = "Yordam so'rash",
        ["helpWithdraw"] = "So'rovni bekor qilish",
        ["helpSent"] = "Yordam so'rovi yuborildi",
        ["helpFailed"] = "Yordam so'rovini yuborib bo'lmadi",
        ["fileSubmit"] = "Ishni topshirish",
        ["filePending"] = "Bu faylni yuklash tugallanmagan.",
        ["fileRetry"] = "Qayta yuklash",
        ["fileDiscard"] = "Urinishni bekor qilish",
        ["fileKeep"] = "Keyinroq",
        ["fileDiskFull"] = "Diskda joy yetarli emas. O'qituvchi yuborgan fayl saqlanmadi.",
        ["fileSubmitted"] = "Ish topshirildi",
        ["fileSubmitFailed"] = "Ishni topshirib bo'lmadi",
        ["fileReceived"] = "O'qituvchi fayl yubordi: {name}. U \"NetSchool\" papkasida.",
        ["showConnecting"] = "O'qituvchi ekraniga ulanmoqda…",
        ["showPresenting"] = "Ekraningiz sinfga ko'rsatilmoqda",
        ["thumbnailsOn"] = "Ekraningiz miniaturasi ko'rilmoqda",
        ["thumbnailsNeedPermission"] = "Ekran ulashish uchun tizim ruxsati kerak",
        ["thumbnailsUnsupported"] = "Bu kompyuterda ekran miniaturasi qo'llab-quvvatlanmaydi",
        ["messageTitle"] = "O'qituvchidan xabar",
        ["messageOk"] = "OK",
        ["trayOpenStatus"] = "Holatni ko'rsatish",
        ["recordingOn"] = "Ekraningiz yozib olinmoqda",
        ["recordingUploading"] = "Ekran yozuvi yuklanmoqda",
        ["recordingUnsupported"] = "Bu kompyuterda ekran yozuvi qo'llab-quvvatlanmaydi",
        ["hotkeyTaken"] = "Ctrl+Alt+Y boshqa dastur tomonidan band: holat shu oynada ko'rsatildi",
        ["fileSend"] = "Topshiriq yuborish",
        ["fileQueued"] = "Topshiriq navbatga qo'yildi va yuboriladi",
        ["fileSubmitLessonEnded"] = "Topshiriq yuborilmadi: dars tugagan",
        ["showUnsupported"] = "O'qituvchi ekranini ochib bo'lmadi: video formati qo'llab-quvvatlanmaydi",
        ["showDecodeFailed"] = "O'qituvchi ekranini bu kompyuterda ko'rsatib bo'lmadi — IT xizmatiga murojaat qiling",
    };

    private static readonly Dictionary<string, string> Ru = new()
    {
        ["statusTitle"] = "NetSchool Companion",
        ["notEnrolled"] = "Компьютер не зарегистрирован — обратитесь в ИТ-службу",
        ["enrollmentBroken"] = "Настройки Companion повреждены или недоступны — обратитесь в ИТ-службу",
        ["hubOnline"] = "Подключено",
        ["hubConnecting"] = "Подключение…",
        ["hubOffline"] = "Нет связи с хабом",
        ["hubLastSeen"] = "Последняя связь",
        ["hubTlsError"] = "Безопасное соединение не прошло проверку",
        ["hubRejected"] = "Устройство отклонено хабом",
        ["lessonActive"] = "Идёт урок",
        ["lessonNone"] = "Сейчас урока нет",
        ["overlayTitle"] = "Экран временно заблокирован учителем",
        ["overlayNote"] = "Мягкая блокировка — урок продолжается",
        ["overlayNoteHard"] = "Заблокировано — урок продолжается",
        ["helpRaise"] = "Попросить помощи",
        ["helpWithdraw"] = "Отменить запрос",
        ["helpSent"] = "Запрос помощи отправлен",
        ["helpFailed"] = "Не удалось отправить запрос помощи",
        ["fileSubmit"] = "Сдать работу",
        ["filePending"] = "Загрузка этого файла не завершена.",
        ["fileRetry"] = "Повторить загрузку",
        ["fileDiscard"] = "Удалить незавершённую загрузку",
        ["fileKeep"] = "Позже",
        ["fileDiskFull"] = "Недостаточно места на диске для файла преподавателя.",
        ["fileSubmitted"] = "Работа отправлена",
        ["fileSubmitFailed"] = "Не удалось отправить работу",
        ["fileReceived"] = "Преподаватель прислал файл: {name}. Он в папке NetSchool.",
        ["showConnecting"] = "Подключение к экрану преподавателя…",
        ["showPresenting"] = "Ваш экран показывается классу",
        ["thumbnailsOn"] = "Миниатюра вашего экрана просматривается",
        ["thumbnailsNeedPermission"] = "Для показа экрана нужно разрешение системы",
        ["thumbnailsUnsupported"] = "Миниатюра экрана на этом компьютере не поддерживается",
        ["messageTitle"] = "Сообщение от учителя",
        ["messageOk"] = "OK",
        ["trayOpenStatus"] = "Показать состояние",
        ["recordingOn"] = "Ваш экран записывается",
        ["recordingUploading"] = "Запись экрана загружается",
        ["recordingUnsupported"] = "Запись экрана на этом компьютере не поддерживается",
        ["hotkeyTaken"] = "Ctrl+Alt+Y занято другой программой: состояние показано в этом окне",
        ["fileSend"] = "Отправить задание",
        ["fileQueued"] = "Задание поставлено в очередь и будет отправлено",
        ["fileSubmitLessonEnded"] = "Задание не отправлено: урок закончился",
        ["showUnsupported"] = "Не удалось открыть экран преподавателя: формат видео не поддерживается",
        ["showDecodeFailed"] = "Не удалось показать экран преподавателя на этом компьютере — обратитесь в ИТ-службу",
    };

    private static readonly Dictionary<string, string> En = new()
    {
        ["statusTitle"] = "NetSchool Companion",
        ["notEnrolled"] = "This computer is not enrolled — contact IT support",
        ["enrollmentBroken"] = "Companion settings are damaged or unreadable — contact IT support",
        ["hubOnline"] = "Connected",
        ["hubConnecting"] = "Connecting…",
        ["hubOffline"] = "No connection to the hub",
        ["hubLastSeen"] = "Last contact",
        ["hubTlsError"] = "The secure connection failed verification",
        ["hubRejected"] = "This device was rejected by the hub",
        ["lessonActive"] = "A lesson is in progress",
        ["lessonNone"] = "No lesson right now",
        ["overlayTitle"] = "The screen is temporarily locked by your teacher",
        ["overlayNote"] = "Soft lock — the lesson is in progress",
        ["overlayNoteHard"] = "Locked — the lesson is in progress",
        ["helpRaise"] = "Ask for help",
        ["helpWithdraw"] = "Cancel request",
        ["helpSent"] = "Help request sent",
        ["helpFailed"] = "Could not send the help request",
        ["fileSubmit"] = "Submit work",
        ["filePending"] = "This file has an unfinished upload.",
        ["fileRetry"] = "Retry upload",
        ["fileDiscard"] = "Discard unfinished upload",
        ["fileKeep"] = "Decide later",
        ["fileDiskFull"] = "There is not enough disk space to save the file from your teacher.",
        ["fileSubmitted"] = "Work submitted",
        ["fileSubmitFailed"] = "Could not submit the work",
        ["fileReceived"] = "Your teacher sent a file: {name}. It is in the NetSchool folder.",
        ["showConnecting"] = "Connecting to your teacher's screen…",
        ["showPresenting"] = "Your screen is being shown to the class",
        ["thumbnailsOn"] = "A thumbnail of your screen is being viewed",
        ["thumbnailsNeedPermission"] = "System permission is needed to share the screen",
        ["thumbnailsUnsupported"] = "Screen thumbnails are not supported on this computer",
        ["messageTitle"] = "Message from your teacher",
        ["messageOk"] = "OK",
        ["trayOpenStatus"] = "Show status",
        ["recordingOn"] = "Your screen is being recorded",
        ["recordingUploading"] = "The screen recording is uploading",
        ["recordingUnsupported"] = "Screen recording is not supported on this computer",
        ["hotkeyTaken"] = "Ctrl+Alt+Y is taken by another app: the status is shown in this window",
        ["fileSend"] = "Send assignment",
        ["fileQueued"] = "The assignment is queued and will be sent",
        ["fileSubmitLessonEnded"] = "The assignment was not sent: the lesson has ended",
        ["showUnsupported"] = "Could not open your teacher's screen: the video format is not supported",
        ["showDecodeFailed"] = "Your teacher's screen could not be shown on this computer — contact IT support",
    };

    private readonly Dictionary<string, string> table;

    private Strings(Dictionary<string, string> table) => this.table = table;

    internal static Strings Uzbek { get; } = new(Uz);
    internal static Strings Russian { get; } = new(Ru);
    internal static Strings English { get; } = new(En);

    // `CurrentUICulture` bo'yicha: ru/en bo'lsa shu, qolgan hamma holatda o'zbekcha (i18n.ts `pickLocale`).
    internal static Strings For(CultureInfo ui) => ui.Name.ToLowerInvariant() switch
    {
        var name when name.StartsWith("ru", StringComparison.Ordinal) => Russian,
        var name when name.StartsWith("en", StringComparison.Ordinal) => English,
        _ => Uzbek,
    };

    internal string this[string key] => table[key];

    internal IEnumerable<string> Keys => table.Keys;

    // `fileReceived` kabi `{name}` o'rnini egallovchi matnlar.
    internal string Format(string key, string name) => table[key].Replace("{name}", name, StringComparison.Ordinal);
}
