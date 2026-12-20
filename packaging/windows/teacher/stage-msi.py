"""Imzolashdan qaytgan MSI ni asl mahsulot va fayllar bilan solishtirib, Setup uchun bog‘laydi."""
import argparse
import json
from pathlib import Path
import shutil
import tempfile

from build import ROLES, add_role, digest
from verify import verify


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    add_role(parser)
    for name in ("payload", "original_release", "final_msi", "new_directory"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    role = ROLES[args.role]
    dest = args.new_directory.resolve()
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        parser.error("Natija uchun yangi katalog bering.")
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / "release"
        stage.mkdir()
        msi = stage / role.msi
        shutil.copyfile(args.final_msi, msi)
        manifest = verify(args.payload.resolve(), args.original_release.resolve(), msi, role)
        manifest["artifacts"] = {role.msi: digest(msi)}
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        stage.rename(dest)


if __name__ == "__main__":
    main()
