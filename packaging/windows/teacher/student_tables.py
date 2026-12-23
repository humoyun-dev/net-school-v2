"""Mashina MSI jadvallaridagi fayl, registr, xizmat va amallar doirasini tekshiradi."""
from pathlib import Path
import subprocess

from build import (OWNER_KEY, PACKAGE_VALUE, RESTORE_ACTION, RESTORE_CONDITION, SERVICE_ARGS, SERVICE_COMMANDS, SERVICE_FILE,
                   SERVICE_GUARD, SERVICE_KEY, SERVICE_TABLES, STUDENT, sequence, service_rows)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def verify_student(msi, rows, payload, files):
    allowed = set("""
        _SummaryInformation _ForceCodepage Media AdminUISequence AdminExecuteSequence AdvtExecuteSequence
        InstallUISequence InstallExecuteSequence Property Upgrade Shortcut Registry FeatureComponents
        File Directory RemoveFile LaunchCondition Component ServiceControl ServiceInstall Feature
        MsiFileHash RegLocator AppSearch CustomAction
    """.split()) | {table for table, _, _ in SERVICE_TABLES}
    empty = set("ActionText Binary Condition CreateFolder Environment Error Icon IniFile RemoveIniFile Signature".split())
    tables = set(subprocess.check_output(["msiinfo", "tables", msi], text=True).splitlines())
    # Restart amali SERVICE_START talab qiladi, Windows Installer uni so'ramaydi: haqiqiy Windows'da 1939/1603 (Wine bajarmaydi).
    require("MsiServiceConfigFailureActions" not in tables,
            "MsiServiceConfigFailureActions qaytgan: Windows'da o'rnatish 1939 bilan yiqiladi.")
    require(not tables - allowed - empty and not any(rows(t) for t in empty & tables),
            "Kutilmagan MSI jadvali yoki qo‘shimcha amal.")
    streams = set(subprocess.check_output(["msiinfo", "streams", msi]).decode().split("\n")) - {""}
    require({"student.cab", "\x05SummaryInformation"} <= streams <=
            {"student.cab", "\x05SummaryInformation", "\x05DigitalSignature", "\x05MsiDigitalSignatureEx"},
            "Begona ichki MSI oqimi.")
    media, = rows("Media")
    require(media["Cabinet"] == "#student.cab" and not media["Source"], "Ichki student.cab kerak.")
    props = {r["Property"] for r in rows("Property")}
    number = sequence(payload)
    require(props == set("ProductCode ProductVersion ProductName ProductLanguage Manufacturer UpgradeCode ALLUSERS SecureCustomProperties REINSTALLMODE".split())
            | ({"NETSCHOOLSEQUENCE"} if number else set()), "MSI katalogi yoki xatti-harakatini o‘zgartiruvchi xossa.")
    require({r["Property"]: r["Value"] for r in rows("Property")}["REINSTALLMODE"] == "amus", "Fayllar versiyadan qat’i nazar yozilishi kerak.")
    require(not number or {r["Property"]: r["Value"] for r in rows("Property")}["NETSCHOOLSEQUENCE"] == number,
            "MSI dagi tartib raqami publish'nikidan farq qiladi.")

    def dir_id(path):
        return "StudentDirectory" if path == Path(".") else STUDENT.ident("D", path.as_posix())

    dirs = {
        "TARGETDIR": ("", "SourceDir"), "ProgramMenuFolder": ("TARGETDIR", "."),
        "ProgramFiles64Folder": ("TARGETDIR", "."), "StudentDirectory": ("ProgramFiles64Folder", "NetSchool Student")
    }
    components = {r["Component"]: r for r in rows("Component")}
    entries = {r["File"]: r for r in rows("File")}
    require(len(entries) == len(files), "Fayllar soni xato.")
    owned_dirs = set()
    for rel in files:
        path = Path(rel)
        for parent in path.parents:
            if parent != Path("."):
                dirs[dir_id(parent)] = (dir_id(parent.parent), parent.name)
        cid, fid = STUDENT.ident("C", rel), STUDENT.ident("F", rel)
        comp, file = components[cid], entries[fid]
        owned_dirs.add(dir_id(path.parent))
        require(file["FileName"] == path.name and file["Component_"] == cid and
                int(file["FileSize"]) == (payload / rel).stat().st_size and comp["Directory_"] == dir_id(path.parent)
                and not comp["Condition"] and comp["ComponentId"] == STUDENT.guid("component/" + rel.casefold()),
                f"MSI faylining komponenti yoki o‘rnatish yo‘li xato: {rel}")
        require((comp["Attributes"], comp["KeyPath"]) == (("256", fid) if rel == SERVICE_FILE else ("260", "R" + cid)),
                f"Komponent KeyPath xato: {rel}")
    require({r["Directory"]: (r["Directory_Parent"], r["DefaultDir"]) for r in rows("Directory")} == dirs,
            "Fayllar faqat ProgramFiles64Folder/NetSchool Student ichida bo‘lishi kerak.")
    require({r["DirProperty"] for r in rows("RemoveFile")} == owned_dirs, "Kataloglarni tozalash doirasi xato.")
    feature, = rows("Feature")
    require(feature["Feature"] == "Student" and feature["Level"] == "1" and not feature["Feature_Parent"] and
            {(r["Feature_"], r["Component_"]) for r in rows("FeatureComponents")} == {("Student", c) for c in components},
            "Talaba MSI komponentlari to‘liq ulanmagan.")
    shortcut, = rows("Shortcut")
    shortcut_id = STUDENT.ident("C", "@student-shortcut")
    require(shortcut["Name"] == "NetSchool Student" and shortcut["Component_"] == shortcut_id and
            not shortcut["Arguments"] and components[shortcut_id]["Directory_"] == "ProgramMenuFolder" and
            components[shortcut_id]["KeyPath"] == "R" + shortcut_id and not components[shortcut_id]["Condition"],
            "Umumiy Start menyu yorlig‘i xato.")

    service_id = STUDENT.ident("C", SERVICE_FILE)
    install, = rows("ServiceInstall")
    require(install == dict(ServiceInstall="InstallStudent", Name="NetSchoolStudent", DisplayName="NetSchool Student",
                            ServiceType="16", StartType="2", ErrorControl="32769", LoadOrderGroup="", Dependencies="",
                            StartName="LocalSystem", Password="", Arguments="--student-service",
                            Component_=service_id, Description=""), "Xizmat konfiguratsiyasi xato.")
    control, = rows("ServiceControl")
    # 163 = o'rnatishda boshlash (1) va to'xtatish (2), o'chirishda to'xtatish (32) va o'chirish (128).
    require(control == dict(ServiceControl="ControlStudent", Name="NetSchoolStudent", Event="163", Arguments="",
                            Wait="1", Component_=service_id), "Xizmatni ishga tushirish/to‘xtatish/o‘chirish shartlari xato.")
    for table, expected_row in service_rows(service_id).items():
        require(rows(table) == [expected_row], f"{table} (xizmat DACL'i yoki recovery) xato.")
    require({r["Registry"]: r for r in rows("Registry")}.get("SourcePackage") ==
            dict(Registry="SourcePackage", Root="2", Key=OWNER_KEY, Name=PACKAGE_VALUE, Value="[OriginalDatabase]", Component_=service_id),
            "O'rnatish manbasi belgisi xato.")
    target = "[#" + STUDENT.ident("F", SERVICE_FILE) + "]"
    markers = {r["Registry"]: r for r in rows("Registry")}
    searches = {"SvcType": (SERVICE_KEY, "Type"), "SvcImage": (SERVICE_KEY, "ImagePath")}
    for prop, name, kind, quoted in SERVICE_COMMANDS:
        command = (f'"{target}"' if quoted else target) + " " + SERVICE_ARGS
        stored = ("#%" if kind == "expandable" else "") + command
        require(markers[prop] == dict(Registry=prop, Root="2", Key=OWNER_KEY, Name=name, Value=stored, Component_=service_id),
                "Xizmatga egalik qiluvchi HKLM belgisi xato.")
        searches[prop] = (OWNER_KEY, name)
    require({r["Property"]: r["Signature_"] for r in rows("AppSearch")} == {p: "Search" + p for p in searches},
            "Begona xizmatni tekshirish qoidasi xato.")
    require({r["Signature_"]: (r["Root"], r["Key"], r["Name"], r["Type"]) for r in rows("RegLocator")} ==
            {"Search" + p: ("2", key, name, "18") for p, (key, name) in searches.items()}, "HKLM64 RegLocator xato.")
    require(SERVICE_GUARD in {r["Condition"] for r in rows("LaunchCondition")}, "Xizmat nomi bandligini tekshirish kerak.")
    allowed_actions = set("""
        CostInitialize FileCost CostFinalize AppSearch FindRelatedProducts LaunchConditions ValidateProductID
        MigrateFeatureStates InstallValidate InstallInitialize RemoveExistingProducts ProcessComponents UnpublishFeatures
        StopServices DeleteServices RemoveRegistryValues RemoveShortcuts RemoveFiles InstallFiles CreateShortcuts
        WriteRegistryValues InstallServices MsiConfigureServices StartServices RegisterUser RegisterProduct PublishFeatures
        PublishProduct InstallFinalize ExecuteAction InstallAdminPackage
    """.split())
    action, = rows("CustomAction")
    # 3090 = o'rnatilgan exe (18) + deferred (1024) + impersonate'siz (2048); davom etish biti (64) yo'q.
    require((action["Action"], action["Type"], action["Source"], action["Target"]) ==
            (RESTORE_ACTION, "3090", STUDENT.ident("F", SERVICE_FILE), "uninstall"), "Cheklovlarni qaytarish amali xato.")
    for table in sorted(t for t in tables if t.endswith("Sequence")):
        seq = {r["Action"]: (int(r["Sequence"]), r["Condition"]) for r in rows(table)}
        custom = {RESTORE_ACTION} if table == "InstallExecuteSequence" else set()
        require(not set(seq) - allowed_actions - custom and custom <= set(seq), "Ruxsat berilmagan yoki yetishmayotgan MSI amali.")
        if table in ("InstallUISequence", "InstallExecuteSequence"):
            require(not any(seq[a][1] for a in ("FindRelatedProducts", "AppSearch", "LaunchConditions")) and
                    max(seq["FindRelatedProducts"][0], seq["AppSearch"][0]) < seq["LaunchConditions"][0],
                    "LaunchConditions dan oldin egalik tekshirilishi kerak.")
        if table == "InstallExecuteSequence":
            order = ["LaunchConditions", "InstallInitialize", "RemoveExistingProducts", "StopServices", "DeleteServices",
                     "RemoveFiles", "InstallFiles", "InstallServices", "MsiConfigureServices", "StartServices", "InstallFinalize"]
            require(all(seq[a][0] < seq[b][0] for a, b in zip(order, order[1:])) and
                    seq["RemoveExistingProducts"][1] == "OLDERSTUDENT OR REMOVENEWERSTUDENT", "Xizmat tranzaksiyasi tartibi xato.")
            # Xizmat to'xtagach, o'chirilishidan va fayllardan oldin; yangilashda emas.
            require(seq["StopServices"][0] < seq[RESTORE_ACTION][0] < seq["DeleteServices"][0] < seq["RemoveFiles"][0]
                    and seq[RESTORE_ACTION][1] == RESTORE_CONDITION, "Cheklovlarni qaytarish amalining tartibi yoki sharti xato.")
