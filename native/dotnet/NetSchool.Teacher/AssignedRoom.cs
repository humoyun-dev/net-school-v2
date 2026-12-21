using System.IO;
using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed record AssignedRoom(Guid Id, Guid? SiteId, string Label)
{
    // Katalogda yo‘q eski xona uchun filialni taxmin qilmaymiz. Uni faol dars va rol tasdiqlashi kerak.
    internal bool Matches(SessionProfile account, Lesson target) =>
        !account.User.MustChangePassword && account.RoomIds.Contains(Id) && target.RoomId == Id &&
        (SiteId == null || SiteId == target.SiteId) &&
        account.Assignments.Any(a => a.Role == "teacher" && a.SiteId == target.SiteId);

    internal static async Task<AssignedRoom[]> LoadAsync(ClassroomClient hub, SessionProfile account, CancellationToken token)
    {
        var assigned = account.RoomIds.ToHashSet();
        var teacherSites = account.Assignments.Where(a => a.Role == "teacher" && a.SiteId.HasValue)
            .Select(a => a.SiteId!.Value).Distinct().ToArray();
        if (account.User.MustChangePassword || assigned.Count == 0 || teacherSites.Length == 0) return [];

        var siteNames = (await hub.GetSitesAsync(token)).ToDictionary(s => s.Id, s => s.Name);
        var siteLabels = Disambiguate(teacherSites.ToDictionary(id => id,
            id => DisplayName(siteNames.GetValueOrDefault(id), $"Filial ID: {id:D}")));
        var found = new Dictionary<Guid, AssignedRoom>();
        foreach (var siteId in teacherSites)
        {
            foreach (var room in await hub.GetRoomsAsync(siteId, token))
            {
                if (!assigned.Contains(room.Id)) continue;
                var name = DisplayName(room.Name, $"Xona ID: {room.Id:D}");
                if (!found.TryAdd(room.Id, new(room.Id, siteId, $"{siteLabels[siteId]} · {name}")))
                    throw new InvalidDataException("Xona bir nechta filialda qaytarildi.");
            }
        }
        token.ThrowIfCancellationRequested();
        var choices = account.RoomIds.Distinct().Select(id => found.GetValueOrDefault(id) ??
            new AssignedRoom(id, null, $"Xona ID: {id:D}")).ToArray();
        var roomLabels = Disambiguate(choices.ToDictionary(r => r.Id, r => r.Label));
        return choices.Select(r => r with { Label = roomLabels[r.Id] }).ToArray();
    }

    internal static string DisplayName(string? name, string fallback)
    {
        if (name == null) return fallback;
        var chars = name.Select(c => char.IsControl(c) || c is '\u2028' or '\u2029' ? ' ' : c);
        var line = string.Join(' ', new string(chars.ToArray()).Split(' ', StringSplitOptions.RemoveEmptyEntries));
        return string.IsNullOrWhiteSpace(line) ? fallback : line;
    }

    internal static Dictionary<Guid, string> Disambiguate(Dictionary<Guid, string> labels)
    {
        var comparer = StringComparer.OrdinalIgnoreCase;
        var duplicates = labels.Values.CountBy(label => label, comparer).Where(g => g.Value > 1)
            .Select(g => g.Key).ToHashSet(comparer);
        var result = new Dictionary<Guid, string>();
        var used = new HashSet<string>(comparer);
        foreach (var (id, original) in labels)
        {
            var label = duplicates.Contains(original) ? $"{original} ({id:D})" : original;
            // Katalogdagi nomning o‘zi ham qavs ichidagi ID bilan tugashi mumkin.
            while (!used.Add(label)) label += $" ({id:D})";
            result.Add(id, label);
        }
        return result;
    }
}
