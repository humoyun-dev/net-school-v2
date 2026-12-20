"""Laboratoriya PKG faylini o‘rnatmasdan, ochilgan ilovani asl publish va imzolangan .app bilan tekshiradi."""

import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

APP = "NetSchool Student.app"
EXE = "NetSchool.Student.Unix"
APP_ID = "uz.netschool.student.native"
PACKAGE_ID = "uz.netschool.pkg.student.native"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def digest(path):
    with path.open("rb") as stream:
        sha = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def contents(root):
    result = {Path("."): (root.lstat().st_mode, None)}
    for path in root.rglob("*"):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            value = os.readlink(path)
        elif stat.S_ISREG(mode):
            value = digest(path)
        elif stat.S_ISDIR(mode):
            value = None
        else:
            raise SystemExit(f"Kutilmagan fayl turi: {path}")
        result[path.relative_to(root)] = mode, value
    return result


def os_version(value):
    return tuple((list(map(int, value.split("."))) + [0, 0])[:3])


def check_runtime(app, publish, version, minimum, rid, mach):
    mac = app / "Contents/MacOS"
    entry = mac / f"{EXE}.dll"
    require(entry.is_symlink() and os.readlink(entry) == f"../SharedSupport/dotnet/{EXE}.dll", "Apphost kirish yo‘li")
    runtime_dir = entry.resolve(strict=True).parent
    require(runtime_dir == app / "Contents/SharedSupport/dotnet", "Apphost runtime yo‘li")
    deps = json.loads((runtime_dir / f"{EXE}.deps.json").read_bytes())
    target = deps["runtimeTarget"]["name"]
    require(target == f".NETCoreApp,Version=v10.0/{rid}", target)
    libraries = deps["targets"][target]
    require(f"{EXE}/{version}" in libraries and "Avalonia.Desktop/12.2.2" in libraries, "Loyiha versiyasi mos emas")
    config = json.loads((runtime_dir / f"{EXE}.runtimeconfig.json").read_bytes())["runtimeOptions"]
    runtime = config["includedFrameworks"][0]
    require(runtime["name"] == "Microsoft.NETCore.App" and
            f"runtimepack.Microsoft.NETCore.App.Runtime.{rid}/{runtime['version']}" in libraries,
            "Self-contained runtime topilmadi")

    native = {EXE}
    managed = {f"{EXE}.deps.json", f"{EXE}.runtimeconfig.json"}
    for lib in libraries.values():
        native.update(Path(p).name for p in lib.get("native", {}))
        managed.update(Path(p).name for p in lib.get("runtime", {}))
    require({"libAvaloniaNative.dylib", "libSkiaSharp.dylib", "libcoreclr.dylib", "libhostfxr.dylib",
             "libhostpolicy.dylib", "libHarfBuzzSharp.dylib"} <= native, "Native kutubxonalar yetishmaydi")
    files = native | managed
    for directory, expected in ((publish, files), (mac, {EXE, entry.name}), (runtime_dir, files - {EXE})):
        require({p.name for p in directory.iterdir()} == expected, f"Fayllar ro‘yxati mos emas: {directory}")
    require(not any(re.search(r"electron|webview|webkit|chromium|netschool-helper", n, re.I) for n in files),
            "UI doirasiga kirmaydigan fayl")
    for name in managed:
        path = runtime_dir / name
        require(path.is_file() and not path.is_symlink() and digest(path) == digest(publish / name), name)
    floors = []
    for name in sorted(native):
        path = (mac if name == EXE else runtime_dir) / name
        require(path.is_file() and not path.is_symlink(), name)
        arches = output("lipo", "-archs", path).split()
        require(mach in arches and (name != EXE or arches == [mach]), f"{name}: {arches}")
        subprocess.run(["codesign", "--verify", "--strict", "--all-architectures", path], check=True)
        if name != EXE:
            require(digest(path) == digest(publish / name), f"Native fayl publish bilan mos emas: {name}")
        # LC_ID_DYLIB — kutubxonaning o‘z nomi. Faqat yuklanadigan bog‘liqliklar tekshiriladi.
        loads = output("otool", "-arch", mach, "-l", path)
        build = re.search(r"cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (?:1|MACOS)\s+minos ([0-9.]+)", loads)
        if build is None and rid == "osx-x64":
            build = re.search(r"cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([0-9.]+)", loads)
        require(build and os_version(build[1]) <= os_version(minimum), f"{name}: macOS minimumi mos emas")
        floors.append(os_version(build[1]))
        for dep in re.findall(r"cmd LC_(?:LOAD_DYLIB|LOAD_WEAK_DYLIB|REEXPORT_DYLIB|LOAD_UPWARD_DYLIB)\s+"
                              r"cmdsize \d+\s+name (.+?) \(offset ", loads):
            if dep.startswith(("/System/Library/", "/usr/lib/")):
                continue
            parent, _, leaf = dep.rpartition("/")
            require(leaf in native and (parent in ("@loader_path", "@executable_path") or
                    (parent == "@rpath" and "path @loader_path (offset " in loads)), f"{name}: {dep}")
    highest = ".".join(map(str, max(floors)))
    print(f"{mach} Mach-O minimumi eng yuqorisi {highest}, Info.plist minimumi {minimum}")
    print(f"{target}, runtime {runtime['version']}, {len(native)} imzoli Mach-O, {len(managed)} managed/JSON fayl")


def package_rid(release):
    packages = list(release.glob("*.pkg"))
    require(len(packages) == 1, f"Bitta PKG kerak: {release}")
    match = re.fullmatch(r"NetSchool-Student-[0-9]+\.[0-9]+\.[0-9]+-(osx-(?:arm64|x64))\.pkg", packages[0].name)
    require(match, f"PKG nomi mos emas: {packages[0].name}")
    return match[1]


def verify(release, rid):
    mach = "x86_64" if rid == "osx-x64" else "arm64"
    app = release / APP
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    version = info["CFBundleVersion"]
    require((info["CFBundleIdentifier"], info["CFBundleExecutable"], info["CFBundlePackageType"],
             info["CFBundleShortVersionString"]) == (APP_ID, EXE, "APPL", version), "Info.plist mos emas")
    pkg = release / f"NetSchool-Student-{version}-{rid}.pkg"
    signature = subprocess.run(["pkgutil", "--check-signature", pkg], capture_output=True, text=True,
                               env={**os.environ, "LC_ALL": "C"})
    require(signature.returncode == 1 and "Status: no signature" in signature.stdout, "Imzosiz lab PKG kutilgan")
    with tempfile.TemporaryDirectory(dir=release.parent) as tmp:
        expanded = Path(tmp) / "expanded"
        subprocess.run(["pkgutil", "--expand-full", pkg, expanded], check=True)
        require({p.name for p in expanded.iterdir()} == {"Bom", "PackageInfo", "Payload"}, "Kutilmagan paket qismi")
        header = ET.parse(expanded / "PackageInfo").getroot()
        for key, value in {"identifier": PACKAGE_ID, "version": version, "install-location": "/Applications",
                           "relocatable": "false"}.items():
            require(header.get(key) == value, f"PackageInfo: {key}")
        require(header.find("scripts") is None and header.find("bundle").get("id") == APP_ID,
                "Paket skriptlari yoki bundle ID xato")
        payload = expanded / "Payload"
        require([p.name for p in payload.iterdir()] == [APP], "PKG faqat o‘quvchi .app faylini saqlashi kerak")
        extracted = payload / APP
        require(contents(app) == contents(extracted), "PKG ichidagi bayt, rejim yoki havola farq qiladi")
        for bundle in (app, extracted):
            subprocess.run(["codesign", "--verify", "--deep", "--strict", bundle], check=True)
        check_runtime(extracted, release / "publish", version, info["LSMinimumSystemVersion"], rid, mach)
        python = "/usr/bin/python3" if rid == "osx-x64" else (shutil.which("python3") or sys.executable)
        subprocess.run(["/usr/bin/arch", f"-{mach}", python, Path(__file__).with_name("check-host.py"), extracted],
                       env={"PATH": "/usr/bin:/bin"}, cwd=tmp, check=True, timeout=15)
    print(f"{pkg.name} SHA-256 {digest(pkg)}")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release", type=Path)
    parser.add_argument("--compare", type=Path)
    args = parser.parse_args()
    rid = package_rid(args.release)
    if args.compare:
        require(rid == package_rid(args.compare), "Turli arxitekturalarni solishtirish mumkin emas")
    verify(args.release.resolve(), rid)
    if args.compare:
        verify(args.compare.resolve(), rid)
        for part in (APP, "publish"):
            require(contents(args.release / part) == contents(args.compare / part),
                    f"Takroriy yig‘ilishda farq bor: {part}")
        print("Takroriy signed .app va publish tarkibi, rejimlari va havolalari bir xil.")
