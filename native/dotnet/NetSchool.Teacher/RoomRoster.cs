using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed record RosterRow(string Name, string Companion, string Agent, Guid DeviceId = default);

internal sealed class RoomRoster
{
    private CancellationTokenSource? pending;

    internal void Cancel()
    {
        var previous = pending;
        pending = null;
        previous?.Cancel();
    }

    internal async Task RefreshAsync(ClassroomClient hub, SessionProfile account, AssignedRoom room, Guid? lessonSite,
        Func<bool> isCurrent, Action<RosterRow[], string> show, Action sessionExpired)
    {
        Cancel();
        using var request = new CancellationTokenSource();
        pending = request;
        bool Current() => pending == request && isCurrent();
        try
        {
            if (!Current()) return;
            show([], "Kompyuterlar ro‘yxati yuklanmoqda…");
            var teacherSites = account.Assignments.Where(a => a.Role == "teacher" && a.SiteId.HasValue)
                .Select(a => a.SiteId!.Value).ToHashSet();
            var site = room.SiteId ?? lessonSite;
            if (account.User.MustChangePassword || !account.RoomIds.Contains(room.Id) || teacherSites.Count == 0 ||
                (site.HasValue && !teacherSites.Contains(site.Value)))
                throw new InvalidDataException("Xona ruxsati tasdiqlanmadi.");

            var devices = await hub.GetRoomDevicesAsync(room.Id, request.Token);
            if (!Current()) return;
            site ??= devices.FirstOrDefault()?.SiteId;
            if (devices.Any(d => d.RoomId != room.Id || d.SiteId != site || !teacherSites.Contains(d.SiteId)))
                throw new InvalidDataException("Qurilma xonasi yoki filiali mos emas.");
            var labels = AssignedRoom.Disambiguate(devices.ToDictionary(d => d.Id,
                d => AssignedRoom.DisplayName(d.Hostname, $"Qurilma ID: {d.Id:D}")));
            var rows = devices.Select(d => new RosterRow(labels[d.Id], CompanionLabel(d.Companion.Presence),
                AgentLabel(d.Agent), d.Id)).OrderBy(r => r.Name, StringComparer.OrdinalIgnoreCase).ToArray();
            show(rows, rows.Length == 0 ? "Xonaga kompyuter biriktirilmagan." : $"Kompyuterlar soni: {rows.Length}.");
        }
        catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.Unauthorized)
        {
            if (Current()) sessionExpired();
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException or InvalidDataException or JsonException)
        {
            if (Current()) show([], "Kompyuterlar ro‘yxati yuklanmadi. Qayta urinish uchun darsni yangilang.");
        }
        finally
        {
            if (pending == request) pending = null;
        }
    }

    private static string CompanionLabel(string presence) => presence switch
    {
        "online" => "aloqada",
        "stale" => "so‘nggi xabar eskirgan",
        "never" => "hali xabar kelmagan",
        _ => throw new InvalidDataException("Noma’lum Companion holati.")
    };

    private static string AgentLabel(string agent) => agent switch
    {
        "online" => "aloqada",
        "offline" => "aloqada emas",
        "unknown" => "holati noma’lum",
        "unbound" => "bog‘lanmagan",
        _ => throw new InvalidDataException("Noma’lum MeshAgent holati.")
    };
}
