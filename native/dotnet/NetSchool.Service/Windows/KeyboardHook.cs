using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using NetSchool.Device.Helper;

namespace NetSchool.Service;

// WH_KEYBOARD_LL hook'i o'z xabar sikli bor alohida oqimda (Go `guard/hook_windows.go`). Callback ajratmaydi va qulf olmaydi:
// Windows LowLevelHooksTimeout'dan oshgan hook'ni jimgina olib tashlaydi. Jarayonda bitta nusxa.
[SupportedOSPlatform("windows")]
internal sealed unsafe partial class KeyboardHook : IKeyboardHook, IDisposable
{
    private const int LowLevelKeyboard = 13;
    private const uint Quit = 0x0012, KeyDown = 0x0100, KeyUp = 0x0101, SysKeyDown = 0x0104, SysKeyUp = 0x0105;
    private const uint InstallMessage = 0x8001, UninstallMessage = 0x8002;

    // Faqat hook oqimi tegadi: callback shu oqimning GetMessageW'i ichida chaqiriladi.
    private static readonly KeyPolicy Policy = new();
    // Wine sinovi callback chaqirilganini shu bilan ko'radi.
    private static long _events;

    private readonly TaskCompletionSource<uint> _ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _done = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly uint _thread;
    private volatile TaskCompletionSource<int>? _reply;

    public KeyboardHook()
    {
        new Thread(Loop) { IsBackground = true, Name = "keyboard-hook" }.Start();
        _thread = _ready.Task.GetAwaiter().GetResult();
    }

    // Hook oqimi tugagan yoki javob bermayapti: jarayon hook'siz tirik qolmasligi kerak.
    public Task Done => _done.Task;
    internal static long Events => Interlocked.Read(ref _events);

    public void Install() => Send(InstallMessage);
    public void Uninstall() => Send(UninstallMessage);

    public void Dispose()
    {
        PostThreadMessageW(_thread, Quit, 0, 0);
        _done.Task.Wait(TimeSpan.FromSeconds(2));
    }

    private void Send(uint message)
    {
        var reply = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        _reply = reply;
        if (!PostThreadMessageW(_thread, message, 0, 0)) throw new Win32Exception(Marshal.GetLastPInvokeError(), "hook oqimi topilmadi");
        if (!reply.Task.Wait(TimeSpan.FromSeconds(5)))
        {
            _done.TrySetResult();
            throw new TimeoutException("hook oqimi javob bermadi");
        }
        if (reply.Task.Result != 0) throw new Win32Exception(reply.Task.Result, "klaviatura hook'i o'rnatilmadi");
    }

    private void Loop()
    {
        nint hook = 0;
        try
        {
            Message message;
            // Oqim xabar navbatini yaratadi: shundan keyin PostThreadMessageW yo'qolmaydi.
            PeekMessageW(&message, 0, 0, 0, 0);
            _ready.SetResult(GetCurrentThreadId());
            var module = GetModuleHandleW(0);
            while (GetMessageW(&message, 0, 0, 0) > 0)
            {
                if (message.Id == InstallMessage)
                {
                    var next = SetWindowsHookExW(LowLevelKeyboard, &Callback, module, 0);
                    var error = next != 0 ? 0 : Marshal.GetLastPInvokeError() is var code and not 0 ? code : -1;
                    if (next != 0)
                    {
                        // Yangisi qo'yilgach eskisi olinadi (oraliq yo'q); tugma holati faqat yangi o'rnatishda tozalanadi.
                        if (hook != 0) UnhookWindowsHookEx(hook);
                        else Policy.Reset();
                        hook = next;
                    }
                    _reply?.TrySetResult(error);
                }
                else if (message.Id == UninstallMessage)
                {
                    if (hook != 0) UnhookWindowsHookEx(hook);
                    hook = 0;
                    Policy.Reset();
                    _reply?.TrySetResult(0);
                }
            }
        }
        finally
        {
            if (hook != 0) UnhookWindowsHookEx(hook);
            _done.TrySetResult();
        }
    }

    [UnmanagedCallersOnly]
    private static nint Callback(int code, nint wParam, nint lParam)
    {
        if (code >= 0)
        {
            Interlocked.Increment(ref _events);
            var message = (uint)wParam;
            var down = message is KeyDown or SysKeyDown;
            if (down || message is KeyUp or SysKeyUp)
            {
                var key = (KeyboardData*)lParam;
                if (Policy.Handle(new KeyEvent(key->VirtualKey, key->Flags, down))) return 1;
            }
        }
        return CallNextHookEx(0, code, wParam, lParam);
    }

    // Maydonlarni Windows to'ldiradi (KBDLLHOOKSTRUCT).
#pragma warning disable CS0649
    private struct KeyboardData
    {
        public uint VirtualKey, ScanCode, Flags, Time;
        public nuint Extra;
    }
#pragma warning restore CS0649

    private struct Message
    {
        public nint Window;
        public uint Id;
        public nuint WParam;
        public nint LParam;
        public uint Time;
        public int X, Y;
        public uint Private;
    }

    [LibraryImport("user32.dll", SetLastError = true)]
    private static partial nint SetWindowsHookExW(int id, delegate* unmanaged<int, nint, nint, nint> callback, nint module, uint thread);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UnhookWindowsHookEx(nint hook);

    [LibraryImport("user32.dll")]
    private static partial nint CallNextHookEx(nint hook, int code, nint wParam, nint lParam);

    [LibraryImport("user32.dll")]
    private static partial int GetMessageW(Message* message, nint window, uint min, uint max);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PeekMessageW(Message* message, nint window, uint min, uint max, uint remove);

    [LibraryImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool PostThreadMessageW(uint thread, uint message, nint wParam, nint lParam);

    [LibraryImport("kernel32.dll")]
    private static partial uint GetCurrentThreadId();

    [LibraryImport("kernel32.dll")]
    private static partial nint GetModuleHandleW(nint name);
}
