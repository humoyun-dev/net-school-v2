// D02 Task 7: ekran yozuvi sinovlari (portable).
internal static class RecordingChecks
{
    public static async Task RunAsync()
    {
        await RecorderChecks.RunAsync();
        await SpoolChecks.RunAsync();
        await UploaderChecks.RunAsync();
        FrameChecks.Run();
        Mp4Checks.Run();
        VideoChecks.Run();
        await RecordingAgentChecks.RunAsync();
    }
}
