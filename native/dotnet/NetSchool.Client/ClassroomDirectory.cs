using System.Text.Json.Serialization;

namespace NetSchool.Client;

// null — Mesh domeni sozlanmagan, bo‘sh satr — standart domen.
public sealed record Site(Guid Id, string Name, string? MeshDomainId);
public sealed record Room(Guid Id, Guid SiteId, string Name);

internal sealed record SitesResponse(Site[] Sites);
internal sealed record RoomsResponse(Room[] Rooms);

public sealed partial class ClassroomClient
{
    public async Task<Site[]> GetSitesAsync(CancellationToken cancellation = default)
    {
        var response = await ReadAsync("/api/v1/sites", DirectoryJson.Default.SitesResponse, cancellation);
        var ids = new HashSet<Guid>();
        foreach (var site in response.Sites)
        {
            if (site == null || site.Id == Guid.Empty || !ids.Add(site.Id))
                throw new InvalidDataException("Hub filiallar ro‘yxatida yaroqsiz yoki takroriy identifikator qaytardi.");
        }
        return response.Sites;
    }

    public async Task<Room[]> GetRoomsAsync(Guid siteId, CancellationToken cancellation = default)
    {
        if (siteId == Guid.Empty) throw new ArgumentException("Filial identifikatori kerak.", nameof(siteId));
        var response = await ReadAsync($"/api/v1/sites/{siteId:D}/rooms", DirectoryJson.Default.RoomsResponse, cancellation);
        var ids = new HashSet<Guid>();
        foreach (var room in response.Rooms)
        {
            if (room == null || room.SiteId != siteId || room.Id == Guid.Empty || !ids.Add(room.Id))
                throw new InvalidDataException("Hub tanlangan filial uchun yaroqsiz xonalar ro‘yxatini qaytardi.");
        }
        return response.Rooms;
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, RespectNullableAnnotations = true,
    RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false)]
[JsonSerializable(typeof(SitesResponse))]
[JsonSerializable(typeof(RoomsResponse))]
internal partial class DirectoryJson : JsonSerializerContext;
