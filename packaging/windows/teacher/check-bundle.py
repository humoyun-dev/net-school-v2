"""Win-x64 PE ichida aynan tasdiqlangan MSI va reliz manifesti borligini tekshiradi."""
import argparse
import hashlib
import json
import mmap
from pathlib import Path
import struct
from build import ROLES, add_role

parser = argparse.ArgumentParser(description=__doc__)
add_role(parser)
parser.add_argument("release", type=Path)
parser.add_argument("publish", type=Path)
args = parser.parse_args()
role = ROLES[args.role]
release, publish = args.release, args.publish
setup = publish / f"NetSchool-{role.name}-Setup.exe"
if set(publish.iterdir()) != {setup}:
    raise ValueError("Toza publish katalogida bitta Setup.exe kutilgan.")
manifest = (release / "manifest.json").read_bytes()
msi = release / role.msi
with setup.open("rb") as reader, mmap.mmap(reader.fileno(), 0, access=mmap.ACCESS_READ) as image, msi.open("rb") as src:
    pe, = struct.unpack_from("<I", image, 60)
    if image[:2] != b"MZ" or image[pe:pe + 6] != b"PE\0\0\x64\x86":
        raise ValueError("x64 PE kerak.")
    prefix = src.read(65536)
    start = image.find(prefix)
    if start == -1 or image.find(prefix, start + 1) != -1 or image.find(manifest) == -1:
        raise ValueError("Setup ichida kutilgan MSI yoki manifest topilmadi.")
    with memoryview(image)[start:start + msi.stat().st_size] as embedded:
        actual = hashlib.sha256(embedded).hexdigest()
    src.seek(0)
    if actual != hashlib.file_digest(src, "sha256").hexdigest() or actual != json.loads(manifest)["artifacts"][msi.name]:
        raise ValueError("MSI baytlari mos kelmadi.")
print(f"Win-x64 Setup: ichki MSI {msi.stat().st_size} bayt, SHA-256 {actual}")
