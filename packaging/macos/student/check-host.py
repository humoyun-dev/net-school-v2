"""PKG ichidagi haqiqiy entry DLL va CoreCLR bilan host kontekstini ochadi. Main chaqirilmaydi."""

import ctypes as c
import os
from pathlib import Path
import sys

app = Path(sys.argv[1]).resolve()
exe = app / "Contents/MacOS/NetSchool.Student.Unix"
entry = exe.with_name(exe.name + ".dll").resolve(strict=True)
runtime = entry.parent
fxr = c.CDLL(os.fspath(runtime / "libhostfxr.dylib"))
argv = (c.c_char_p * 1)(os.fsencode(entry))
context = c.c_void_p()
fxr.hostfxr_initialize_for_dotnet_command_line.argtypes = [
    c.c_int, c.POINTER(c.c_char_p), c.c_void_p, c.POINTER(c.c_void_p)
]
fxr.hostfxr_get_runtime_delegate.argtypes = [c.c_void_p, c.c_int, c.POINTER(c.c_void_p)]
fxr.hostfxr_close.argtypes = [c.c_void_p]


def check(code):
    if code != 0:
        raise SystemExit(f"hostfxr xatosi: 0x{code & 0xffffffff:08x}")


check(fxr.hostfxr_initialize_for_dotnet_command_line(1, argv, None, c.byref(context)))
try:
    delegate = c.c_void_p()
    # hostfxr.h: hdt_load_assembly_and_get_function_pointer. Delegatni olish CLR'ni yuklaydi.
    check(fxr.hostfxr_get_runtime_delegate(context, 5, c.byref(delegate)))
    dyld = c.CDLL(None)
    dyld._dyld_image_count.restype = c.c_uint32
    dyld._dyld_get_image_name.argtypes = [c.c_uint32]
    dyld._dyld_get_image_name.restype = c.c_char_p
    images = {Path(os.fsdecode(dyld._dyld_get_image_name(i))).resolve() for i in range(dyld._dyld_image_count())}
    expected = {runtime / name for name in ("libhostfxr.dylib", "libhostpolicy.dylib", "libcoreclr.dylib")}
    if not delegate.value or not expected <= images:
        raise SystemExit("CoreCLR o‘rnatgichdan chiqarilgan runtime katalogidan yuklanmadi")
    print("Ochilayotgan PKG ichidan hostfxr, hostpolicy va CoreCLR yuklandi (UI Main chaqirilmadi).")
finally:
    check(fxr.hostfxr_close(context))
