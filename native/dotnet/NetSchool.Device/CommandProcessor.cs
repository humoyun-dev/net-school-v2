using System.Collections.Concurrent;
using System.Text.Json;

namespace NetSchool.Device;

// Vaqtinchalik yuklash xatosi (tarmoq, hub 5xx): natija yozilmaydi, hub buyruqni bir daqiqadan keyin qayta beradi.
public sealed class TransientDeliveryException(string message, Exception? inner = null) : Exception(message, inner);

// Dars faylini qabul qilish (Task 11). `ct` agent to'xtaganda bekor bo'ladi: bunda natija yozilmaydi.
public interface IFileDelivery
{
    // Saqlangan fayl nomini qaytaradi. Diskda joy yo'q bo'lsa IOException (to'lgan disk) tashlanadi.
    Task<string> ReceiveAsync(Guid commandId, JsonElement payload, CancellationToken ct);
}

// Hub buyruqlarini bajaradi (at-least-once yetkazish): bajarilgan buyruq qayta bajarilmaydi, faqat natijasi qayta yuboriladi.
// Companion `commands.ts` bilan bir xil qoidalar.
public sealed class CommandProcessor(
    HubClient hub, OutcomeStore outcomes, OverlayLease overlay, IStudentUi ui, IFileDelivery? files, Func<long> hubTimeMs,
    TimeSpan? receiptRetryDelay = null, Func<long>? nowMs = null)
{
    private const int ReceiptAttempts = 3;
    private static readonly TimeSpan DefaultRetryDelay = TimeSpan.FromMilliseconds(250);

    private readonly TimeSpan _retryDelay = receiptRetryDelay ?? DefaultRetryDelay;
    private readonly Func<long> _now = nowMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    // Hozir ko'rsatilayotgan xabarlar va yuklanayotgan fayllar: qayta yetkazilsa ikkinchi marta boshlanmaydi.
    private readonly ConcurrentDictionary<Guid, Task> _presenting = new();
    private readonly ConcurrentDictionary<Guid, Task> _downloading = new();

    private enum Sent { Ok, Refused }

    // `sequence` bo'yicha o'sish tartibida (son sifatida: '9' < '10'). Tarmoq xatosi qolganlarini to'xtatadi: ular qayta yetkaziladi.
    // `true`: paketdagi har buyruq yangi qabul qilindi va bajarishga o'tdi. `false`: kamida bittasi ta'sirsiz qoldi (hub ack'ni rad etdi,
    // allaqachon ishlanmoqda, natijasi qayta yuborildi yoki taniy olinmadi): hub uni darhol qayta beradi, chaqiruvchi kutib turishi kerak.
    public async Task<bool> HandleBatchAsync(IReadOnlyList<JsonElement> raw, CancellationToken ct)
    {
        var commands = raw.Select(DeviceCommand.TryParse).OfType<DeviceCommand>().OrderBy(c => c.SequenceNumber).ToList();
        var effective = commands.Count == raw.Count;
        // Shu paketdagi keyingi unlock bekor qilgan lock qo'llanmaydi: aks holda ular orasidagi kvitansiyalar davomida
        // eskirgan lock ekranga chiqardi (qayta ulanishda buyruqlar birinchi heartbeat'dan oldin kelishi mumkin).
        var lastUnlock = commands.FindLastIndex(c => c.Type == "overlay.unlock" && IsEmptyObject(c.Payload));
        for (var index = 0; index < commands.Count; index++)
        {
            if (ct.IsCancellationRequested) return false;
            effective &= await HandleAsync(commands[index], index < lastUnlock, ct);
        }
        return effective;
    }

    public async Task FlushReceiptsAsync(CancellationToken ct)
    {
        foreach (var id in outcomes.Pending().ToList())
        {
            if (ct.IsCancellationRequested) return;
            if (_presenting.ContainsKey(id)) continue;
            if (outcomes.Get(id) is { } outcome) await SendFinalAsync(id, outcome, ct);
            else outcomes.Settle(id, _now());
        }
    }

    // Agent sikllarini to'xtatgandan keyin chaqiriladi: ochiq xabar va yuklashlar tugashini kutadi (ular `ct` bilan bekor bo'ladi).
    public async Task DrainAsync()
    {
        foreach (var task in _presenting.Values.Concat(_downloading.Values).ToList())
        {
            try { await task; }
            catch (Exception) { }
        }
    }

    private async Task SendFinalAsync(Guid id, Outcome outcome, CancellationToken ct)
    {
        await SendAsync(id, outcome.Status == OutcomeStatus.Succeeded ? new ReceiptRequest("succeeded") : new ReceiptRequest("failed", outcome.Reason), ct);
        outcomes.Settle(id, _now());
    }

    private async Task<bool> HandleAsync(DeviceCommand command, bool unlockedLater, CancellationToken ct)
    {
        var id = command.CommandId;
        if (_presenting.ContainsKey(id)) return false;
        if (outcomes.Get(id) is { } stored)
        {
            await SendFinalAsync(id, stored, ct);
            return false;
        }
        if (_downloading.ContainsKey(id)) return false;
        // Ack avval: hub qabul qilmasa (masalan bekor qilingan) buyruq bajarilmaydi.
        var ack = SendAsync(id, new ReceiptRequest("acknowledged"), ct);
        if (command.Type == "message.show")
        {
            // Ack ham kutilayotgan vaqtda takroriy oyna ochilmasin. Kadrni kutish navbatdagi unlock, boshqa buyruq yoki
            // keyingi pull so'rovini ushlab turmaydi. Yozuv `start` dan oldin ro'yxatga kiradi (poyga bo'lmasin).
            var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _presenting[id] = PresentAfterAckAsync(command, ack, start.Task, ct);
            start.SetResult();
            // Ack xatosi shu yerdan qaytadi; yakuniy kvitansiya saqlangan natijadan qayta yuboriladi.
            return await ack == Sent.Ok;
        }
        if (await ack == Sent.Refused) return false;
        if (command.Type == "file.deliver" && files != null)
        {
            // Fonda: katta fayl yuklanayotganda keyingi buyruqlar (bloklash) kutmaydi.
            var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _downloading[id] = DeliverAsync(command, files, start.Task, ct);
            start.SetResult();
            return true;
        }
        var outcome = Execute(command, unlockedLater);
        outcomes.Record(id, outcome, _now());
        await SendFinalAsync(id, outcome, ct);
        return true;
    }

    private async Task PresentAfterAckAsync(DeviceCommand command, Task<Sent> ack, Task start, CancellationToken ct)
    {
        await start;
        try
        {
            if (await ack == Sent.Ok) await PresentAsync(command, ct);
        }
        catch (Exception) { /* natija (agar yozilgan bo'lsa) keyingi flush'da yuboriladi */ }
        finally { _presenting.TryRemove(command.CommandId, out _); }
    }

    private async Task PresentAsync(DeviceCommand command, CancellationToken ct)
    {
        var outcome = Outcome.Error;
        var text = MessageText(command.Payload);
        // Muddati yo'q yoki buzuq bo'lsa ham muddati o'tgan deb hisoblanadi: eskirgan xabar ko'rsatilmaydi.
        var expires = command.ExpiresAtMs ?? 0;
        var remaining = expires - hubTimeMs();
        if (!ct.IsCancellationRequested && text != null && remaining > 0)
        {
            using var until = CancellationTokenSource.CreateLinkedTokenSource(ct);
            until.CancelAfter(TimeSpan.FromMilliseconds(Math.Min(remaining, int.MaxValue)));
            try
            {
                var shown = await ui.ShowMessageAsync(command.CommandId, text, TimeSpan.FromMilliseconds(remaining), until.Token);
                if (shown && !until.IsCancellationRequested && hubTimeMs() < expires) outcome = Outcome.Succeeded;
            }
            catch (Exception) { /* oyna erta yopilsa, chizish tasdig'i kelmasa yoki muddat tugasa failed/error saqlanadi */ }
        }
        // Hub ACK olgan xabarni qayta bermaydi. Chiqishda ham natija diskda qoladi: keyingi ishga tushishda
        // FlushReceiptsAsync faqat shu natijani yuboradi, xabar qayta ko'rsatilmaydi.
        outcomes.Record(command.CommandId, outcome, _now());
        if (!ct.IsCancellationRequested) await SendFinalAsync(command.CommandId, outcome, ct);
    }

    private async Task DeliverAsync(DeviceCommand command, IFileDelivery delivery, Task start, CancellationToken ct)
    {
        await start;
        try
        {
            var outcome = Outcome.Succeeded;
            try
            {
                var name = await delivery.ReceiveAsync(command.CommandId, command.Payload, ct);
                Notice(new StudentNotice(NoticeKind.FileReceived, name));
            }
            // Agent to'xtadi yoki yuklash vaqtincha uzildi (tarmoq, hub 5xx; Companion `transient()` kabi): natija yozilmaydi, hub buyruqni qayta beradi.
            catch (Exception e) when ((e is OperationCanceledException && ct.IsCancellationRequested) || e is TransientDeliveryException or HubException { IsTransient: true })
            {
                return;
            }
            catch (Exception e)
            {
                outcome = Outcome.Error;
                if (IsDiskFull(e)) Notice(new StudentNotice(NoticeKind.DiskFull));
            }
            outcomes.Record(command.CommandId, outcome, _now());
            // Tarmoq uzilsa yakuniy natija diskdagi navbatda qoladi.
            try { await SendFinalAsync(command.CommandId, outcome, ct); }
            catch (Exception) { }
        }
        finally { _downloading.TryRemove(command.CommandId, out _); }
    }

    // Windows ERROR_DISK_FULL (112) / ERROR_HANDLE_DISK_FULL (39) va Unix ENOSPC (28).
    private static bool IsDiskFull(Exception e) => e is IOException io && ((io.HResult & 0xFFFF) is 112 or 39 || io.HResult == 28);

    // UI xatosi (masalan, quvur uzildi) allaqachon bajarilgan buyruq natijasini buzmasin.
    private void Notice(StudentNotice notice)
    {
        try { ui.Notice(notice); }
        catch (Exception) { }
    }

    private Outcome Execute(DeviceCommand command, bool unlockedLater)
    {
        try
        {
            switch (command.Type)
            {
                case "overlay.lock":
                    if (!LockMessage(command.Payload, out var message)) return Outcome.Error;
                    // Eskirgan overlay buyrug'i ham `succeeded` (qurilma yangiroq holatga o'tadi).
                    if (!unlockedLater) overlay.ApplyCommand(command.Type, command.Sequence, command.LessonId, message);
                    return Outcome.Succeeded;
                case "overlay.unlock":
                    if (!IsEmptyObject(command.Payload)) return Outcome.Error;
                    overlay.ApplyCommand(command.Type, command.Sequence, command.LessonId, null);
                    return Outcome.Succeeded;
                default:
                    return Outcome.Unsupported;
            }
        }
        catch (Exception)
        {
            return Outcome.Error;
        }
    }

    // Terminal rad javobidan keyin qayta urinilmaydi. Vaqtinchalik xatoda ack yoki natija keyinroq yuboriladi.
    // Oraliq: 250 ms · 2ⁿ (bu yerda to'liq jitter yo'q: kvitansiya urinishlari 3 ta bilan cheklangan).
    private async Task<Sent> SendAsync(Guid commandId, ReceiptRequest receipt, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                await hub.SendAsync(HttpMethod.Post, $"/api/v1/device/commands/{commandId}/receipt", receipt, ct);
                return Sent.Ok;
            }
            catch (HubException e) when (e.Kind == HubErrorKind.Http && !e.IsTransient)
            {
                return Sent.Refused;
            }
            catch (Exception e) when (e is not OperationCanceledException && attempt < ReceiptAttempts && !ct.IsCancellationRequested)
            {
                await Task.Delay(_retryDelay * Math.Pow(2, attempt - 1), ct);
            }
        }
    }

    // Qat'iy payload (zod strictObject): ortiqcha kalit yoki noto'g'ri tur xato.
    private static bool IsEmptyObject(JsonElement payload) => payload.ValueKind == JsonValueKind.Object && !payload.EnumerateObject().Any();

    private static string? MessageText(JsonElement payload)
    {
        var properties = payload.EnumerateObject().ToList();
        if (properties is not [{ Name: "text", Value.ValueKind: JsonValueKind.String } text]) return null;
        var value = text.Value.GetString()!;
        return value.Length is >= 1 and <= 500 ? value : null;
    }

    private static bool LockMessage(JsonElement payload, out string? message)
    {
        message = null;
        var properties = payload.EnumerateObject().ToList();
        if (properties.Count == 0) return true;
        if (properties is not [{ Name: "message", Value.ValueKind: JsonValueKind.String } text]) return false;
        var value = text.Value.GetString()!;
        if (value.Length > 200) return false;
        message = value;
        return true;
    }
}
