#!/usr/bin/env python3
"""Build the current SoundFlow source for Android 6 x86 or x86_64."""
import argparse
import hashlib
import importlib.util
from pathlib import Path
import shutil
import tempfile
import xml.etree.ElementTree as ET

PROJECT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--arch", choices=("x86", "x86_64"), default="x86")
    parser.add_argument("--keys-dir", type=Path, required=True,
                        help="Directory containing soundflow.jks and signing.json for the installed APK")
    args = parser.parse_args()

    keys = args.keys_dir.resolve()
    if any(not (keys / name).is_file() for name in ("soundflow.jks", "signing.json")):
        parser.error("--keys-dir must contain the existing signing files")
    output = args.output.resolve()

    spec = importlib.util.spec_from_file_location("soundflow_builder", PROJECT / "build.py")
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    with tempfile.TemporaryDirectory(prefix="soundflow-android6-") as temporary:
        stage = Path(temporary)
        for name in ("src", "res", "web", "native", "upstream", "libs", "stubs"):
            (stage / name).symlink_to(PROJECT / name, target_is_directory=True)
        (stage / "Cargo.toml").symlink_to(PROJECT / "Cargo.toml")
        (stage / "Cargo.lock").symlink_to(PROJECT / "Cargo.lock")
        (stage / "keys").symlink_to(keys, target_is_directory=True)
        shutil.copytree(PROJECT / "assets", stage / "assets")
        manifest = ET.parse(PROJECT / "AndroidManifest.xml")
        ET.register_namespace("android", "http://schemas.android.com/apk/res/android")
        manifest.getroot().find("uses-sdk").set(builder.ANDROID_NS + "minSdkVersion", "23")
        manifest.write(stage / "AndroidManifest.xml", encoding="utf-8", xml_declaration=True)

        builder.PROJ = stage
        builder.BUILD = builder.BUILD / f"android6-{args.arch}"
        builder.MIN_SDK = "23"
        builder.NATIVE_API = 23
        builder.WEB_TARGET = "chrome92"
        builder.BUILD.mkdir(parents=True, exist_ok=True)
        cache = builder.BUILD.parent / "adb-dependencies"
        if cache.is_dir():
            shutil.copytree(cache, builder.BUILD / "adb-dependencies", dirs_exist_ok=True)
        builder.build_ui_bundle()
        libraries = builder.build_android_assets((args.arch,))
        native_library = builder.build_rust_so(args.arch)
        candidate = builder.build_apk(args.arch, native_library, libraries[args.arch])
        output.mkdir(parents=True, exist_ok=True)
        final = output / f"SoundFlow-{builder.VERSION}-android6-{args.arch}.apk"
        shutil.move(candidate, final)
        print(final)
        print("SHA-256", hashlib.sha256(final.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
