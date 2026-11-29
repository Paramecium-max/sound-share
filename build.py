#!/usr/bin/env python3
"""Build SoundFlow release artifacts for Windows x64 and Android ARM and x86 ABIs."""
import argparse
import os
from pathlib import Path
import shlex
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
TARGETS = ("windows-x64", "android-arm64", "android-arm32", "android-x86", "android-x86_64")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=TARGETS, action="append",
                        help="Repeat to select targets. The default builds all targets.")
    parser.add_argument("--release-dir", type=Path, default=ROOT / "release")
    parser.add_argument("--windows-format", choices=("zip", "installer", "dir"), default="zip",
                        help="Windows output format. ZIP and installer use existing Authenticode signing settings.")
    parser.add_argument("--dry-run", action="store_true", help="Show commands without building or writing files.")
    args = parser.parse_args()
    selected = set(args.target or TARGETS)
    release_dir = args.release_dir.resolve()

    commands = []
    if "windows-x64" in selected:
        windows = ([sys.executable, ROOT / "desktop/package_windows.py"] if os.name == "nt"
                   else ["bash", ROOT / "desktop/build_windows.sh"])
        windows.extend(("--output", release_dir / "windows"))
        if args.windows_format != "dir":
            windows.append("--" + args.windows_format)
        commands.append(windows)

    android = [sys.executable, ROOT / "soundflow-android/build.py", "--release-dir", release_dir / "android"]
    for target in TARGETS:
        if target.startswith("android-") and target in selected:
            android.extend(("--arch", target.removeprefix("android-")))
    if "--arch" in android:
        commands.append(android)

    for command in commands:
        argv = [str(arg) for arg in command]
        print("+", shlex.join(argv), flush=True)
        if not args.dry_run:
            subprocess.run(argv, cwd=ROOT, check=True)


if __name__ == "__main__":
    main()
