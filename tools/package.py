"""Build the unpacked browser extension as a reproducible release ZIP."""

import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_STORED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension"
DIST = ROOT / "dist"
IGNORED = {"_metadata", "__macosx", "thumbs.db", "desktop.ini"}


def main():
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8-sig"))
    version = manifest["version"]
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,3}", version):
        raise ValueError(f"Invalid extension version: {version!r}")

    DIST.mkdir(exist_ok=True)
    target = DIST / f"Behance-Video-Saver-v{version}.zip"
    entries = sorted(path.relative_to(SOURCE).as_posix() for path in SOURCE.rglob("*")
                     if path.is_file())
    with TemporaryDirectory(dir=DIST) as stage:
        staged_zip = Path(stage) / target.name
        with ZipFile(staged_zip, "w") as archive:
            for name in entries:
                if any(part.startswith(".") or part.lower() in IGNORED
                       for part in name.split("/")):
                    continue
                # Fixed metadata and stored bytes give identical ZIPs across platforms.
                entry = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, (SOURCE / name).read_bytes(), ZIP_STORED)
        staged_zip.replace(target)
    print(target)


if __name__ == "__main__":
    main()
