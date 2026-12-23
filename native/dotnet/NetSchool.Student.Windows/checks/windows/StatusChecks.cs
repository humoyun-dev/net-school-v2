using NetSchool.Device;
using NetSchool.Device.Ipc;
using NetSchool.Student.Windows;

// `--status`: holat oynasi fake quvur serveri bilan. Ko'rsatilgan narsa xizmat yuborgan oxirgi holat: yordam tugmasi
// holatni o'zi o'zgartirmaydi, tashlab yuborilgan so'rov ko'rinadi va qayta bosiladi.
internal static class StatusChecks
{
    private static readonly Guid Lesson = Guid.Parse("951703e5-9b47-454c-b41f-01a5a1d0551b");

    private static AgentStatus Status(HubState hub, Guid? lesson = null, bool help = false, bool locked = false, Enforcement enforcement = Enforcement.Soft,
        string thumbnails = "off", string recording = "off") => new(hub, hub == HubState.Online ? null : 1_800_000_000_000, lesson,
        new OverlayView(locked, null, lesson), locked ? 60_000 : 0, enforcement, help ? new HelpState(Guid.NewGuid(), "2026-12-21T10:00:00Z") : null, thumbnails, recording);

    internal static int Run()
    {
        StatusWindow.HelpTimeout = TimeSpan.FromMilliseconds(600);
        var service = new FakeService();
        var app = new StudentApp(service.Connector, Strings.Uzbek);
        return CheckKit.Run(app, async () =>
        {
            try { await Scenario(service, app); }
            finally { await service.DisposeAsync(); }
        });
    }

    private static async Task Scenario(FakeService service, StudentApp app)
    {
        var s = Strings.Uzbek;
        var window = app.Status;
        await service.NextAsync<HelloMessage>("UI birinchi bo'lib hello yubordi");

        // Ctrl+Alt+Y: ro'yxatdan o'tgan bo'lsa WM_HOTKEY oynani ochadi; band bo'lsa oyna darhol ochiladi va sabab notice qatorida.
        if (app.HotkeyRegistered)
        {
            CheckKit.Require(!window.Visible, "Ctrl+Alt+Y ro'yxatdan o'tdi, holat oynasi hali yashirin");
            SendMessageW(app.HotkeyHandle, 0x0312, 1, 0);
            CheckKit.Require(window.Visible, "WM_HOTKEY holat oynasini ochdi");
            window.Close();
            CheckKit.Require(!window.Visible && !window.IsDisposed, "yopilganda oyna yashiriladi (yo'q qilinmaydi)");
            SendMessageW(app.HotkeyHandle, 0x0312, 1, 0);
            CheckKit.Require(window.Visible, "WM_HOTKEY yashirin oynani qayta ochadi");
        }
        else
        {
            CheckKit.Require(window.Visible && window.Texts.Contains(s["hotkeyTaken"]), "Ctrl+Alt+Y ro'yxatdan o'tmadi: oyna ochildi, sabab izoh qatorida");
        }

        // Band hotkey: ikkinchi nusxa o'sha tugmani ro'yxatdan o'tkaza olmaydi, oyna darhol ochiladi; sabab doimiy izohda.
        // Yopilgach faqat dars boshlanganda va `ReopenEvery` o'tgandan keyin qayta ochiladi.
        StudentApp.ReopenEvery = TimeSpan.FromMilliseconds(1500);
        using (var second = app.HotkeyRegistered ? new StudentApp(service.Connector, s) : null)
        {
            var busy = second ?? app;
            CheckKit.Require(!busy.HotkeyRegistered, "band Ctrl+Alt+Y ro'yxatdan o'tmadi");
            CheckKit.Require(busy.Status.Visible && busy.Status.Texts.Contains(s["hotkeyTaken"]), "band hotkey: holat oynasi ochiladi va izoh qatorida sabab bor");
            busy.Status.Close();
            busy.StatusChanged(Status(HubState.Online, Lesson));
            CheckKit.Require(!busy.Status.Visible, "dars boshlandi, lekin ReopenEvery o'tmagan: oyna qayta ochilmadi");
            busy.StatusChanged(Status(HubState.Online));
            await Task.Delay(1600);
            busy.StatusChanged(Status(HubState.Online, Lesson));
            CheckKit.Require(busy.Status.Visible, "ReopenEvery o'tgach dars boshlanganda oyna qayta ochildi");
            // Doimiy izoh yordam xatosi bilan yo'qolmaydi.
            using var probe = new StatusWindow(s, _ => Task.FromResult(false));
            probe.SetLinked(true);
            probe.SetHint(s["hotkeyTaken"]);
            probe.Apply(Status(HubState.Online, Lesson));
            probe.Show();
            probe.ActionButton!.PerformClick();
            await CheckKit.Until(() => probe.Texts.Contains(s["helpFailed"]), "yordam yuborilmadi: xato ko'rinadi");
            CheckKit.Require(probe.Texts.Contains(s["hotkeyTaken"]), "yordam xatosi doimiy izohni o'chirmadi");
            probe.Close();
        }
        app.ShowStatus();

        // Holat hali kelmagan: ro'yxatdan o'tgan kompyuter ham "ro'yxatdan o'tmagan" ko'rmasin, "Ulanmoqda…" turadi.
        await CheckKit.Until(() => window.Texts.Contains(s["hubConnecting"]), "ulangandan keyin holat kelguncha 'Ulanmoqda…'");
        await Task.Delay(300);
        CheckKit.Require(!window.Texts.Contains(s["notEnrolled"]) && !window.Texts.Contains(s["enrollmentBroken"]), "holat kelmaguncha 'ro'yxatdan o'tmagan' ko'rsatilmaydi");
        await service.SendAsync(new EnrollmentMessage { Issue = EnrollmentIssue.NotEnrolled });
        await CheckKit.Until(() => window.Texts.Contains(s["notEnrolled"]), "xizmat: ro'yxatdan o'tmagan");
        await service.SendAsync(new EnrollmentMessage { Issue = EnrollmentIssue.Broken });
        await CheckKit.Until(() => window.Texts.Contains(s["enrollmentBroken"]) && !window.Texts.Contains(s["notEnrolled"]), "xizmat: profil buzilgan");

        // Hub holatlari.
        foreach (var (hub, key) in new[] { (HubState.Online, "hubOnline"), (HubState.Connecting, "hubConnecting"), (HubState.Offline, "hubOffline"),
                     (HubState.TlsError, "hubTlsError"), (HubState.Rejected, "hubRejected") })
        {
            await service.SendAsync(new StatusMessage { Status = Status(hub) });
            await CheckKit.Until(() => window.Texts.Contains(s[key]), $"status.hub={hub} matni: {s[key]}");
            CheckKit.Require(window.ActionButton == null, $"{hub}: dars yo'q, yordam tugmasi yo'q");
            CheckKit.Require(window.Texts.Contains(s["lessonNone"]), $"{hub}: dars yo'q matni");
            CheckKit.Equal(window.Texts.Any(t => t.StartsWith(s["hubLastSeen"], StringComparison.Ordinal)), hub != HubState.Online, $"{hub}: oxirgi aloqa faqat ulanmagan holatda");
        }

        // Dars, overlay darajasi, miniatura, yozuv.
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson, locked: true, enforcement: Enforcement.Hard, thumbnails: "on", recording: "on") });
        await CheckKit.Until(() => window.Texts.Contains(s["overlayNoteHard"]), "qattiq overlay darajasi");
        CheckKit.Require(window.Texts.Contains(s["lessonActive"]) && window.Texts.Contains(s["overlayTitle"]) && window.Texts.Contains(s["thumbnailsOn"]) && !window.Texts.Contains(s["recordingOn"]),
            "dars, overlay sarlavhasi, miniatura; yozuv holati o'quvchiga ko'rsatilmaydi");
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson, locked: true, thumbnails: "requires_permission", recording: "uploading") });
        await CheckKit.Until(() => window.Texts.Contains(s["overlayNote"]), "yumshoq overlay darajasi");
        CheckKit.Require(!window.Texts.Contains(s["overlayNoteHard"]) && window.Texts.Contains(s["thumbnailsNeedPermission"]) && !window.Texts.Contains(s["recordingUploading"]),
            "yumshoq daraja, ruxsat kerak; yozuv holati o'quvchiga ko'rsatilmaydi");

        // Yordam: tugma so'rov yuboradi, ko'rinish faqat xizmat holatidan o'zgaradi.
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpRaise"], "dars bor: 'Yordam so'rash' tugmasi");
        service.Drain();
        window.ActionButton!.PerformClick();
        var raise = await service.NextAsync<HelpMessage>("yordam so'rovi");
        CheckKit.Equal(raise.Action, HelpAction.Raise, "tugma help{raise} yubordi");
        CheckKit.Require(window.HelpPending && !window.ActionButton!.Enabled && !window.Texts.Contains(s["helpSent"]), "xizmat javob bermaguncha ko'rinish o'zgarmaydi, tugma o'chiq");
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson, help: true) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpWithdraw"] && window.ActionButton.Enabled, "xizmat holati: 'So'rovni bekor qilish'");
        CheckKit.Require(window.Texts.Contains(s["helpSent"]) && !window.HelpPending, "'Yordam so'rovi yuborildi' va kutish tugadi");

        // Tashlab yuborilgan withdraw: holat o'zgarmaydi, xato ko'rinadi, tugma qayta bosiladi.
        service.Drain();
        window.ActionButton!.PerformClick();
        CheckKit.Equal((await service.NextAsync<HelpMessage>("withdraw")).Action, HelpAction.Withdraw, "tugma help{withdraw} yubordi");
        await CheckKit.Until(() => window.Texts.Contains(s["helpFailed"]), "tashlangan withdraw: 'Yordam so'rovini yuborib bo'lmadi'");
        CheckKit.Require(window.ActionButton!.Text == s["helpWithdraw"] && window.ActionButton.Enabled && window.Texts.Contains(s["helpSent"]),
            "yordam hamon yuborilgan ko'rinadi (xizmat holati), tugma qayta bosiladi");
        // O'qituvchi yordamni o'zi yopdi: eski xato eskirdi.
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpRaise"] && !window.Texts.Contains(s["helpFailed"]), "yordam holati o'zgargach eski 'yuborib bo'lmadi' xatosi o'chdi");
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson, help: true) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpWithdraw"], "yordam yana yuborilgan");
        service.Drain();
        window.ActionButton!.PerformClick();
        await service.NextAsync<HelpMessage>("qayta withdraw (xato eskirgandan keyin)");
        await CheckKit.Until(() => window.Texts.Contains(s["helpFailed"]), "yana tashlangan withdraw: xato qayta ko'rinadi");
        window.ActionButton.PerformClick();
        CheckKit.Equal((await service.NextAsync<HelpMessage>("qayta withdraw")).Action, HelpAction.Withdraw, "qayta urinish help{withdraw} yubordi");
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpRaise"] && !window.Texts.Contains(s["helpFailed"]), "withdraw qabul qilindi: xato o'chdi, 'Yordam so'rash'");

        // Ulanish uzilsa eski holat eskirgan hisoblanadi; qayta ulangach xizmat holati tiklanadi.
        service.Drop();
        await CheckKit.Until(() => window.Texts.Contains(s["hubConnecting"]) && window.ActionButton == null, "ulanish uzildi: faqat 'Ulanmoqda…', eski holat yashirildi");
        await service.NextAsync<HelloMessage>("qayta ulanishdagi hello");
        await CheckKit.Until(() => window.Texts.Contains(s["hubConnecting"]) && !window.Texts.Contains(s["enrollmentBroken"]), "qayta ulandi, holat hali yo'q: eski sabab o'chdi, 'Ulanmoqda…'");
        await service.SendAsync(new StatusMessage { Status = Status(HubState.Online, Lesson) });
        await CheckKit.Until(() => window.ActionButton?.Text == s["helpRaise"], "qayta ulangach xizmat holati tiklandi");

        // Ru: matnlar tilga mos.
        using var russian = new StatusWindow(Strings.Russian, _ => Task.FromResult(true));
        russian.SetLinked(true);
        russian.Apply(Status(HubState.TlsError));
        CheckKit.Require(russian.Texts.Contains(Strings.Russian["hubTlsError"]) && russian.Texts.Contains(Strings.Russian["lessonNone"]), "ru: holat matni ruscha");
    }

    [System.Runtime.InteropServices.DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint SendMessageW(nint window, uint message, nint wParam, nint lParam);
}
