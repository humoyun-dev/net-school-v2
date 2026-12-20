#:project ../../native/dotnet/NetSchool.Client/NetSchool.Client.csproj

using System.Net;
using System.Text;
using System.Text.Json;
using NetSchool.Client;

using var cases = JsonDocument.Parse(File.ReadAllText(args.Single()));
foreach (var sample in cases.RootElement.EnumerateObject())
{
    var body = sample.Value.GetProperty("body");
    using var hub = Client(sample.Value.GetProperty("http").GetInt32(), body.GetRawText());
    var actual = await HubHealth.ReadAsync(hub);
    var expected = new HubHealth(body.GetProperty("status").GetString()!, body.GetProperty("db").GetString()!,
        body.GetProperty("mesh").GetString()!, body.GetProperty("central").GetString()!);
    if (actual != expected)
        throw new InvalidDataException(sample.Name);
}
using (var inconsistent = Client(200, cases.RootElement.GetProperty("dbDown").GetProperty("body").GetRawText()))
{
    try
    {
        await HubHealth.ReadAsync(inconsistent);
        throw new InvalidDataException("HTTP 200 va db=down rad etilishi kerak.");
    }
    catch (JsonException) { }
}
Console.WriteLine($".NET: {cases.RootElement.EnumerateObject().Count()} ta v1 namunasi tekshirildi.");

static HttpClient Client(int status, string body) =>
    new(new FixtureResponse(status, body)) { BaseAddress = new Uri("https://hub.test") };

sealed class FixtureResponse(int status, string body) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
    {
        if (request.Method != HttpMethod.Get || request.RequestUri != new Uri("https://hub.test/api/v1/healthz"))
            throw new InvalidDataException("v1 so‘rov manzili yoki usuli xato.");
        return Task.FromResult(new HttpResponseMessage((HttpStatusCode)status)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        });
    }
}
