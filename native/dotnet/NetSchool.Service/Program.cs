using System.Security.Principal;
using Microsoft.Extensions.Hosting.WindowsServices;
using NetSchool.Service;

bool selfCheck = args is ["--self-check"];
bool studentService = args is ["--student-service"];
if (args.Length != 0 && !selfCheck && !studentService)
{
    Console.Error.WriteLine("Foydalanish: NetSchool.Service [--self-check | --student-service]");
    return 2;
}

if (OperatingSystem.IsWindows() && WindowsServiceHelpers.IsWindowsService())
{
    // Hisobni SCM belgilaydi. Ikkala xizmat ham faqat LocalService huquqida ishlaydi.
    using var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query);
    if (identity.User?.IsWellKnown(WellKnownSidType.LocalServiceSid) != true)
    {
        Console.Error.WriteLine("Xizmat LocalService hisobini talab qiladi.");
        return 1;
    }
}
else if (studentService)
{
    Console.Error.WriteLine("Talaba xizmatini Windows SCM ishga tushirishi kerak.");
    return 1;
}

var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings
{
    DisableDefaults = true,
    ContentRootPath = AppContext.BaseDirectory
});
builder.Services.AddWindowsService(options => options.ServiceName = studentService ? "NetSchoolStudent" : "NetSchoolB03Idle");
builder.Logging.ClearProviders();
builder.Services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(3));

var ready = selfCheck ? new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) : null;
var worker = new IdleWorker(ready);
builder.Services.AddHostedService(_ => worker);
using var host = builder.Build();

if (ready == null)
{
    await host.StartAsync();
    await host.WaitForShutdownAsync();
    return 0;
}

using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
try
{
    await host.StartAsync(deadline.Token);
    try { await ready.Task.WaitAsync(deadline.Token); }
    finally { await host.StopAsync(deadline.Token); }
    if (worker.ExecuteTask is not { IsCompleted: true, IsFaulted: false } || !worker.HasValidWindow()) return 1;
    Console.WriteLine("B03: mahalliy holat yangilandi va xizmat to'xtadi.");
    return 0;
}
catch (OperationCanceledException) when (deadline.IsCancellationRequested)
{
    Console.Error.WriteLine("B03 tekshiruv muddati tugadi.");
    return 1;
}
