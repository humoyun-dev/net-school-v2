using System.Net;
using System.Text;
using NetSchool.Device.Helper;

namespace NetSchool.Device;

// Kompyuterdagi MeshAgent (Windows'da `SetupSystem`; sinovda soxta).
public interface IMeshAgentHost
{
    bool MeshAgentInstalled();
    // O'rnatilgan MeshAgent NetSchool'niki bo'lsa u ulanadigan server va guruh (`.msh` dagi `ServerID=…`, `MeshID=…` qatorlari);
    // begona agent yoki aniqlab bo'lmasa null.
    string[]? MeshAgentIdentity();
    // Vaqtinchalik MeshAgent joyi: faqat administrator yozadi va AppLocker bloklamaydi (`%ProgramFiles%` ostida).
    string StagingRoot { get; }
    // Eskisi turgan bo'lsa avval u olib tashlanadi.
    Task InstallMeshAgentAsync(string path);
    // Almashtirilgan, lekin Windows qayta yongach ishlaydigan nom; bunday nom bo'lmasa null. Bu paytda agent eski nom bilan
    // ko'rinardi va hub uni boshqa (nusxa) kompyuterga bog'lashi mumkin edi: MeshAgent'ga tegilmaydi.
    string? PendingName();
}

public enum MeshBind { Bound, NotFound, Ambiguous, Error, Unreachable }

// Setup va xizmat orasidagi qayd: MeshAgent ishi tugaganmi. Fayl ochiq turganda ikkinchi jarayon kira olmaydi, ya'ni ikkalasi bir
// vaqtda o'rnatmaydi; jarayon o'lsa qulfni tizim ochadi, qayd esa qoladi.
public sealed class MeshState : IDisposable
{
    // Done — qayd yo'q bilan bir xil: bog'lashga tegilmaydi (administrator ataylab ajratgan bo'lishi mumkin).
    public const string Done = "", Pending = "pending", Skip = "skip";
    private readonly FileStream _file;

    private MeshState(FileStream file) => _file = file;

    // null: boshqa jarayon ishlayapti.
    public static MeshState? TryOpen(string path)
    {
        try { return new(new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)); }
        catch (IOException e) when (e is not (DirectoryNotFoundException or PathTooLongException)) { return null; }
    }

    public string Value
    {
        get
        {
            _file.Position = 0;
            using var reader = new StreamReader(_file, leaveOpen: true);
            return reader.ReadToEnd().Trim();
        }
        set
        {
            _file.SetLength(0);
            _file.Write(Encoding.ASCII.GetBytes(value));
            _file.Flush(true);
        }
    }

    public void Dispose() => _file.Dispose();
}

// Xizmatning o'zini tuzatishi: MeshAgent yo'q bo'lsa hubdan o'rnatadi, Setup tugata olmagan bog'lashni tugatadi. Shu tufayli hub
// yoki tarmoq vaqtincha ishlamagan payt o'rnatilgan kompyuterga qayta borish kerak emas.
public sealed class MeshRepair(IMeshService service, IMeshAgentHost host, Func<string> stateFile, Func<HubClient?> hub, IClock clock, Action<string> log) : IMeshService
{
    // Boshida kutiladi: Setup yoki yangilanish hozirgina tugagan bo'lishi mumkin. Hub qurilmaga soatiga 5 ta yuklash beradi.
    private const long StartMs = 120_000, BindMs = 15_000, InstallMs = 900_000, MaxMs = 4 * 3_600_000;
    // Tasodifiy qo'shimcha: birga yongan yuzlab kompyuter hubga bir lahzada murojaat qilmaydi.
    private long _next = clock.MonotonicMs + StartMs + Random.Shared.Next((int)StartMs / 2), _wait;
    private long _swapAt;
    private bool _compared;

    public Task RestartAsync() => service.RestartAsync();

    public Task<string> CheckAsync() => Task.Run(async () =>
    {
        if (clock.MonotonicMs >= _next && hub() is { } client)
            try { await RepairAsync(client); }
            catch (Exception e)
            {
                log($"MeshAgent tuzatilmadi: {e.Message}");
                Later(InstallMs);
            }
        return await service.CheckAsync();
    });

    private async Task RepairAsync(HubClient client)
    {
        if (host.PendingName() is { } name)
        {
            log($"MeshAgent kutmoqda: kompyuterning yangi nomi ({name}) uchun Windows'ni qayta yoqish kerak");
            Later(InstallMs);
            return;
        }
        using var state = MeshState.TryOpen(stateFile());
        if (state == null || state.Value == MeshState.Skip) return;
        if (!host.MeshAgentInstalled())
        {
            state.Value = MeshState.Pending;
            if (await MeshSetup.InstallAsync(host, () => client, null, log) != null)
            {
                Later(InstallMs);
                return;
            }
            log("MeshAgent o'rnatildi");
            (_wait, _compared) = (0, true);
        }
        if (state.Value != MeshState.Pending) return;
        var result = await MeshSetup.BindAsync(() => client, log);
        if (result == MeshBind.Bound)
        {
            state.Value = MeshState.Done;
            _wait = 0;
            log("MeshAgent qurilmaga bog'landi");
            return;
        }
        // Turgan agent boshqa hub yoki binoniki bo'lishi mumkin (Setup solishtirishga ulgurmagan).
        // Yuklab bo'lmasa bog'lash baribir tez-tez urinadi: agent to'g'ri bo'lib, shunchaki hali ulanmagan bo'lishi mumkin.
        if (result == MeshBind.NotFound && !_compared && clock.MonotonicMs >= _swapAt && host.MeshAgentIdentity() is { } old)
        {
            _compared = await MeshSetup.InstallAsync(host, () => client, old, log) == null;
            _swapAt = clock.MonotonicMs + InstallMs;
            if (_compared) _wait = 0;
        }
        Later(BindMs);
    }

    private void Later(long first)
    {
        _wait = Math.Min(Math.Max(2 * _wait, first), MaxMs);
        _next = clock.MonotonicMs + _wait;
    }
}

// MeshAgent'ni hubdan o'rnatish va bog'lash (Setup va xizmat uchun bitta yo'l).
public static class MeshSetup
{
    private const long MaxAgentBytes = 64 * 1024 * 1024;

    // Yuklashdagi 409 sabablari (`reason`, yo'q bo'lsa `code`).
    private static readonly Dictionary<string, string> Refusals = new()
    {
        ["mesh_domain_required"] = "hub MeshAgent bera olmaydi: hub eski, u MeshAgent'ni faqat bitta binoga beradi (hubni yangilang)",
        ["mesh_domain_unsupported"] = "hub bu binoning MeshCentral domeni uchun MeshAgent bermaydi: MeshAgent'ni shu domenning MeshCentral'idan qo'lda o'rnating va panelda bog'lang (hub administratoriga murojaat qiling); setup'ni --no-meshagent bilan ishga tushiring",
        ["capability_unavailable"] = "hub MeshAgent bera olmaydi (MeshCentral sozlanmagan): hub administratoriga murojaat qiling",
    };

    // null — o'rnatildi; aks holda chiqish kodi. Yuklangan fayl har holda o'chiriladi. `old` — turgan agentning serveri va
    // guruhi: hub bergan agent ham aynan shularga ulansa almashtirilmaydi.
    public static async Task<int?> InstallAsync(IMeshAgentHost system, Func<HubClient> hub, string[]? old, Action<string> error)
    {
        string? folder = null;
        try
        {
            // Oldingi uzilgan urinishdan qolganlar.
            foreach (var stale in Directory.GetDirectories(system.StagingRoot, "meshagent-*")) Delete(stale);
            folder = Directory.CreateDirectory(Path.Combine(system.StagingRoot, $"meshagent-{Guid.NewGuid():N}")).FullName;
            var file = Path.Combine(folder, "meshagent.exe");
            await hub().DownloadAsync($"/api/v1/device/mesh-agent?arch={Enrollment.Arch}", file, MaxAgentBytes, default);
            // MeshCentral sozlamani (.msh) exe ichiga ochiq matn qilib joylaydi.
            if (old != null && await File.ReadAllBytesAsync(file) is var bytes && old.All(line => bytes.AsSpan().IndexOf(Encoding.ASCII.GetBytes(line)) >= 0)) return null;
            await system.InstallMeshAgentAsync(file);
            return null;
        }
        // 5xx, 429, tarmoq, TLS va timeout — hub xatosi (3); 409 va boshqa 4xx — hub MeshAgent bermaydi (5).
        catch (HubException e) when (e is { Kind: HubErrorKind.Http, Status: < 500 and not 429 })
        {
            error(e.Status == 409
                ? Refusals.GetValueOrDefault(e.Reason ?? e.Code ?? "", "hub MeshAgent bera olmaydi (imkoniyat yo'q yoki sozlanmagan): hub administratoriga murojaat qiling")
                : $"hub MeshAgent'ni bermadi ({e.Status})");
            return 5;
        }
        catch (HubException e)
        {
            error(e.Status == 429 ? "hub band (juda ko'p yuklash), keyinroq qayta urinib ko'ring" : $"hubga ulanib bo'lmadi ({e.Kind.ToString().ToLowerInvariant()})");
            return 3;
        }
        catch (Exception e)
        {
            error($"MeshAgent o'rnatilmadi: {e.Message}");
            return 5;
        }
        finally
        {
            if (folder != null) Delete(folder);
        }
    }

    private static void Delete(string folder)
    {
        try { Directory.Delete(folder, true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public static async Task<MeshBind> BindAsync(Func<HubClient> hub, Action<string> error)
    {
        try
        {
            await hub().SendRawAsync(HttpMethod.Post, "/api/v1/device/mesh-binding/auto", null, HubCall.Default, default);
            return MeshBind.Bound;
        }
        catch (HubException e) when (e is { Status: 409, Reason: "mesh_node_not_found" }) { return MeshBind.NotFound; }
        catch (HubException e) when (e is { Status: 409, Reason: "mesh_node_ambiguous" }) { return MeshBind.Ambiguous; }
        catch (HubException e) when (e is { Status: 409, Reason: "device_bound_elsewhere" })
        {
            error("bu MeshAgent tuguni boshqa qurilmaga bog'langan");
            return MeshBind.Error;
        }
        // Tarmoq, TLS, timeout, 5xx va 429 (hub band) — vaqtinchalik.
        catch (HubException e) when (e.Kind != HubErrorKind.Http || e.Status is >= 500 or 429) { return MeshBind.Unreachable; }
        catch (Exception e) when (e is HubException or ProfileException)
        {
            error($"avtomatik bog'lash so'rovi xato berdi ({(e is HubException h ? $"{h.Code} {h.Reason}".Trim() : e.Message)})");
            return MeshBind.Error;
        }
    }
}
