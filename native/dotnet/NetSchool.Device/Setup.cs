using System.Net;
using System.Text;

namespace NetSchool.Device;

public sealed record SetupArgs(string Hub, string? CaPath, bool NoMeshAgent, bool Quiet, bool Force)
{
    public const string Usage = "usage: setup --hub <https-origin> [--ca <mutlaq pem yo'li>] [--force] [--no-meshagent] [--quiet] [--token-stdin] [--recordings C|D] [--replace-legacy] [--name <kompyuter nomi>]\n" +
        "  token: NETSCHOOL_ENROLL_TOKEN muhit o'zgaruvchisi yoki stdin (--token-stdin)";

    // Videolar diski ('C' yoki 'D'); null — avvalgi tanlov qoladi (birinchi marta: xizmat o'zi tanlaydi).
    public string? Recordings { get; init; }
    // Eski NetSchool (Go helper, Electron) ni olib tashlash.
    public bool ReplaceLegacy { get; init; }
    // Kompyuterning yangi nomi (ro'yxatdan o'tishda); null — hozirgisi qoladi. Shaklini Setup.exe tekshiradi (`SetupOptions.ValidName`).
    public string? Name { get; init; }

    // null: noto'g'ri foydalanish. `--ca` mutlaq: joriy papkadagi qo'yilgan fayl ishonchli ildizga aylanmasin.
    public static SetupArgs? Parse(string[] args, out bool tokenFromStdin)
    {
        tokenFromStdin = false;
        string? hub = null, ca = null, recordings = null, name = null;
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
            else if (args[i] == "--name" && value != null) (name, i) = (value, i + 1);
            else if (args[i] == "--ca" && value != null && Path.IsPathFullyQualified(value)) (ca, i) = (value, i + 1);
            else return null;
        }
        return hub != null && hub.StartsWith("https://", StringComparison.Ordinal) ? new(hub, ca, noMeshAgent, quiet, force) { Recordings = recordings, ReplaceLegacy = replace, Name = name } : null;
    }
}

// O'rnatishning Windows qismi (`SetupSystem`; sinovda soxta).
public interface ISetupSystem : IMeshAgentHost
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
    // Yangi nom Windows qayta yongach ishlaydi (`PendingName`).
    void RenameComputer(string name);
    Task TrustCaAsync(string pem);
    // Xizmat SYSTEM, avtomatik start, DACL va recovery bilan ishlayotgan bo'ladi; `restart` — yangi identitet o'qilsin.
    Task EnsureServiceAsync(bool restart);
    // `MeshState` fayli (xizmatning himoyalangan katalogida).
    string MeshStateFile { get; }
    Task DelayAsync(TimeSpan delay);
}

// Bir qadamli o'rnatish (Companion `core/setup.ts` va `cli/setup.ts`, ADR 0031). Har qadam takrorlansa xavfsiz; bajarilgani
// o'tkaziladi. Chiqish kodlari: 0 tayyor; 1 bog'lash qo'lda; 2 foydalanish yoki administrator emas; 3 hub/TLS/tarmoq;
// 4 token rad etildi yoki allaqachon ro'yxatdan o'tgan; 5 MeshAgent; 6 NetSchool xizmati yoki kompyuter nomi; 3010 tayyor, yangi
// nom uchun Windows qayta yonishi kerak. Token hech qachon chiqarilmaydi.
public static class Setup
{
    public const int BindAttempts = 12;
    public static readonly TimeSpan BindInterval = TimeSpan.FromSeconds(10);
    // Tarmoq bir lahza uzilsa kod bekorga ketmasin: xuddi shu kalit va kod bilan takrorlash xavfsiz (ADR 0005).
    public const int EnrollAttempts = 3;
    private const int RestartRequired = 3010;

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
                string? name = null;
                for (var attempt = 1; ; attempt++)
                    try
                    {
                        name ??= Name(args, system, log);
                        await Enrollment.EnrollAsync(new EnrollRequest(args.Hub, token!, ca, name, Enrollment.Arch,
                            Enrollment.MachineId(machineGuid), args.Force), store);
                        break;
                    }
                    // Sertifikat xatosi o'z-o'zidan o'tmaydi: u darhol aytiladi.
                    catch (EnrollException e) when (attempt < EnrollAttempts && e is { ExitCode: 3, InnerException: HubException { Kind: not HubErrorKind.Tls } })
                    {
                        log($"hub javob bermadi, qayta urinilmoqda ({attempt + 1}/{EnrollAttempts})");
                        await system.DelayAsync(BindInterval);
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

            using var state = await OpenStateAsync(system, log);
            if (state == null)
            {
                error("MeshAgent'ni hozir NetSchool xizmati o'rnatmoqda: birozdan keyin panelda tekshiring");
                return 5;
            }
            var restart = system.PendingName() != null;
            if (args.NoMeshAgent)
            {
                state.Value = MeshState.Skip;
                log("[o'tkazildi] MeshAgent va bog'lash (--no-meshagent)");
                return restart ? RestartRequired : 0;
            }
            // Shu yerda tugamasa (yoki Setup yopilib qolsa) xizmat davom ettiradi (`MeshRepair`).
            state.Value = MeshState.Pending;
            if (restart)
            {
                log("[keyin] MeshAgent Windows qayta yongach yangi nom bilan o'zi o'rnatiladi");
                return RestartRequired;
            }
            var code = await InstallMeshAsync(system, Hub, log, error);
            if (code == 0) state.Value = MeshState.Done;
            else error("masofadan boshqarish hali tayyor emas: kompyuter o'zi qayta urinib ko'radi");
            return code;
        }
        finally
        {
            client?.Dispose();
        }
    }

    // Nom kod yuborilishidan OLDIN almashtiriladi: Windows rad etsa kod bekorga ketmaydi. Hub kompyuterni yangi nomi bilan yozadi.
    private static string Name(SetupArgs args, ISetupSystem system, Action<string> log)
    {
        if (args.Name is not { } name) return system.PendingName() ?? Dns.GetHostName();
        try { system.RenameComputer(name); }
        catch (Exception e) { throw new EnrollException(6, $"kompyuter nomi o'zgarmadi: {e.Message}", e); }
        log($"[ok] kompyuter nomi: {name}");
        return name;
    }

    // Xizmat ayni damda MeshAgent bilan band bo'lsa kutiladi: ikkalasi bir vaqtda o'rnatmasin.
    private static async Task<MeshState?> OpenStateAsync(ISetupSystem system, Action<string> log)
    {
        for (var attempt = 0; ; attempt++)
        {
            if (MeshState.TryOpen(system.MeshStateFile) is { } state) return state;
            if (attempt == 0) log("MeshAgent'ni NetSchool xizmati o'rnatmoqda, kutilmoqda");
            if (attempt == 2 * BindAttempts) return null;
            await system.DelayAsync(BindInterval);
        }
    }

    private static async Task<int> InstallMeshAsync(ISetupSystem system, Func<HubClient> hub, Action<string> log, Action<string> error)
    {
        // Avvaldan turgan agent boshqa (yoki qayta qurilgan) hubniki yoki boshqa binoniki bo'lishi mumkin: hub uni ko'rmasa bir
        // marta solishtiriladi.
        var old = system.MeshAgentInstalled() ? system.MeshAgentIdentity() : null;
        if (system.MeshAgentInstalled()) log("[o'tkazildi] MeshAgent allaqachon o'rnatilgan");
        else
        {
            if (await MeshSetup.InstallAsync(system, hub, null, error) is { } failed) return failed;
            log("[ok] MeshAgent o'rnatildi");
        }

        var result = MeshBind.NotFound;
        for (var attempt = 1; attempt <= BindAttempts; attempt++)
        {
            result = await MeshSetup.BindAsync(hub, error);
            if (result == MeshBind.Bound)
            {
                log("[ok] MeshAgent qurilmaga bog'landi");
                return 0;
            }
            if (result is not (MeshBind.NotFound or MeshBind.Unreachable))
            {
                error(result == MeshBind.Ambiguous
                    ? "MeshAgent tugunini aniq topib bo'lmadi (bir nechta mos tugun): panelda qo'lda bog'lang"
                    : "Avtomatik bog'lash xato berdi: panelda qo'lda bog'lang");
                return 1;
            }
            if (result == MeshBind.NotFound && old != null)
            {
                var swap = await MeshSetup.InstallAsync(system, hub, old, error);
                old = null;
                // Eskisi olib tashlanib, yangisi o'rnatilmagan: bog'laydigan narsa yo'q.
                if (swap is { } code && !system.MeshAgentInstalled()) return code;
            }
            if (attempt < BindAttempts) await system.DelayAsync(BindInterval);
        }
        if (result == MeshBind.Unreachable)
        {
            error("hubga ulanib bo'lmadi: avtomatik bog'lash bajarilmadi (tarmoq/TLS)");
            return 3;
        }
        error("MeshAgent hubda ko'rinmadi (taxminan 2 daqiqa)");
        return 1;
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
                    await Enrollment.EnrollAsync(new EnrollRequest(args.Hub, token, ca, Name(args, system, log), Enrollment.Arch,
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
}
