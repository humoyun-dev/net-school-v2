using NetSchool.Device;

namespace NetSchool.Service;

// Agentning `IRecordingSink` i o'quvchi sessiyasidagi UI orqali: UI belgini chizadi, ekranni oladi va MP4 bo'laklarini quvurga beradi,
// xizmat ularni spool'ga yozadi. Belgi chizilib tasdiqlanmaguncha `StartAsync` tugamaydi (undan oldin kadr olinmaydi).
internal sealed class UiRecordingSink(PipeStudentUi ui) : IRecordingSink
{
    public Task StartAsync(RecordingStart start, CancellationToken ct) => ui.StartRecordingAsync(start, RecordingLimits.StartTimeout, ct);

    public void Renew(int leaseMs) => ui.RenewRecording(leaseMs);

    public void OnFailed(Action<string> callback) => ui.RecordingFailed = callback;

    // UI oxirgi bo'lakni berib yopilishi uchun StopWait gacha kutiladi; osilgan UI to'xtatishni ushlab turmaydi.
    public Task StopAsync() => ui.StopRecordingAsync(RecordingLimits.StopWait);
}
