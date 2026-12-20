"""Tayyor win-x64 publish katalogidan oflayn o‘qituvchi paketlarini yig‘adi."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tempfile
import uuid
import xml.etree.ElementTree as ET


HERE = Path(__file__).resolve().parent
FAMILY = uuid.UUID("ae87a798-d48c-4a9f-8721-3439d59afe59")
MSI = "NetSchool-Teacher.msi"
SETUP = "NetSchool-Teacher-Setup.exe"
MARKERS = r"Software\NetSchool\TeacherInstaller\Components"
EPOCH = 1704067200


def guid(name):
    return "{" + str(uuid.uuid5(FAMILY, name)).upper() + "}"


def ident(prefix, path):
    return prefix + uuid.uuid5(FAMILY, path.casefold()).hex


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_publish(source):
    config = json.loads((source / "NetSchool.Teacher.runtimeconfig.json").read_text())
    included = {f["name"] for f in config["runtimeOptions"].get("includedFrameworks", [])}
    if included != {"Microsoft.WindowsDesktop.App", "Microsoft.NETCore.App"}:
        raise ValueError("Mustaqil Windows Desktop Runtime kerak.")
    for name in ("coreclr.dll", "hostpolicy.dll", "PresentationFramework.dll", "NetSchool.Teacher.dll",
                 "NetSchool.Client.dll", "NetSchool.Media.Windows.dll"):
        if not (source / name).is_file():
            raise ValueError(f"Publish katalogida fayl yo‘q: {name}")
    for name in ("NetSchool.Teacher.exe", "NetSchool.Media.exe"):
        with (source / name).open("rb") as f:
            if f.read(2) != b"MZ":
                raise ValueError(name)
            f.seek(60)
            f.seek(struct.unpack("<I", f.read(4))[0])
            if f.read(6) != b"PE\0\0\x64\x86":
                raise ValueError(f"x64 PE kerak: {name}")


def snapshot(source, stage):
    files = {}
    seen = set()
    for path in sorted(source.rglob("*")):
        rel = path.relative_to(source).as_posix()
        if path.is_symlink() or rel.casefold() in seen or not re.fullmatch(r"[a-zA-Z0-9_./ -]+", rel):
            raise ValueError(f"Windows paketi uchun yaroqsiz yo‘l: {rel}")
        seen.add(rel.casefold())
        if path.is_dir():
            continue
        if not path.is_file():
            raise ValueError(rel)
        dest = stage / rel
        dest.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(path, dest)
        os.utime(dest, (EPOCH, EPOCH))
        files[rel] = digest(dest)
    check_publish(stage)
    return files


def author(version, files):
    sub = ET.SubElement
    fingerprint = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    product_code = guid(f"product/{version}/{fingerprint}")
    wix = ET.Element("Wix", xmlns="http://schemas.microsoft.com/wix/2006/wi")
    product = sub(wix, "Product", Id=product_code, UpgradeCode="{" + str(FAMILY).upper() + "}",
                  Name="NetSchool Teacher", Language="1033", Manufacturer="NetSchool", Version=version)
    sub(product, "Package", InstallerVersion="500", Compressed="yes", InstallScope="perUser")
    sub(product, "Media", Id="1", Cabinet="teacher.cab", EmbedCab="yes")
    upgrade = sub(product, "Upgrade", Id=product.get("UpgradeCode"))
    sub(upgrade, "UpgradeVersion", Maximum=version, IncludeMaximum="no", Property="OLDERTEACHER")
    sub(upgrade, "UpgradeVersion", Minimum=version, IncludeMinimum="yes", OnlyDetect="yes", Property="NEWERTEACHER")
    sub(product, "Condition", Message="Shu yoki yangiroq versiya o'rnatilgan.").text = "Installed OR NOT NEWERTEACHER"
    sub(product, "Condition", Message="O'rnatish faqat joriy foydalanuvchi uchun.").text = "NOT ALLUSERS"
    seq = sub(product, "InstallExecuteSequence")
    sub(seq, "RemoveExistingProducts", Sequence="1501").text = "OLDERTEACHER"

    root = sub(product, "Directory", Id="TARGETDIR", Name="SourceDir")
    local = sub(root, "Directory", Id="LocalAppDataFolder")
    programs = sub(local, "Directory", Id="UserPrograms", Name="Programs")
    install = sub(programs, "Directory", Id="TeacherDirectory", Name="NetSchool Teacher")
    menu = sub(root, "Directory", Id="ProgramMenuFolder")
    feature = sub(product, "Feature", Id="Teacher", Title="NetSchool Teacher", Level="1")
    directories = {Path("."): install}

    def directory(path):
        if path not in directories:
            directories[path] = sub(directory(path.parent), "Directory", Id=ident("D", path.as_posix()), Name=path.name)
        return directories[path]

    def component(folder, key):
        cid = ident("C", key)
        node = sub(folder, "Component", Id=cid, Guid=guid("component/" + key.casefold()), Win64="yes")
        sub(node, "RegistryValue", Id="R" + cid, Root="HKCU", Key=MARKERS, Name=cid,
            KeyPath="yes", Type="integer", Value="1")
        sub(feature, "ComponentRef", Id=cid)
        return node

    owned_dirs = set()
    for rel in files:
        path = Path(rel)
        node = component(directory(path.parent), rel)
        sub(node, "File", Id=ident("F", rel), Name=path.name, Source="payload/" + rel)
        if path.parent not in owned_dirs:
            sub(node, "RemoveFolder", Id=ident("Empty", path.parent.as_posix()), On="uninstall")
            owned_dirs.add(path.parent)
    node = component(menu, "@teacher-shortcut")
    sub(node, "Shortcut", Id="TeacherShortcut", Name="NetSchool Teacher", Directory="ProgramMenuFolder",
        WorkingDirectory="TeacherDirectory", Target="[#" + ident("F", "NetSchool.Teacher.exe") + "]")
    return ET.tostring(wix, encoding="utf-8", xml_declaration=True), product_code


def run(*args, cwd):
    subprocess.run(args, cwd=cwd, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("payload", type=Path)
    parser.add_argument("version")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", args.version) or any(
            int(n) > limit for n, limit in zip(args.version.split("."), [255, 255, 65535])):
        parser.error("MSI versiyasi: 0..255.0..255.0..65535")
    source, out = args.payload.resolve(), args.output.resolve()
    if out == source or out.is_relative_to(source):
        parser.error("Natija publish katalogidan tashqarida bo‘lishi kerak.")
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        files = snapshot(source, work / "payload")
        wxs, code = author(args.version, files)
        (work / "teacher.wxs").write_bytes(wxs)
        package = guid("package/" + hashlib.sha256(wxs + Path(__file__).read_bytes()).hexdigest())
        frozen = ["faketime", "-f", "2024-01-01 00:00:00"]
        run(*frozen, "wixl", "-a", "x64", "-o", MSI, "teacher.wxs", cwd=work)
        run(*frozen, "msibuild", MSI, "-s", "NetSchool Teacher", "NetSchool", "x64;1033", package, cwd=work)
        shutil.copyfile(HERE / "setup.nsi", work / "setup.nsi")
        run(*frozen, "makensis", "-V2", "setup.nsi", cwd=work)
        manifest = dict(version=args.version, productCode=code, packageCode=package, files=files,
                        artifacts={name: digest(work / name) for name in (MSI, SETUP)})
        for name in (MSI, SETUP):
            shutil.copyfile(work / name, out / name)
        (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        print(f"{args.version}: {len(files)} fayl, {code}", flush=True)


if __name__ == "__main__":
    main()
