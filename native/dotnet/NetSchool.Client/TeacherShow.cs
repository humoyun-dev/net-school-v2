using System.Net;

namespace NetSchool.Client;

public sealed record TeacherShow(Guid ShowId, Uri Url, string Token, string Role)
{
    // Sessiya ma’lumotini jurnalga yozganda qisqa muddatli token chiqmasin.
    public override string ToString() => $"TeacherShow {ShowId:D}";
}

internal sealed record MediaAvailability(bool Enabled);

public sealed partial class ClassroomClient
{
    public async Task<bool> IsMediaEnabledAsync(CancellationToken cancellation = default) =>
        (await ReadAsync("/api/v1/media", ClassroomJson.Default.MediaAvailability, cancellation)).Enabled;

    // O‘qituvchi o‘z oynasini tanlagandan keyin chaqiriladi. So‘rovda talaba qurilmasi yo‘q.
    public async Task<TeacherShow> StartTeacherShowAsync(Guid lessonId, CancellationToken cancellation = default)
    {
        using var request = WriteRequest(HttpMethod.Post, $"/api/v1/lessons/{lessonId:D}/show");
        using var response = await hub.SendAsync(request, cancellation);
        var access = await DecodeAsync(response, HttpStatusCode.OK, ClassroomJson.Default.TeacherShow, cancellation);
        var expected = new UriBuilder(hub.BaseAddress!) {
            Scheme = "wss", Port = hub.BaseAddress!.Port, Path = "/", Query = "", Fragment = ""
        }.Uri;
        if (access.ShowId == Guid.Empty || access.Role != "publish" ||
            string.IsNullOrWhiteSpace(access.Token) || access.Token.Length > 8192 ||
            !access.Url.IsAbsoluteUri || access.Url != expected || access.Url.UserInfo.Length != 0 ||
            access.Url.Fragment.Length != 0)
            throw new InvalidDataException("Namoyish ruxsati yoki signal manzili hubga mos kelmadi.");
        return access;
    }

    public Task RenewTeacherShowAsync(Guid lessonId, Guid showId, CancellationToken cancellation = default) =>
        ChangeShowAsync(HttpMethod.Post, $"/api/v1/lessons/{lessonId:D}/show/renew?showId={showId:D}", cancellation);

    public Task StopTeacherShowAsync(Guid lessonId, Guid showId, CancellationToken cancellation = default) =>
        ChangeShowAsync(HttpMethod.Delete, $"/api/v1/lessons/{lessonId:D}/show?showId={showId:D}", cancellation);

    private async Task ChangeShowAsync(HttpMethod method, string path, CancellationToken cancellation)
    {
        using var request = WriteRequest(method, path);
        using var response = await hub.SendAsync(request, cancellation);
        await ExpectStatusAsync(response, HttpStatusCode.NoContent, cancellation);
    }
}
