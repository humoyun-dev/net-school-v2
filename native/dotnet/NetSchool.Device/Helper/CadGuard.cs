namespace NetSchool.Device.Helper;

// Windows Keyboard Filter (Ctrl+Alt+Del va Win+L). Block va Unblock idempotent.
public interface IKeyboardFilter
{
    // Available false bo'lsa Reason: "edition" (bu nashrda filtr yo'q) yoki tekshiruv xatosi.
    Task<(bool Available, string Reason)> AvailableAsync(CancellationToken token);
    Task BlockAsync(CancellationToken token);
    Task UnblockAsync(CancellationToken token);
}

// Go `cad.Guard`. Filtr sozlamasi reboot'dan keyin ham qoladi, shuning uchun Block'dan OLDIN `cad-journal.json` yoziladi va faqat
// muvaffaqiyatli Unblock'dan keyin o'chadi: qulagan xizmat keyingi ishga tushishda filtrni qaytaradi.
// Amallar bir vaqtda bittadan chaqiriladi (buni `HelperLoop` ta'minlaydi); State va Reason istalgan oqimdan o'qiladi.
public sealed class CadGuard(IKeyboardFilter filter, string journalPath)
{
    // Holatlar `helperStatusSchema` dagi `cad` bilan bir xil.
    public const string Blocked = "blocked", Unavailable = "unavailable", Failed = "failed", Off = "off", Edition = "edition";

    private bool _blocked, _probed, _available;
    private volatile string _state = Off, _reason = "";

    public string State => _state;
    public string Reason => _reason;

    // Jurnal bor: filtr yoqilgan bo'lishi mumkin. Mazmuni o'qilmaydi; holatini bilib bo'lmasa ham "bor".
    public bool Pending
    {
        get
        {
            try { File.GetAttributes(journalPath); return true; }
            catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return false; }
            catch (Exception) { return true; }
        }
    }

    public Task SetAsync(bool locked, CancellationToken token = default) => locked ? BlockAsync(token) : UnblockAsync(token);

    // Bloklash yo'q paytida qoldiq jurnalni tozalaydi (ishga tushishda va har 30 s). Shu jarayon o'zi bloklagan bo'lsa tegilmaydi.
    public Task RetryAsync(CancellationToken token = default) => _blocked || !Pending ? Task.CompletedTask : UnblockAsync(token);

    // Pro/Home'da holat birinchi bloklashni kutmasdan `unavailable`. Tekshiruv xatosi bloklashsiz `failed` demaydi.
    public async Task ProbeAsync(CancellationToken token = default)
    {
        if (_blocked || Pending) return;
        var (state, reason) = await Probe(token);
        if (state == Unavailable) Set(state, reason);
    }

    private void Set(string state, string reason = "") => (_reason, _state) = (reason, state);

    private async Task BlockAsync(CancellationToken token)
    {
        if (_blocked) { Set(Blocked); return; }
        var (state, reason) = await Probe(token);
        if (state.Length > 0) { Set(state, reason); return; }
        try { HelperFiles.Write(journalPath, "{\"state\":\"blocked\"}"u8.ToArray()); }
        catch (Exception e) { Set(Failed, $"jurnal yozilmadi: {e.Message}"); return; }
        // Block yiqilsa ham jurnal qoladi: filtr qisman yoqilgan bo'lishi mumkin.
        try { await filter.BlockAsync(token); }
        catch (Exception e) { Set(Failed, $"Keyboard Filter yoqilmadi: {e.Message}"); return; }
        _blocked = true;
        Set(Blocked);
    }

    private async Task UnblockAsync(CancellationToken token)
    {
        if (!_blocked)
        {
            if (!Pending) { Set(_probed && !_available ? Unavailable : Off, _probed && !_available ? Edition : ""); return; }
            // Qoldiq jurnal, lekin filtr bu nashrda yo'q: yoqilgan bo'lishi mumkin emas, PowerShell'siz o'chiriladi.
            var (state, _) = await Probe(token);
            if (state == Unavailable)
            {
                if (RemoveJournal()) Set(Unavailable, Edition);
                return;
            }
        }
        // Unblock yiqilsa ham qisman o'chgan bo'lishi mumkin: keyingi bloklash to'liq qayta yoqadi.
        _blocked = false;
        try { await filter.UnblockAsync(token); }
        catch (Exception e) { Set(Failed, $"Keyboard Filter o'chirilmadi: {e.Message}"); return; }
        if (RemoveJournal()) Set(Off);
    }

    private bool RemoveJournal()
    {
        try
        {
            HelperFiles.Delete(journalPath);
            return true;
        }
        catch (Exception e)
        {
            Set(Failed, $"cad-journal.json o'chirilmadi: {e.Message}");
            return false;
        }
    }

    // State bo'sh bo'lsa filtr bor. Aniq javob (bor yoki edition) keshlanadi, tekshiruv xatosi yo'q.
    private async Task<(string State, string Reason)> Probe(CancellationToken token)
    {
        if (!_probed)
        {
            bool available;
            string why;
            try { (available, why) = await filter.AvailableAsync(token); }
            catch (Exception e) { (available, why) = (false, e.Message); }
            if (!available && why != Edition) return (Failed, why.Length > 0 ? why : "Keyboard Filter mavjudligi aniqlanmadi");
            (_probed, _available) = (true, available);
        }
        return _available ? ("", "") : (Unavailable, Edition);
    }
}
