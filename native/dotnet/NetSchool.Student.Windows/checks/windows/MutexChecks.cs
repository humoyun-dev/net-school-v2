using System.Diagnostics;
using NetSchool.Device;
using NetSchool.Device.Ipc;

// `--mutex`: boshqa jarayon `Local\NetSchool.Student` nomini oldindan egallagan. Ishlab chiqarishdagi `Program.Main` (alohida
// jarayon, `--pipe <nom>`) baribir ulanadi, holat oladi va xabarni chizadi: nom egallash UI ni to'sa olmaydi.
internal static class MutexChecks
{
    internal static async Task<int> RunAsync()
    {
        using var held = new Mutex(true, @"Local\NetSchool.Student", out var created);
        CheckKit.Require(created, "sinov jarayoni Local\\NetSchool.Student ni egalladi");
        await using var service = new FakeService();
        using var child = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, ["--student-main", service.Name]) { UseShellExecute = false })!;
        try
        {
            await service.NextAsync<HelloMessage>("egallangan mutex bilan UI baribir ulanadi", seconds: 60);
            CheckKit.Require(!child.HasExited, "UI jarayoni chiqib ketmadi (kod 3 yo'q)");
            await service.SendAsync(new EnrollmentMessage { Issue = EnrollmentIssue.NotEnrolled });
            var id = Guid.NewGuid();
            await service.SendAsync(new ShowMessage { CommandId = id, Text = "Mutex band, xabar baribir chiziladi", TtlMs = 20_000 });
            var rendered = await service.NextAsync<RenderedMessage>("xabar chizildi", seconds: 30);
            CheckKit.Require(rendered.Ok && rendered.CommandId == id, "UI xabarni chizdi: rendered{ok:true}");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex);
            return 1;
        }
        finally
        {
            try { child.Kill(true); }
            catch (Exception) { }
        }
    }
}
