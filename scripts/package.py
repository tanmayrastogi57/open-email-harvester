"""Prepare the Firefox manifest and package both Manifest V3 targets."""
import argparse
import json
import shutil
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension"
DIST = ROOT / "dist"


def files(directory):
    return sorted(path for path in directory.rglob("*") if path.is_file())


def build(firefox_only):
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8"))
    overlay = json.loads((ROOT / "scripts/firefox-manifest.json").read_text(encoding="utf-8"))
    firefox = DIST / "firefox"
    firefox.mkdir(parents=True, exist_ok=True)
    extension_files = files(SOURCE)
    for source in extension_files:
        target = firefox / source.relative_to(SOURCE)
        target.parent.mkdir(parents=True, exist_ok=True)
        if source == SOURCE / "manifest.json":
            target.write_text(json.dumps({**manifest, **overlay}, indent=2) + "\n", encoding="utf-8")
        else:
            shutil.copyfile(source, target)
    if firefox_only:
        return

    version = manifest["version"]
    for directory, name in [(SOURCE, "extension"), (firefox, "firefox")]:
        archive = DIST / f"open-email-harvester-{name}-v{version}.zip"
        with ZipFile(archive, "w", ZIP_DEFLATED) as bundle:
            for source in extension_files:
                relative = source.relative_to(SOURCE)
                bundle.write(directory / relative, relative)
        print(archive)
    archive = DIST / f"open-email-harvester-v{version}.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED) as bundle:
        for source in extension_files + files(ROOT / "server") + files(ROOT / "scripts"):
            bundle.write(source, source.relative_to(ROOT))
        for name in ["package.json", "README.md", "LICENSE"]:
            bundle.write(ROOT / name, name)
    print(archive)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--firefox-only", action="store_true")
    build(parser.parse_args().firefox_only)
