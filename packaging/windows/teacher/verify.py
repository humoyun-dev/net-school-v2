"""MSI jadvallari va chiqarilgan fayllarning asl publish bilan aynanligini tekshiradi."""

import argparse
import csv
import io
import json
from pathlib import Path
import subprocess
import tempfile

from build import ROLES, SERVICE_COMMANDS, STUDENT, TEACHER, add_role, check_publish, digest
from msi_storage import contents
from student_tables import verify_student


def verify(payload, release, msi=None, role=TEACHER):
    original = release / role.msi
    msi = msi or original
    manifest = json.loads((release / "manifest.json").read_text())

    def rows(name):
        raw = subprocess.check_output(["msiinfo", "export", msi, name], text=True)
        header, *data = csv.reader(io.StringIO(raw), delimiter="\t", quoting=csv.QUOTE_NONE)
        return [dict(zip(header, row, strict=True)) for row in data[2:]]

    def hashes(root):
        return {f.relative_to(root).as_posix(): digest(f) for f in root.rglob("*") if f.is_file()}

    def require(ok, check):
        if not ok:
            raise ValueError(check)

    expected = hashes(payload)
    require(expected == manifest["files"], "Publish fayllari va manifest farq qiladi.")
    require(manifest["artifacts"][role.msi] == digest(original), "Asl MSI xeshi xato.")
    student = role == STUDENT
    if student:
        check_publish(payload, role)
    if msi != original:
        require(contents(msi) == contents(original), "Imzolashda MSI bazasi yoki ichki oqimi o‘zgargan.")
    summary = subprocess.check_output(["msiinfo", "suminfo", msi], text=True).splitlines()
    require("Template: x64;1033" in summary and ("Source: 2 (2)" if student else "Source: 10 (a)") in summary and
            "Revision number (UUID): " + manifest["packageCode"] in summary, "x64/MSI doirasi yoki paket kodi xato.")
    props = {r["Property"]: r["Value"] for r in rows("Property")}
    require(props["ProductCode"] == manifest["productCode"] and props["ProductVersion"] == manifest["version"]
            and props["UpgradeCode"] == "{" + str(role.family).upper() + "}" and props["ProductName"] == role.product
            and props["Manufacturer"] == "NetSchool" and props.get("ALLUSERS") == ("1" if student else None),
            "MSI mahsulot kodi, versiyasi yoki oilasi xato.")
    conditions = {r["Condition"] for r in rows("LaunchCondition")}
    older, newer_prop = "OLDER" + role.name.upper(), "NEWER" + role.name.upper()
    scope = 'VersionNT64 AND ALLUSERS = "1"' if student else "NOT ALLUSERS"
    newest = "Installed OR NOT " + newer_prop + (" OR (NETSCHOOLROLLBACK AND REMOVENEWERSTUDENT)" if student else "")
    require({scope, newest} <= conditions, "O‘rnatish shartlari yo‘q.")
    upgrades = rows("Upgrade")
    require(len(upgrades) == (3 if student else 2) and all(r["UpgradeCode"] == props["UpgradeCode"] for r in upgrades),
            "Begona mahsulot yangilanishi mumkin.")
    by_property = {r["ActionProperty"]: r for r in upgrades}
    old, newer = by_property[older], by_property[newer_prop]
    require(old["VersionMax"] == newer["VersionMin"] == manifest["version"] and not old["VersionMin"]
            and not newer["VersionMax"] and not int(old["Attributes"]) & (512 | 2)
            and int(newer["Attributes"]) == 258, "Yangilash chegaralari xato.")
    if student:
        removing = by_property["REMOVENEWERSTUDENT"]
        require(removing["VersionMin"] == manifest["version"] and not removing["VersionMax"]
                and int(removing["Attributes"]) == 0, "Qaytishda olib tashlash chegarasi xato.")
    seq = {r["Action"]: int(r["Sequence"]) for r in rows("InstallExecuteSequence")}
    require(seq["FindRelatedProducts"] < seq["LaunchConditions"] and
            seq["InstallInitialize"] < seq["RemoveExistingProducts"] < seq["ProcessComponents"],
            "Yangilash ketma-ketligi xato.")
    # Talaba MSI sining yagona CustomAction'i verify_student ichida tekshiriladi.
    for table in ("RemoveIniFile", "Environment") + (() if student else ("CustomAction",)):
        require(not rows(table), f"{table} jadvali bo‘sh bo‘lishi kerak.")
    components = rows("Component")
    markers = {r["Registry"]: r for r in rows("Registry")}
    # Xizmat komponentida to'rtta buyruq belgisi (KeyPath emas) va o'rnatish manbasi.
    require(len(components) == len(expected) + 1 and
            len(markers) == len(components) + (len(SERVICE_COMMANDS) if student else 0), "Komponentlar soni xato.")
    if student:
        verify_student(msi, rows, payload, expected)
    else:
        require(not rows("ServiceInstall") and not rows("ServiceControl"), "Begona xizmat jadvali.")
    for comp in components:
        if student and comp["Attributes"] == "256":
            continue  # Xizmatning File KeyPath qiymati verify_student ichida tekshiriladi.
        marker = markers[comp["KeyPath"]]
        require(comp["Attributes"] == "260" and marker["Root"] == ("2" if student else "1")
                and marker["Key"] == role.markers and marker["Value"] == "#1" and
                marker["Name"] == marker["Component_"] == comp["Component"], "Komponentning registr belgisi xato.")
    shortcut, = rows("Shortcut")
    exe, = [r for r in rows("File") if r["FileName"] == f"NetSchool.{role.name}.exe"]
    require(shortcut["Target"] == "[#" + exe["File"] + "]" and shortcut["Directory_"] == "ProgramMenuFolder"
            and shortcut["WkDir"] == role.name + "Directory", "Yorliq nishoni xato.")
    media, = rows("Media")
    require(media["Cabinet"].startswith("#") and int(media["LastSequence"]) == len(expected), "Ichki CAB xato.")
    dirs = {r["Directory"]: r for r in rows("Directory")}
    if not student:
        require(dirs["UserPrograms"]["Directory_Parent"] == "LocalAppDataFolder" and
                dirs["TeacherDirectory"]["Directory_Parent"] == "UserPrograms", "O‘rnatish manzili xato.")

    cleanups = rows("RemoveFile")
    owned = set(dirs) - {"TARGETDIR", "ProgramMenuFolder", "ProgramFiles64Folder", "LocalAppDataFolder", "UserPrograms"}
    require(all(not r["FileName"] and r["InstallMode"] == "2" and r["DirProperty"] in owned for r in cleanups)
            and role.name + "Directory" in {r["DirProperty"] for r in cleanups}, "Bo‘sh kataloglarni tozalash doirasi xato.")

    with tempfile.TemporaryDirectory() as tmp:
        extracted = Path(tmp) / "msi"
        extracted.mkdir()
        subprocess.run(["msiextract", "-C", extracted, msi], check=True, stdout=subprocess.DEVNULL)
        prefix = "NetSchool Student/" if student else "Programs/NetSchool Teacher/"
        require(hashes(extracted) == {prefix + k: v for k, v in expected.items()},
                "Chiqarilgan MSI daraxti publish bilan bir xil emas.")
    print(f"{manifest['version']}: {len(expected)} fayl SHA-256 bo‘yicha tekshirildi.")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    add_role(parser)
    parser.add_argument("payload", type=Path)
    parser.add_argument("release", type=Path)
    args = parser.parse_args()
    verify(args.payload.resolve(), args.release.resolve(), role=ROLES[args.role])
