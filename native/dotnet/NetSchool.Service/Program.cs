using System.Security.Principal;
using Microsoft.Extensions.Hosting.WindowsServices;
using NetSchool.Service;

const string serviceName = "NetSchoolB03Idle";
bool selfCheck = args is ["--self-check"];
if (args.Length != 0 && !selfCheck)
{
    Console.Error.WriteLine("Foydalanish: NetSchool.Service [--self-check]");
    return 2;
}

if (OperatingSystem.IsWindows() && WindowsServiceHelpers.IsWindowsService())
{
    // Hisobni SCM belgilaydi. Xato sozlangan xizmat boshqa huquqlar bilan o'lchovga kirmasin.
    using var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query);
    if (identity.User?.IsWellKnown(WellKnownSidType.LocalServiceSid) != true)
    {
        Console.Error.WriteLine("B03 xizmati LocalService hisobini talab qiladi.");
        return 1;
    }
}

var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings
{
    DisableDefaults = true,
    ContentRootPath = AppContext.BaseDirectory
});
builder.Services.AddWindowsService(options => options.ServiceName = serviceName);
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
