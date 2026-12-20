using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed class TeacherSession : IDisposable
{
    private readonly HttpClient hub;
    public ClassroomClient Classroom { get; }
    public Uri Origin => hub.BaseAddress!;

    public TeacherSession(string address)
    {
        var input = address.Trim().TrimEnd('/');
        if (!input.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            input.AsSpan(8).IndexOfAny("/\\@?#".AsSpan()) >= 0 ||
            !Uri.TryCreate(input, UriKind.Absolute, out var origin) || origin.Host.Length == 0)
            throw new ArgumentException("Hub manzilini https://server yoki https://server:port shaklida kiriting.");

        hub = new HttpClient(new HttpClientHandler
        {
            AllowAutoRedirect = false,
            UseCookies = true,
            CookieContainer = new CookieContainer()
        }) { BaseAddress = origin, Timeout = TimeSpan.FromSeconds(20) };
        Classroom = new ClassroomClient(hub);
    }

    public Task SignInAsync(string username, string password) =>
        PostAuthAsync("login", JsonContent.Create(new { username, password }), HttpStatusCode.OK);

    public Task SignOutAsync() => PostAuthAsync("logout", null, HttpStatusCode.NoContent);

    private async Task PostAuthAsync(string action, HttpContent? body, HttpStatusCode expected)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1/auth/" + action) { Content = body };
        request.Headers.Add("Origin", Origin.GetLeftPart(UriPartial.Authority));
        using var response = await hub.SendAsync(request);
        if (response.StatusCode == expected || (action == "logout" && response.StatusCode == HttpStatusCode.Unauthorized))
            return;
        throw new HttpRequestException("Hub sessiya so‘rovini qabul qilmadi.", null, response.StatusCode);
    }

    public void Dispose() => hub.Dispose();
}
