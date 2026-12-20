using System;
using System.Runtime.InteropServices;

namespace NetSchool.InstallerChecks
{
    public static class MsiRollback
    {
        [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint MsiBeginTransactionW(string name, uint flags, out uint handle, out IntPtr ownerEvent);
        [DllImport("msi.dll", ExactSpelling = true)]
        private static extern uint MsiEndTransaction(uint state);
        [DllImport("msi.dll", ExactSpelling = true)]
        private static extern uint MsiCloseHandle(uint handle);
        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("msi.dll", ExactSpelling = true)]
        private static extern uint MsiSetInternalUI(uint level, IntPtr owner);
        [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint MsiInstallProductW(string path, string properties);
        [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint MsiEnableLogW(uint mode, string path, uint attributes);

        private static void Expect(uint actual, uint expected, string stage)
        {
            if (actual != expected) throw new InvalidOperationException($"{stage}: MSI kodi {actual}, kutilgan kod {expected}.");
        }

        public static void Check(string current, string previous, string rejectLog, Action checkCurrentPayload)
        {
            // Barcha MSI chaqiruvlari aynan shu tranzaksiya egasi bo‘lgan oqimda bajariladi.
            uint priorUI = MsiSetInternalUI(2, IntPtr.Zero);
            try
            {
                Expect(MsiBeginTransactionW("NetSchool-B04-" + Guid.NewGuid(), 0, out uint handle, out IntPtr ownerEvent), 0, "Tranzaksiya");
                bool rejected = false;
                try
                {
                    Expect(MsiInstallProductW(current, "REBOOT=ReallySuppress"), 0, "Tranzaksiyada yangilash");
                    checkCurrentPayload();
                    Expect(MsiEnableLogW(0x1FFF, rejectLog, 0), 0, "Rad etish jurnali");
                    Expect(MsiInstallProductW(previous, "REBOOT=ReallySuppress"), 1603, "Tranzaksiyada eski versiyani rad etish");
                    rejected = true;
                }
                finally
                {
                    // MSITRANSACTIONSTATE_ROLLBACK. Avvalgi paket qayta o‘rnatilmaydi.
                    try
                    {
                        uint result = MsiEndTransaction(0);
                        // 1603 ichki paketning tasdiqlangan xatosi bo‘lishi mumkin. Qaytish disk va SCM orqali tekshiriladi.
                        if (!(rejected && result == 1603)) Expect(result, 0, "Tranzaksiyadan qaytish");
                    }
                    finally
                    {
                        MsiEnableLogW(0, null, 0);
                        MsiCloseHandle(handle);
                        CloseHandle(ownerEvent);
                    }
                }
            }
            finally { MsiSetInternalUI(priorUI, IntPtr.Zero); }
        }
    }
}
