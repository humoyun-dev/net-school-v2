using System.Net;
using NetSchool.Client;
using NetSchool.Teacher;

await PublisherFeedbackChecks.RunAsync();
await PreviewChecks.RunAsync();
await ShowHoldChecks.RunAsync();
await StillFramesChecks.RunAsync();
await RoomDirectoryChecks.RunAsync();
await RoomRosterChecks.RunAsync();
await LessonChangeChecks.RunAsync();
await HelpRequestChecks.RunAsync();
await CommandResultChecks.RunAsync();
if (args is ["--feedback"] or ["--portable"]) return;

foreach (var input in new[] { "http://localhost", "https://a@b", "https://a/path", "https://a?q", "https://a#f" })
{
    try { using var invalid = new TeacherSession(input); }
    catch (ArgumentException) { continue; }
    throw new Exception("Yaroqsiz manzil qabul qilindi.");
}

var builder = WebApplication.CreateSlimBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseKestrelHttpsConfiguration()
    .ConfigureKestrel(k => k.Listen(IPAddress.Loopback, 0, endpoint => endpoint.UseHttps()));
await using var app = builder.Build();
var actor = new SessionUser(Guid.NewGuid(), "teacher", "Sinov", false);
var profile = new SessionProfile(actor, Guid.NewGuid(), [], []);
string? origin = null;
bool signedIn = false, revoked = false;
int redirected = 0;
app.MapPost("/api/v1/auth/login", (HttpContext context, Login login) =>
{
    if (context.Request.Headers.Origin != origin) return Results.StatusCode(403);
    if (login.Username == "redirect") return Results.Redirect("/elsewhere", preserveMethod: true);
    if (login.Username != actor.Username || login.Password != "lab") return Results.Unauthorized();
    context.Response.Cookies.Append("__Host-ns_sid", "lab-session", new() { Secure = true, HttpOnly = true, Path = "/" });
    signedIn = true;
    return Results.Ok(new { user = actor });
});
app.MapPost("/elsewhere", () => { redirected++; return Results.Ok(); });
app.MapGet("/api/v1/me", (HttpContext context) =>
    signedIn && !revoked && context.Request.Cookies["__Host-ns_sid"] == "lab-session" ? Results.Ok(profile) :
    Results.Json(new { error = new { code = "unauthenticated", message = "Sinov" } }, statusCode: 401));
app.MapPost("/api/v1/auth/logout", (HttpContext context) =>
{
    if (context.Request.Headers.Origin != origin || context.Request.Cookies["__Host-ns_sid"] != "lab-session")
        return Results.StatusCode(403);
    revoked = true;
    return Results.NoContent();
});

await app.StartAsync();
origin = new UriBuilder(app.Urls.Single()) { Host = "localhost" }.Uri.GetLeftPart(UriPartial.Authority);
using var session = new TeacherSession(origin);
await session.SignInAsync(actor.Username, "lab");
if ((await session.Classroom.GetSessionAsync()).User != actor) throw new Exception("Sessiya ochilmadi.");
using var another = new TeacherSession(origin);
await ExpectStatus(HttpStatusCode.Unauthorized, () => another.Classroom.GetSessionAsync());
await ExpectStatus(HttpStatusCode.TemporaryRedirect, () => another.SignInAsync("redirect", "lab"));
await session.SignOutAsync();
await ExpectStatus(HttpStatusCode.Unauthorized, () => session.Classroom.GetSessionAsync());
if (!revoked || redirected != 0) throw new Exception("Sessiya yoki yo‘naltirish tekshiruvi bajarilmadi.");
await app.StopAsync();
Console.WriteLine("HTTPS origin, login, cookie izolatsiyasi, redirect va logout tekshiruvlari o‘tdi.");

static async Task ExpectStatus(HttpStatusCode status, Func<Task> action)
{
    try { await action(); }
    catch (HttpRequestException ex) when (ex.StatusCode == status) { return; }
    throw new Exception($"Kutilgan HTTP kodi qaytmadi ({(int)status}).");
}

record Login(string Username, string Password);
