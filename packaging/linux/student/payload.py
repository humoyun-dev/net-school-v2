#!/usr/bin/env python3
"""Publish va o‘rnatilgan fayllarning tarkibi, rejimi hamda ELF arxitekturasini solishtirish."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys


def inventory(root, rid):
    app = root / "opt/netschool-student"
    binary = "NetSchool.Student.Unix"
    launcher = root / "usr/bin/netschool-student"
    desktop = root / "usr/share/applications/netschool-student.desktop"
    if app.is_symlink() or os.readlink(launcher) != "/opt/netschool-student/" + binary:
        raise ValueError("Ilova katalogi yoki launcher yo‘li yaroqsiz")
    native = set()
    entries = {}
    for path in [app, *sorted(app.rglob("*")), launcher, desktop]:
        name = "/" + str(path.relative_to(root))
        info = path.lstat()
        mode = info.st_mode
        if root == Path("/") and (info.st_uid or info.st_gid):
            raise ValueError(f"Paket faylining egasi root bo‘lishi kerak: {name}")
        if path != launcher and mode & 0o6022:
            raise ValueError(f"Imtiyozli yoki yozish uchun ochiq fayl: {name}")
        if stat.S_ISDIR(mode):
            value = "dir"
        elif path == launcher:
            value = os.readlink(path)
        elif stat.S_ISREG(mode):
            with path.open("rb") as f:
                header = f.read(20)
                if header.startswith(b"\x7fELF"):
                    machine = {"linux-arm64": 183, "linux-x64": 62}[rid]
                    if header[4:6] != b"\x02\x01" or int.from_bytes(header[18:20], "little") != machine:
                        raise ValueError(f"{rid} uchun begona ELF: {name}")
                    native.add(path.name)
                elif path.suffix == ".so":
                    raise ValueError(f"ELF kutubxonasi kutilgan: {name}")
                f.seek(0)
                value = hashlib.file_digest(f, "sha256").hexdigest()
        else:
            raise ValueError(f"Kutilmagan fayl turi: {name}")
        entries[name] = [oct(stat.S_IMODE(mode)), value]
    required = {binary, "libhostfxr.so", "libhostpolicy.so", "libcoreclr.so", "libSkiaSharp.so", "libHarfBuzzSharp.so"}
    if not required <= native:
        raise ValueError(f"Yetishmagan ELF fayllari: {required - native}")
    deps = json.loads((app / (binary + ".deps.json")).read_bytes())
    runtime = json.loads((app / (binary + ".runtimeconfig.json")).read_bytes())["runtimeOptions"]
    if not deps["runtimeTarget"]["name"].endswith("/" + rid) or not runtime.get("includedFrameworks"):
        raise ValueError("Self-contained publish va mos RID talab qilinadi")
    return entries


if __name__ == "__main__":
    files = inventory(Path(sys.argv[1]), sys.argv[2])
    if len(sys.argv) == 3:
        print(json.dumps(files, sort_keys=True, indent=2))
    else:
        expected = json.loads(Path(sys.argv[3]).read_bytes())
        if files != expected:
            paths = set(files) | set(expected)
            raise SystemExit("Farq: " + ", ".join(sorted(p for p in paths if files.get(p) != expected.get(p))))
        registered = {os.path.normpath(line) for line in Path(sys.argv[4]).read_text().splitlines()}
        parents = {str(parent) for path in expected for parent in Path(path).parents}
        if not set(expected) <= registered <= set(expected) | parents:
            raise SystemExit(f"Paket menejeri ro‘yxatida farq: {set(expected)-registered}, "
                             f"{registered-set(expected)-parents}")
        print(f"{len(files)} ta yo‘l, egasi, rejim, SHA-256 va ELF arxitekturasi mos.")
