using System.Net;
using System.Text;

namespace NetSchool.Device;

public sealed record SetupArgs(string Hub, string? CaPath, bool NoMeshAgent, bool Quiet, bool Force)
{
    public const string Usage = "usage: setup --hub <https-origin> [--ca <mutlaq pem yo'li>] [--force] [--no-meshagent] [--quiet] [--token-stdin] [--recordings C|D] [--replace-legacy]\n" +
        "  token: NETSCHOOL_ENROLL_TOKEN muhit o'zgaruvchisi yoki stdin (--token-stdin)";

    // Videolar diski ('C' yoki 'D'); null — avvalgi tanlov qoladi (birinchi marta: xizmat o'zi tanlaydi).
    public string? Recordings { get; init; }
    // Eski NetSchool (Go helper, Electron) ni olib tashlash.
    public bool ReplaceLegacy { get; init; }

    // null: noto'g'ri foydalanish. `--ca` mutlaq: joriy papkadagi qo'yilgan fayl ishonchli ildizga aylanmasin.
    public static SetupArgs? Parse(string[] args, out bool tokenFromStdin)
    {
        tokenFromStdin = false;
        string? hub = null, ca = null, recordings = null;
        bool noMeshAgent = false, quiet = false, force = false, replace = false;
        for (var i = 0; i < args.Length; i++)
        {
            var value = i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal) ? args[i + 1] : null;
            if (args[i] == "--no-meshagent") noMeshAgent = true;
            else if (args[i] == "--quiet") quiet = true;
            else if (args[i] == "--force") force = true;
            else if (args[i] == "--replace-legacy") replace = true;
            else if (args[i] == "--recordings" && value is "C" or "D") (recordings, i) = (value, i + 1);
            else if (args[i] == "--token-stdin") tokenFromStdin = true;
            else if (args[i] == "--hub" && value != null) (hub, i) = (value, i + 1);
            else if (args[i] == "--ca" && value != null && Path.IsPathFullyQualified(value)) (ca, i) = (value, i + 1);
            else return null;
        }
        return hub != null && hub.StartsWith("https://", StringComparison.Ordinal) ? new(hub, ca, noMeshAgent, quiet, force) { Recordings = recordings, ReplaceLegacy = replace } : null;
    }
}

// O'rnatishning Windows qismi (`SetupSystem`; sinovda soxta).
public interface ISetupSystem
{
    bool IsAdmin();
    // Go helper yoki Electron turibdi (yoki aniqlab bo'lmadi): mashina kataloglari ularniki, o'tish alohida yo'l (Task 18).
    bool LegacyStackPresent();
    // Eski stekning ro'yxatdan o'tishi yangi mijozga ham yaraydi: katalog himoyalangan, qurilma va helper kalitlari o'qiladi.
    bool LegacyEnrollmentUsable();
    // Eski stek turganda olingan yangi ro'yxatdan o'tish uchun alohida himoyalangan joy.
    EnrollmentStore PendingStore();
    void DropPendingStore();
    // Eski stekni to'xtatadi, qo'ygan cheklovlarini qaytaradi va o'chiradi. Videolar va profil qoladi.
    Task RemoveLegacyAsync();
    // Videolar diskini eslab qoladi. Tanlov o'zgargan bo'lsa Changed; diskka yozib bo'lmasa Problem (yozuv C: da saqlanadi).
    (bool Changed, string? Problem) UseRecordingDrive(string drive);
    // `%ProgramData%\NetSchool` himoyalanadi: oldindan yaratilgan ishonchsiz katalog chetga olinadi (undagiga ishonilmaydi).
    void SecureDataRoot();
    Task TrustCaAsync(string pem);
    // Xizmat SYSTEM, avtomatik start, DACL va recovery bilan ishlayotgan bo'ladi; `restart` — yangi identitet o'qilsin.
    Task EnsureServiceAsync(bool restart);
    bool MeshAgentInstalled();
    // O'rnatilgan MeshAgent NetSchool'niki bo'lsa u ulanadigan server (`ServerID`); begona agent yoki aniqlab bo'lmasa null.
    string? MeshAgentServer();
    // Vaqtinchalik MeshAgent joyi: faqat administrator yozadi va AppLocker bloklamaydi (`%ProgramFiles%` ostida).
    string StagingRoot { get; }
    // Eskisi turgan bo'lsa avval u olib tashlanadi.
    Task InstallMeshAgentAsync(string path);
    Task DelayAsync(TimeSpan delay);
}

// Bir qadamli o'rnatish (Companion `core/setup.ts` va `cli/setup.ts`, ADR 0031). Har qadam takrorlansa xavfsiz; bajarilgani
// o'tkaziladi. Chiqish kodlari: 0 tayyor; 1 bog'lash qo'lda; 2 foydalanish yoki administrator emas; 3 hub/TLS/tarmoq;
// 4 token rad etildi yoki allaqachon ro'yxatdan o'tgan; 5 MeshAgent; 6 NetSchool xizmati. Token hech qachon chiqarilmaydi.
public static class Setup
{
    public const int BindAttempts = 12;
    public static readonly TimeSpan BindInterval = TimeSpan.FromSeconds(10);
    private const long MaxAgentBytes = 64 * 1024 * 1024;

    private enum Bind { Bound, NotFound, Ambiguous, Error, Unreachable }

    public static async Task<int> RunAsync(SetupArgs args, string? token, ISetupSystem system, EnrollmentStore store, string? machineGuid,
        Action<string> output, Action<string> error)
    {
        Action<string> log = args.Quiet ? _ => { } : output;
        if (!system.IsAdmin())
        {
            error("administrator huquqi kerak: setup'ni administrator sifatida ishga tushiring");
            return 2;
        }
        if (!args.ReplaceLegacy || !system.LegacyStackPresent()) return await InstallAsync(args, token, system, store, machineGuid, false, log, error);
        if (await ReplaceLegacy(args, token, system, store, machineGuid, log, error) is { } refused) return refused;
        var code = 6;
        try { return code = await InstallAsync(args, token, system, store, machineGuid, true, log, error); }
        finally
        {
            // Eskisi yo'q, yangisi to'xtatilgan: keyingi qadam yiqilsa ham kompyuter mijozsiz qolmasin.
            if (code != 0)
                try { await system.EnsureServiceAsync(restart: false); }
                catch (Exception e) { error($"NetSchool xizmati yoqilmadi: {e.Message}"); }
        }
    }

    // `replaced` — eski stek hozirgina olib tashlandi: SCM uning qaydini biroz ushlab turishi mumkin, u qayta tekshirilmaydi.
    private static async Task<int> InstallAsync(SetupArgs args, string? token, ISetupSystem system, EnrollmentStore store, string? machineGuid,
        bool replaced, Action<string> log, Action<string> error)
    {
        if (!replaced && system.LegacyStackPresent())
        {
            error("bu kompyuterda eski NetSchool (Go helper yoki Electron Companion) bor yoki buni aniqlab bo'lmadi: setup uni almashtirmaydi va o'zgartirmaydi");
            return 6;
        }
        // Mashina kataloglari o'qilishidan OLDIN: aks holda begona yaratgan katalogdagi "profil" ro'yxatdan o'tgan deb olinardi.
        try { system.SecureDataRoot(); }
        catch (Exception e)
        {
            error($"%ProgramData%\\NetSchool himoyalanmadi: {e.Message}");
            return 6;
        }
        var adopted = false;
        if (args.ReplaceLegacy)
            try
            {
                var pending = system.PendingStore();
                if (TryOrigin(pending) == args.Hub.TrimEnd('/'))
                {
                    var known = true;
                    try { known = replaced || await KnownAsync(pending.Load()!); }
                    catch (HubException) { }
                    if (known) store.Adopt(pending);
                    adopted = known;
                }
                system.DropPendingStore();
            }
            catch (Exception e)
            {
                error($"ro'yxatdan o'tish yozilmadi: {e.Message}. O'rnatuvchini qayta ishga tushiring");
                return 6;
            }
        var stored = store.Exists;
        var enrolled = adopted || (stored && !args.Force);
        if (!enrolled && string.IsNullOrEmpty(token))
        {
            error(stored
                ? "--force bilan qayta ro'yxatdan o'tish uchun --token yoki NETSCHOOL_ENROLL_TOKEN kerak"
                : "--token yoki NETSCHOOL_ENROLL_TOKEN kerak (kompyuter hali ro'yxatdan o'tmagan)");
            return 2;
        }

        HubClient? client = null;
        // Saqlangan identitet bilan imzolangan mijoz (saqlangan CA; TLS tekshiruvi hech qachon o'chirilmaydi).
        HubClient Hub()
        {
            if (client != null) return client;
            var profile = store.Load() ?? throw new ProfileException("kompyuter ro'yxatdan o'tmagan");
            var clock = new DeviceClock();
            return client = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs));
        }

        try
        {
            if (enrolled && TryOrigin(store) is { } saved && saved != args.Hub.TrimEnd('/'))
                error($"ogohlantirish: kompyuter boshqa hubda ({saved}) ro'yxatdan o'tgan; setup shuni ishlatadi. Yangi hubga o'tish uchun --force bilan qayta ishga tushiring");

            string? ca = null;
            if (args.CaPath != null)
            {
                try
                {
                    // Bir marta o'qiladi: ishonchli ildizga qo'shilgan va hubga biriktirilgan sertifikat bitta matn.
                    ca = Enrollment.ReadCaFile(args.CaPath);
                    Enrollment.CheckCaPem(ca);
                    await system.TrustCaAsync(ca);
                }
                catch (Exception e)
                {
                    error($"hub sertifikatini (--ca) qo'shib bo'lmadi: {args.CaPath} ({e.Message})");
                    return 3;
                }
                log("[ok] hub sertifikati ishonchli ildizlarga qo'shildi");
            }

            if (enrolled)
            {
                // Mahalliy holat eskirgan bo'lishi mumkin (kompyuter panelda chiqarilgan): "tayyor" deb yolg'on 0 qaytarilmaydi.
                try { await Hub().SendRawAsync(HttpMethod.Post, "/api/v1/device/heartbeat", "{}"u8.ToArray(), HubCall.Default, default); }
                catch (HubException e) when (e is { Kind: HubErrorKind.Http, Status: (int)HttpStatusCode.Unauthorized })
                {
                    error("hub bu kompyuterni tanimaydi (panelda chiqarilgan yoki kaliti mos emas): panelda yangi kod olib, qayta ulang (buyruq satrida: --token ... --force)");
                    return 4;
                }
                catch (Exception e) when (e is HubException or ProfileException)
                {
                    error("ogohlantirish: ro'yxatdan o'tishni hubda tekshirib bo'lmadi (tarmoq, TLS yoki mahalliy holat)");
                }
                log("[o'tkazildi] kompyuter allaqachon ro'yxatdan o'tgan");
            }
            else
            {
                try
                {
                    await Enrollment.EnrollAsync(new EnrollRequest(args.Hub, token!, ca, Dns.GetHostName(), Enrollment.Arch,
                        Enrollment.MachineId(machineGuid), args.Force), store);
                }
                catch (EnrollException e)
                {
                    error(e.Message);
                    if (e.ExitCode == 4)
                        error("ro'yxatdan o'tish rad etildi. Kompyuter avval ro'yxatdan o'tgan bo'lsa: panelda eski qurilmani chiqarib tashlang va setup'ni --force bilan qayta ishga tushiring");
                    return e.ExitCode;
                }
                log("[ok] kompyuter ro'yxatdan o'tdi");
            }

            try
            {
                // MSI xizmatni ro'yxatdan o'tishdan oldin qayd etadi: "o'rnatilgan" helper sozlamalari borligini bildirmaydi.
                if (enrolled) store.ConfigureHelper();
                var moved = false;
                if (args.Recordings is { } drive)
                {
                    (moved, var problem) = system.UseRecordingDrive(drive);
                    if (problem != null) error($"ogohlantirish: videolar diski {drive}: ga o'tmadi, avvalgi joyda saqlanadi ({problem})");
                    else log($"[ok] videolar diski: {drive}:");
                }
                await system.EnsureServiceAsync(restart: !enrolled || adopted || moved);
            }
            catch (Exception e)
            {
                error($"NetSchool xizmati o'rnatilmadi: {e.Message}. Mahalliy holat eskirgan bo'lsa panelda eski qurilmani chiqaring va setup'ni --token ... --force bilan qayta ishga tushiring");
                return 6;
            }
            log("[ok] NetSchool xizmati o'rnatildi va ishlayapti");

            if (args.NoMeshAgent)
            {
                log("[o'tkazildi] MeshAgent va bog'lash (--no-meshagent)");
                return 0;
            }
            // Avvaldan turgan agent boshqa (yoki qayta qurilgan) hubniki bo'lishi mumkin: hub uni ko'rmasa bir marta solishtiriladi.
            var oldServer = system.MeshAgentInstalled() ? system.MeshAgentServer() : null;
            if (system.MeshAgentInstalled()) log("[o'tkazildi] MeshAgent allaqachon o'rnatilgan");
            else
            {
                if (await InstallAgent(system, Hub, null, error) is { } failed) return failed;
                log("[ok] MeshAgent o'rnatildi");
            }

            var result = Bind.NotFound;
            for (var attempt = 1; attempt <= BindAttempts; attempt++)
            {
                result = await AutoBind(Hub, error);
                if (result == Bind.Bound)
                {
                    log("[ok] MeshAgent qurilmaga bog'landi");
                    return 0;
                }
                if (result is not (Bind.NotFound or Bind.Unreachable))
                {
                    error(result == Bind.Ambiguous
                        ? "MeshAgent tugunini aniq topib bo'lmadi (bir nechta mos tugun): panelda qo'lda bog'lang"
                        : "Avtomatik bog'lash xato berdi: panelda qo'lda bog'lang");
                    return 1;
                }
                if (result == Bind.NotFound && oldServer != null)
                {
                    var swap = await InstallAgent(system, Hub, oldServer, error);
                    oldServer = null;
                    // Eskisi olib tashlanib, yangisi o'rnatilmagan: bog'laydigan narsa yo'q.
                    if (swap is { } code && !system.MeshAgentInstalled()) return code;
                }
                if (attempt < BindAttempts) await system.DelayAsync(BindInterval);
            }
            if (result == Bind.Unreachable)
            {
                error("hubga ulanib bo'lmadi: avtomatik bog'lash bajarilmadi (tarmoq/TLS), qayta urinib ko'ring yoki panelda qo'lda bog'lang");
                return 3;
            }
            error("MeshAgent hubda ko'rinmadi (taxminan 2 daqiqa): panelda qo'lda bog'lang");
            return 1;
        }
        finally
        {
            client?.Dispose();
        }
    }

    // Eski NetSchool faqat yangisi hubga kira olishi isbotlangach olib tashlanadi: hub saqlangan kalitni taniydi yoki yangi kodni qabul
    // qildi (yangi ro'yxatdan o'tish avval alohida papkaga yoziladi). Aks holda hech narsa o'chirilmaydi. null — olib tashlandi.
    private static async Task<int?> ReplaceLegacy(SetupArgs args, string? token, ISetupSystem system, EnrollmentStore store, string? machineGuid,
        Action<string> log, Action<string> error)
    {
        const string kept = "eski NetSchool'dan hech narsa o'chirilmadi";
        try
        {
            string? ca = null;
            if (args.CaPath != null)
            {
                ca = Enrollment.ReadCaFile(args.CaPath);
                Enrollment.CheckCaPem(ca);
                await system.TrustCaAsync(ca);
            }
            // Oldingi urinish kodni ishlatib, keyin uzilgan bo'lsa yangi kod kerak emas.
            var pending = system.PendingStore();
            if (TryOrigin(pending) != args.Hub.TrimEnd('/') || !await KnownAsync(pending.Load()!))
            {
                system.DropPendingStore();
                pending = system.PendingStore();
                DeviceProfile? profile = null;
                try { if (!args.Force && system.LegacyEnrollmentUsable()) profile = store.Load(); }
                catch (ProfileException) { }
                if (profile != null)
                {
                    if (!await KnownAsync(profile))
                    {
                        error($"hub bu kompyuterni tanimaydi: yangi kod bilan qayta ulang; {kept}");
                        return 4;
                    }
                }
                else if (string.IsNullOrEmpty(token))
                {
                    error($"eski NetSchool'ning ro'yxatdan o'tishini saqlab bo'lmaydi: yangi kod kerak (kompyuter panelda bo'lsa, avval uni chiqarib tashlang); {kept}");
                    return 2;
                }
                else
                    await Enrollment.EnrollAsync(new EnrollRequest(args.Hub, token, ca, Dns.GetHostName(), Enrollment.Arch,
                        Enrollment.MachineId(machineGuid), Force: true), pending);
            }
        }
        catch (EnrollException e)
        {
            error($"{e.Message}; {kept}");
            if (e.ExitCode == 4) error("kod eskirgan bo'lsa yangisini oling; kompyuter panelda allaqachon bo'lsa, avval uni chiqarib tashlang");
            return e.ExitCode;
        }
        catch (Exception e)
        {
            error($"hub tekshirilmadi ({e.Message}); {kept}");
            return 3;
        }
        try { await system.RemoveLegacyAsync(); }
        catch (Exception e)
        {
            error($"eski NetSchool to'liq olib tashlanmadi: {e.Message}. O'rnatuvchini qayta ishga tushiring");
            return 6;
        }
        log("[ok] eski NetSchool olib tashlandi, videolar saqlandi");
        return null;
    }

    // Hub shu identitetni taniydimi; tarmoq va TLS xatosi istisno beradi.
    private static async Task<bool> KnownAsync(DeviceProfile profile)
    {
        var clock = new DeviceClock();
        using var hub = new HubClient(profile.HubOrigin, profile.CaPem, new RequestSigner(profile.Key, profile.DeviceId, null, () => clock.WallMs));
        try { await hub.SendRawAsync(HttpMethod.Post, "/api/v1/device/heartbeat", "{}"u8.ToArray(), HubCall.Default, default); }
        catch (HubException e) when (e is { Kind: HubErrorKind.Http, Status: (int)HttpStatusCode.Unauthorized }) { return false; }
        return true;
    }

    private static string? TryOrigin(EnrollmentStore store)
    {
        try { return store.Load()?.HubOrigin.GetLeftPart(UriPartial.Authority); }
        catch (ProfileException) { return null; }
    }

    // Yuklashdagi 409 sabablari (`reason`, yo'q bo'lsa `code`).
    private static readonly Dictionary<string, string> Refusals = new()
    {
        ["mesh_domain_required"] = "hub MeshAgent bera olmaydi: bu bino uchun MeshCentral domeni sozlanmagan (hub administratoriga murojaat qiling)",
        ["mesh_domain_unsupported"] = "hub bu binoning MeshCentral domeni uchun MeshAgent bermaydi: MeshAgent'ni shu domenning MeshCentral'idan qo'lda o'rnating va panelda bog'lang (hub administratoriga murojaat qiling); setup'ni --no-meshagent bilan ishga tushiring",
        ["capability_unavailable"] = "hub MeshAgent bera olmaydi (MeshCentral sozlanmagan): hub administratoriga murojaat qiling",
    };

    // null — o'rnatildi; aks holda chiqish kodi. Yuklangan fayl har holda o'chiriladi. `oldServer` — turgan agentning serveri:
    // hub bergan agent ham shu serverga ulansa almashtirilmaydi.
    private static async Task<int?> InstallAgent(ISetupSystem system, Func<HubClient> hub, string? oldServer, Action<string> error)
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
            if (oldServer != null && File.ReadAllBytes(file).AsSpan().IndexOf(Encoding.ASCII.GetBytes($"ServerID={oldServer}")) >= 0) return null;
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

    private static async Task<Bind> AutoBind(Func<HubClient> hub, Action<string> error)
    {
        try
        {
            await hub().SendRawAsync(HttpMethod.Post, "/api/v1/device/mesh-binding/auto", null, HubCall.Default, default);
            return Bind.Bound;
        }
        catch (HubException e) when (e is { Status: 409, Reason: "mesh_node_not_found" }) { return Bind.NotFound; }
        catch (HubException e) when (e is { Status: 409, Reason: "mesh_node_ambiguous" }) { return Bind.Ambiguous; }
        catch (HubException e) when (e is { Status: 409, Reason: "device_bound_elsewhere" })
        {
            error("bu MeshAgent tuguni boshqa qurilmaga bog'langan");
            return Bind.Error;
        }
        // Tarmoq, TLS, timeout, 5xx va 429 (hub band) — vaqtinchalik.
        catch (HubException e) when (e.Kind != HubErrorKind.Http || e.Status is >= 500 or 429) { return Bind.Unreachable; }
        catch (Exception e) when (e is HubException or ProfileException)
        {
            error($"avtomatik bog'lash so'rovi xato berdi ({(e is HubException h ? $"{h.Code} {h.Reason}".Trim() : e.Message)})");
            return Bind.Error;
        }
    }
}
