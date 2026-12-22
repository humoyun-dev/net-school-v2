"""Tayyor win-x64 publish katalogidan oflayn o‘qituvchi yoki talaba MSI paketini yig‘adi."""

import argparse
from dataclasses import dataclass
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


EPOCH = 1704067200
SERVICE_FILE = "Service/NetSchool.Service.exe"
SERVICE_NAME = "NetSchoolStudent"
SERVICE_ACCOUNT = "LocalSystem"
SERVICE_ARGS = "--student-service"
# Xizmat DACL'i va recovery'ni o'rnatuvchi yozadi (ADR 0014; ProcessSecurity.ServiceSddl bilan bir xil): SYSTEM da o'z
# DACL'ida config o'zgartirish huquqi yo'q. wixl bu jadvallarni bilmaydi, shuning uchun msibuild bilan qo'shiladi.
SERVICE_SDDL = ("D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)"
                "(A;;CCLCSWLOCRRC;;;SU)")
# Event 5 = o'rnatishda va qayta o'rnatishda. 1/1/5 s da qayta ishga tushish, hisoblagich 86400 s; 4-turdagi qator: nol
# bo'lmagan kod bilan chiqish ham qulash. (jadval, ta'rif, qator)
SERVICE_TABLES = (
    ("MsiServiceConfigFailureActions",
     "`MsiServiceConfigFailureActions` CHAR(72) NOT NULL, `Name` CHAR(255) NOT NULL, `Event` SHORT NOT NULL, `ResetPeriod` LONG, "
     "`RebootMessage` CHAR(255) LOCALIZABLE, `Command` CHAR(255) LOCALIZABLE, `Actions` CHAR(255), `DelayActions` CHAR(255), "
     "`Component_` CHAR(72) NOT NULL",
     dict(MsiServiceConfigFailureActions="Recovery", Name=SERVICE_NAME, Event="5", ResetPeriod="86400", RebootMessage="",
          Command="", Actions="1[~]1[~]1", DelayActions="1000[~]1000[~]5000")),
    ("MsiServiceConfig",
     "`MsiServiceConfig` CHAR(72) NOT NULL, `Name` CHAR(255) NOT NULL, `Event` SHORT NOT NULL, `ConfigType` LONG NOT NULL, "
     "`Argument` CHAR(255), `Component_` CHAR(72) NOT NULL",
     dict(MsiServiceConfig="NonCrash", Name=SERVICE_NAME, Event="5", ConfigType="4", Argument="1")),
    ("MsiLockPermissionsEx",
     "`MsiLockPermissionsEx` CHAR(72) NOT NULL, `LockObject` CHAR(72) NOT NULL, `Table` CHAR(32) NOT NULL, "
     "`SDDLText` CHAR(0) NOT NULL, `Condition` CHAR(255)",
     dict(MsiLockPermissionsEx="ServiceDacl", LockObject="InstallStudent", Table="ServiceInstall", SDDLText=SERVICE_SDDL, Condition="")),
)
# O'rnatish manbasi: xizmat undan yangilanishning qaytish nuqtasini (N−1) saqlaydi.
PACKAGE_VALUE = "Package"
# Yig'ilgan yangilanish tartib raqami (publish-student.sh yozadi): yangilanishdan oldin MSI dan o'qiladi.
SEQUENCE_FILE = "Service/update.sequence"
ROLLBACK_PROPERTY = "NETSCHOOLROLLBACK"
# Yagona MSI amali: o'chirishda xizmat exe'si cheklovlarni SYSTEM nomidan qaytaradi (PackageMsi.CheckRestoreAction bilan bir xil).
RESTORE_ACTION = "RestoreRestrictions"
RESTORE_CONDITION = 'REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE'
SERVICE_KEY = rf"SYSTEM\CurrentControlSet\Services\{SERVICE_NAME}"
OWNER_KEY = r"Software\NetSchool\StudentInstaller"
# RegLocator xom matnda REG_EXPAND_SZ turini alohida belgilaydi. SCM yozgan buyruq satri
# bilan solishtirish uchun faqat o‘z File KeyPath manzilimizning to‘rtta aniq ko‘rinishini saqlaymiz.
SERVICE_COMMANDS = (
    ("OwnQE", "ServiceCommand", "expandable", True),
    ("OwnQS", "QuotedCommand", "string", True),
    ("OwnUE", "ExpandedBareCommand", "expandable", False),
    ("OwnUS", "BareCommand", "string", False),
)
# Qaytishda (NETSCHOOLROLLBACK) o'rnatilgani yangiroq bo'lishi, elektr uzilgan yangilashdan keyin esa mahsulot umuman qayd
# etilmagan bo'lishi mumkin: buyrug'i o'zimizniki bo'lgan xizmat baribir qabul qilinadi.
SERVICE_GUARD = ("(NOT SvcType AND NOT SvcImage) OR ((Installed OR OLDERSTUDENT OR NETSCHOOLROLLBACK) AND SvcImage AND "
                 "((SvcImage ~= OwnQE) OR (SvcImage ~= OwnQS) OR (SvcImage ~= OwnUE) OR (SvcImage ~= OwnUS)))")


@dataclass(frozen=True)
class Role:
    name: str
    family: uuid.UUID

    @property
    def product(self):
        return f"NetSchool {self.name}"

    @property
    def msi(self):
        return f"NetSchool-{self.name}.msi"

    @property
    def markers(self):
        return rf"Software\NetSchool\{self.name}Installer\Components"

    def guid(self, name):
        return "{" + str(uuid.uuid5(self.family, name)).upper() + "}"

    def ident(self, prefix, path):
        return prefix + uuid.uuid5(self.family, path.casefold()).hex


TEACHER = Role("Teacher", uuid.UUID("ae87a798-d48c-4a9f-8721-3439d59afe59"))
STUDENT = Role("Student", uuid.UUID("a0af4b52-604d-4ce8-baee-00ce3f927d38"))
ROLES = {"teacher": TEACHER, "student": STUDENT}


def add_role(parser):
    parser.add_argument("--role", choices=ROLES, default="teacher")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_pe(path):
    with path.open("rb") as f:
        if f.read(2) == b"MZ":
            f.seek(60)
            f.seek(struct.unpack("<I", f.read(4))[0])
            if f.read(6) == b"PE\0\0\x64\x86":
                return
    raise ValueError(f"x64 PE kerak: {path}")


def check_runtime(source, assembly, frameworks):
    config = json.loads((source / (assembly + ".runtimeconfig.json")).read_bytes())
    included = {f["name"] for f in config["runtimeOptions"].get("includedFrameworks", [])}
    if included != frameworks:
        raise ValueError(f"Mustaqil runtime kerak: {assembly}")


def check_student_runtime(source, assembly, frameworks):
    check_runtime(source, assembly, frameworks)
    deps = json.loads((source / (assembly + ".deps.json")).read_bytes())
    target = deps["runtimeTarget"]["name"]
    if not target.endswith("/win-x64"):
        raise ValueError(f"win-x64 talab qilinadi: {target}")
    for lib in deps["targets"][target].values():
        for kind in ("runtime", "native", "resources"):
            for asset, metadata in lib.get(kind, {}).items():
                name = Path(asset).name
                if kind == "resources":
                    name = Path(metadata["locale"]) / name
                path = source / name
                if not path.is_file():
                    raise ValueError(f"Publish tarkibi to‘liq emas: {path}")
                if kind == "native" and path.suffix.lower() in (".exe", ".dll"):
                    check_pe(path)
    for name in (assembly + ".dll", "System.Private.CoreLib.dll", "coreclr.dll", "hostfxr.dll", "hostpolicy.dll"):
        if not (source / name).is_file():
            raise ValueError(f"Mustaqil runtime fayli yo‘q: {source / name}")
    check_pe(source / (assembly + ".exe"))


def service_rows(cid):
    """Qo'shimcha xizmat jadvallarining kutilgan qatorlari (`Component_` xizmat komponenti)."""
    return {table: row if table == "MsiLockPermissionsEx" else dict(row, Component_=cid) for table, _, row in SERVICE_TABLES}


def sequence(payload):
    """Publish'ga yig'ilgan yangilanish tartib raqami; o'zini yangilamaydigan (dev) paketda None."""
    path = payload / SEQUENCE_FILE
    if not path.is_file():
        return None
    value = path.read_text().strip()
    if not re.fullmatch(r"[1-9][0-9]{0,17}", value):
        raise ValueError(f"Yangilanish tartib raqami yaroqsiz: {value}")
    return value


def check_publish(source, role=TEACHER):
    desktop = {"Microsoft.WindowsDesktop.App", "Microsoft.NETCore.App"}
    if role == STUDENT:
        check_student_runtime(source, "NetSchool.Student", desktop)
        check_student_runtime(source / "Service", "NetSchool.Service", {"Microsoft.NETCore.App"})
        check_pe(source / "NetSchool.Media.exe")
        required = ("System.Windows.Forms.dll", "NetSchool.Media.Windows.dll")
    else:
        check_runtime(source, "NetSchool.Teacher", desktop)
        check_pe(source / "NetSchool.Teacher.exe")
        check_pe(source / "NetSchool.Media.exe")
        required = ("coreclr.dll", "hostpolicy.dll", "PresentationFramework.dll", "NetSchool.Teacher.dll",
                    "NetSchool.Client.dll", "NetSchool.Media.Windows.dll")
    for name in required:
        if not (source / name).is_file():
            raise ValueError(f"Publish katalogida fayl yo‘q: {name}")


def snapshot(source, stage, role=TEACHER):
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
    check_publish(stage, role)
    return files


def author(version, files, role=TEACHER, number=None):
    sub = ET.SubElement
    ident, guid = role.ident, role.guid
    student = role == STUDENT
    older, newer = "OLDER" + role.name.upper(), "NEWER" + role.name.upper()
    fingerprint = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    product_code = guid(f"product/{version}/{fingerprint}")
    wix = ET.Element("Wix", xmlns="http://schemas.microsoft.com/wix/2006/wi")
    product = sub(wix, "Product", Id=product_code, UpgradeCode="{" + str(role.family).upper() + "}",
                  Name=role.product, Language="1033", Manufacturer="NetSchool", Version=version)
    sub(product, "Package", InstallerVersion="500", Compressed="yes", InstallScope="perMachine" if student else "perUser")
    sub(product, "Media", Id="1", Cabinet=role.name.lower() + ".cab", EmbedCab="yes")
    upgrade = sub(product, "Upgrade", Id=product.get("UpgradeCode"))
    sub(upgrade, "UpgradeVersion", Maximum=version, IncludeMaximum="no", Property=older)
    sub(upgrade, "UpgradeVersion", Minimum=version, IncludeMinimum="yes", OnlyDetect="yes", Property=newer)
    allowed = "Installed OR NOT " + newer
    if student:
        # Yangilanishdan qaytish (drayver): shu paket yangirog'ini o'zi olib tashlab o'rnatiladi, bitta tranzaksiyada.
        removing = "REMOVENEWERSTUDENT"
        sub(upgrade, "UpgradeVersion", Minimum=version, IncludeMinimum="no", Property=removing)
        # Fayl xarajati eski mahsulot o'chirilishidan OLDIN hisoblanadi: diskda shu yoki yangiroq versiyali fayl bo'lsa u
        # "o'rnatilmaydi" deb belgilanib, keyin eski mahsulot bilan birga yo'qolardi (ayniqsa qaytishda). Hamma fayl yoziladi.
        sub(product, "Property", Id="REINSTALLMODE", Value="amus")
        allowed += f" OR ({ROLLBACK_PROPERTY} AND {removing})"
        if number:
            sub(product, "Property", Id="NETSCHOOLSEQUENCE", Value=number)
    sub(product, "Condition", Message="Shu yoki yangiroq versiya o'rnatilgan.").text = allowed
    if student:
        sub(product, "Condition", Message="Mashina doirasida x64 o‘rnatish kerak.").text = 'VersionNT64 AND ALLUSERS = "1"'
        ownership = [(prop, OWNER_KEY, name) for prop, name, _, _ in SERVICE_COMMANDS]
        for prop, key, name in [("SvcType", SERVICE_KEY, "Type"), ("SvcImage", SERVICE_KEY, "ImagePath"), *ownership]:
            search = sub(product, "Property", Id=prop)
            sub(search, "RegistrySearch", Id="Search" + prop, Root="HKLM", Key=key, Name=name, Type="raw", Win64="yes")
        sub(product, "Condition", Message="NetSchoolStudent nomi boshqa xizmatga tegishli.").text = SERVICE_GUARD
    else:
        sub(product, "Condition", Message="O'rnatish faqat joriy foydalanuvchi uchun.").text = "NOT ALLUSERS"
    seq = sub(product, "InstallExecuteSequence")
    # Yangiroq versiya faqat qaytishda shu yergacha yetadi (aks holda yuqoridagi shart to'xtatadi).
    sub(seq, "RemoveExistingProducts", Sequence="1501").text = older + (" OR REMOVENEWERSTUDENT" if student else "")
    if student:
        # Yangilashda ishlamaydi (cheklovlar qoladi). Xatosi o'chirishni bekor qiladi (Return="check").
        sub(product, "CustomAction", Id=RESTORE_ACTION, FileKey=ident("F", SERVICE_FILE), ExeCommand="uninstall",
            Execute="deferred", Impersonate="no", Return="check")
        sub(seq, "Custom", Action=RESTORE_ACTION, After="StopServices").text = RESTORE_CONDITION

    root = sub(product, "Directory", Id="TARGETDIR", Name="SourceDir")
    if student:
        programs = sub(root, "Directory", Id="ProgramFiles64Folder")
    else:
        local = sub(root, "Directory", Id="LocalAppDataFolder")
        programs = sub(local, "Directory", Id="UserPrograms", Name="Programs")
    install = sub(programs, "Directory", Id=role.name + "Directory", Name=role.product)
    menu = sub(root, "Directory", Id="ProgramMenuFolder")
    feature = sub(product, "Feature", Id=role.name, Title=role.product, Level="1")
    directories = {Path("."): install}

    def directory(path):
        if path not in directories:
            directories[path] = sub(directory(path.parent), "Directory", Id=ident("D", path.as_posix()), Name=path.name)
        return directories[path]

    def component(folder, key):
        cid = ident("C", key)
        node = sub(folder, "Component", Id=cid, Guid=guid("component/" + key.casefold()), Win64="yes")
        if not (student and key == SERVICE_FILE):
            sub(node, "RegistryValue", Id="R" + cid, Root="HKLM" if student else "HKCU", Key=role.markers,
                Name=cid, KeyPath="yes", Type="integer", Value="1")
        sub(feature, "ComponentRef", Id=cid)
        return node

    owned_dirs = set()
    for rel in files:
        path = Path(rel)
        node = component(directory(path.parent), rel)
        file = sub(node, "File", Id=ident("F", rel), Name=path.name, Source="payload/" + rel)
        if student and rel == SERVICE_FILE:
            file.set("KeyPath", "yes")
            sub(node, "ServiceInstall", Id="InstallStudent", Name=SERVICE_NAME, DisplayName=role.product,
                Type="ownProcess", Start="auto", ErrorControl="normal", Account=SERVICE_ACCOUNT,
                Arguments=SERVICE_ARGS, Vital="yes")
            sub(node, "ServiceControl", Id="ControlStudent", Name=SERVICE_NAME, Start="install", Stop="both", Remove="uninstall",
                Wait="yes")
            sub(node, "RegistryValue", Id="SourcePackage", Root="HKLM", Key=OWNER_KEY, Name=PACKAGE_VALUE, Type="string",
                Value="[OriginalDatabase]")
            for prop, name, kind, quoted in SERVICE_COMMANDS:
                target = "[#" + file.get("Id") + "]"
                command = (f'"{target}"' if quoted else target) + " " + SERVICE_ARGS
                sub(node, "RegistryValue", Id=prop, Root="HKLM", Key=OWNER_KEY, Name=name, Type=kind, Value=command)
        if path.parent not in owned_dirs:
            sub(node, "RemoveFolder", Id=ident("Empty", path.parent.as_posix()), On="uninstall")
            owned_dirs.add(path.parent)
    node = component(menu, "@" + role.name.lower() + "-shortcut")
    sub(node, "Shortcut", Id=role.name + "Shortcut", Name=role.product, Directory="ProgramMenuFolder",
        WorkingDirectory=install.get("Id"), Target="[#" + ident("F", f"NetSchool.{role.name}.exe") + "]")
    return ET.tostring(wix, encoding="utf-8", xml_declaration=True), product_code


def run(*args, cwd):
    subprocess.run(args, cwd=cwd, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_role(parser)
    parser.add_argument("payload", type=Path)
    parser.add_argument("version")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    role = ROLES[args.role]
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", args.version) or any(
            int(n) > limit for n, limit in zip(args.version.split("."), [255, 255, 65535])):
        parser.error("MSI versiyasi: 0..255.0..255.0..65535")
    source, out = args.payload.resolve(), args.output.resolve()
    if out == source or out.is_relative_to(source):
        parser.error("Natija publish katalogidan tashqarida bo‘lishi kerak.")
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        files = snapshot(source, work / "payload", role)
        number = sequence(work / "payload") if role == STUDENT else None
        wxs, code = author(args.version, files, role, number)
        (work / "package.wxs").write_bytes(wxs)
        package = role.guid("package/" + hashlib.sha256(wxs + Path(__file__).read_bytes()).hexdigest())
        frozen = ["faketime", "-f", "2024-01-01 00:00:00"]
        run(*frozen, "wixl", "-a", "x64", "-o", role.msi, "package.wxs", cwd=work)
        if role == STUDENT:
            # wixl 0.106 Vital="yes" bitini yozmaydi. SCM ro‘yxatga ololmasa MSI tranzaksiyasi qaytsin.
            def query(text):
                run(*frozen, "msibuild", role.msi, "-q", text, cwd=work)

            query("UPDATE `ServiceInstall` SET `ErrorControl` = 32769 WHERE `ServiceInstall` = 'InstallStudent'")
            rows = service_rows(role.ident("C", SERVICE_FILE))
            for table, columns, _ in SERVICE_TABLES:
                query(f"CREATE TABLE `{table}` ({columns} PRIMARY KEY `{table}`)")
                filled = {name: value for name, value in rows[table].items() if value}
                names = ",".join(f"`{name}`" for name in filled)
                numbers = {"Event", "ResetPeriod", "ConfigType"}
                values = ",".join(value if name in numbers else f"'{value}'" for name, value in filled.items())
                query(f"INSERT INTO `{table}` ({names}) VALUES ({values})")
            # InstallServices (5800) va StartServices (5900) orasida.
            query("INSERT INTO `InstallExecuteSequence` (`Action`,`Sequence`) VALUES ('MsiConfigureServices', 5850)")
        run(*frozen, "msibuild", role.msi, "-s", role.product, "NetSchool", "x64;1033", package, cwd=work)
        manifest = dict(version=args.version, productCode=code, packageCode=package, files=files,
                        artifacts={role.msi: digest(work / role.msi)})
        shutil.copyfile(work / role.msi, out / role.msi)
        (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        print(f"{args.version}: {len(files)} fayl, {code}", flush=True)


if __name__ == "__main__":
    main()
