namespace NetSchool.Device.Helper;

// WH_KEYBOARD_LL hodisasi (Go `keys.Event`).
public readonly record struct KeyEvent(uint Vk, uint Flags, bool Down);

// Tugma bloklash qoidalari (Go `keys/policy.go`, Companion `key-policy.ts`; vektorlar: packages/contracts/fixtures/key-policy.json).
// Thread-xavfsiz emas: faqat hook oqimidan chaqiriladi. Bitmaskalar, chunki hook callback'i xotira ajratmasligi kerak.
public sealed class KeyPolicy
{
    // KBDLLHOOKSTRUCT.flags
    public const uint LowerIlInjected = 0x02, Injected = 0x10, AltDown = 0x20;

    private const uint Tab = 0x09, Control = 0x11, Menu = 0x12, Escape = 0x1b, Space = 0x20, LWin = 0x5b, RWin = 0x5c, F4 = 0x73,
        LControl = 0xa2, RControl = 0xa3, LMenu = 0xa4, RMenu = 0xa5;

    private const int CtrlMask = 0x07, AltMask = 0x38;

    private int _held, _swallowed;

    // true: tugma to'silsin.
    public bool Handle(KeyEvent e)
    {
        // Ishonchli dasturiy kiritish (SYSTEM'dagi MeshAgent) o'tadi va modifier holatiga ta'sir qilmaydi. O'quvchi jarayonining SendInput'i
        // LOWER_IL_INJECTED bilan keladi va jismoniy tugma kabi ishlanadi.
        if ((e.Flags & (Injected | LowerIlInjected)) == Injected) return false;
        if (!e.Down)
        {
            _held &= ~HeldBit(e.Vk);
            var bit = SwallowBit(e.Vk);
            if ((_swallowed & bit) == 0) return false;
            _swallowed &= ~bit;
            return true;
        }
        _held |= HeldBit(e.Vk);
        if (!Blocked(e)) return false;
        _swallowed |= SwallowBit(e.Vk);
        return true;
    }

    public void Reset() => _held = _swallowed = 0;

    private bool Blocked(KeyEvent e)
    {
        if (e.Vk is LWin or RWin) return true;
        if (((_held & AltMask) != 0 || (e.Flags & AltDown) != 0) && e.Vk is Tab or Escape or F4 or Space) return true;
        // Ctrl+Esc (Start) va Ctrl+Shift+Esc (Vazifalar menejeri): Shift natijaga ta'sir qilmaydi.
        return (_held & CtrlMask) != 0 && e.Vk == Escape;
    }

    private static int HeldBit(uint vk) => vk switch
    {
        Control => 0x01, LControl => 0x02, RControl => 0x04, Menu => 0x08, LMenu => 0x10, RMenu => 0x20, _ => 0,
    };

    // To'silishi mumkin bo'lgan oltita tugma: "up"i ham to'siladi (aks holda Win'ning "up"i Start'ni ochadi).
    private static int SwallowBit(uint vk) => vk switch
    {
        LWin => 0x01, RWin => 0x02, Tab => 0x04, Escape => 0x08, F4 => 0x10, Space => 0x20, _ => 0,
    };
}
