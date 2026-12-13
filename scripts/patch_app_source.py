#!/usr/bin/env python3
"""Point the ST-Ctrl Android app's update checks at Zrsonist124/stc.

Usage:
    python scripts/patch_app_source.py <upstream-source-root>

``<upstream-source-root>`` is a checkout of wancDDY/ST-Ctrl -- the directory
that contains ``tavern-app/``.  Only the three update/UI files are edited:

  * app/src/main/java/com/tavern/app/update/UpdateChecker.kt
  * app/src/main/java/com/tavern/app/update/AppUpdateChecker.kt
  * app/src/main/java/com/tavern/app/console/pages/CoreUpdateScreen.kt

Everything else stays upstream on purpose (memoryModelUrl in
app/build.gradle.kts, the AGPL source link in LanProxy.kt and
ABOUT_SOURCE_REPO in SettingsSubPages.kt), so this script refuses to run
when the expected strings are missing: a silent no-op after an upstream
layout change would publish an APK that still updates from the author's
repository.

One build file is edited, and for a build reason rather than a branding one:
``tavern-app/app/build.gradle.kts`` ships a prebuilt ``libc++_shared.so`` in
``src/main/jniLibs`` while the CMake build also emits one (AGP's default STL
for CMake is the shared variant), so ``mergeReleaseNativeLibs`` fails with
"2 files found with path 'lib/arm64-v8a/libc++_shared.so'".  A ``pickFirsts``
entry in the ``packaging.jniLibs`` block settles it.  That block must exist
exactly as written below; a missing anchor is an error, not a silent skip.

The files are rewritten as bytes, which leaves their encoding and line
endings untouched.  This is intentionally not idempotent: a second run on
already patched sources reports zero replacements and exits non-zero, so
the workflow fails loudly instead of publishing twice from a stale tree.
"""

from __future__ import annotations

import sys
from pathlib import Path

OLD_OWNER = b"wancDDY/ST-Ctrl"
NEW_OWNER = b"Zrsonist124/stc"

# Only CoreUpdateScreen.kt carries this sentence; checking it separately
# catches a wording change that happens to leave the repository slug alone.
OLD_NOTE = "wancDDY/ST-Ctrl 的版本发布记录".encode("utf-8")
NEW_NOTE = "Zrsonist124/stc 的版本发布记录".encode("utf-8")

# (label, path relative to the source root, kind)
TARGETS = (
    (
        "UpdateChecker.kt",
        "tavern-app/app/src/main/java/com/tavern/app/update/UpdateChecker.kt",
        "checker",
    ),
    (
        "AppUpdateChecker.kt",
        "tavern-app/app/src/main/java/com/tavern/app/update/AppUpdateChecker.kt",
        "checker",
    ),
    (
        "CoreUpdateScreen.kt",
        "tavern-app/app/src/main/java/com/tavern/app/console/pages/CoreUpdateScreen.kt",
        "ui",
    ),
)


GRADLE_REL = "tavern-app/app/build.gradle.kts"

# Four lines straight out of the upstream file (LF endings).
PACKAGING_ANCHOR = (
    "    packaging {\n"
    "        jniLibs {\n"
    "            useLegacyPackaging = true\n"
    "        }\n"
    "    }\n"
)

PACKAGING_REPLACEMENT = (
    "    packaging {\n"
    "        jniLibs {\n"
    "            useLegacyPackaging = true\n"
    '            pickFirsts.add("**/libc++_shared.so")\n'
    "        }\n"
    "    }\n"
)


def patch_gradle_packaging(app_root: Path, errors: list[str]) -> None:
    """Let the CMake copy and the jniLibs copy of libc++_shared.so coexist."""
    path = app_root / "app/build.gradle.kts"
    if not path.is_file():
        errors.append(f"build.gradle.kts: missing file {path}")
        return

    text = path.read_bytes().decode("utf-8")
    if "**/libc++_shared.so" in text:
        print("build.gradle.kts: pickFirst for libc++_shared.so already present")
        return
    if PACKAGING_ANCHOR not in text:
        errors.append(
            "build.gradle.kts: packaging.jniLibs block does not match the "
            "expected four-line anchor; refusing to guess"
        )
        return

    path.write_bytes(text.replace(PACKAGING_ANCHOR, PACKAGING_REPLACEMENT).encode("utf-8"))
    print("build.gradle.kts: packaging.jniLibs pickFirsts += **/libc++_shared.so")


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: patch_app_source.py <upstream-source-root>", file=sys.stderr)
        return 2

    root = Path(argv[1]).expanduser().resolve()
    if not root.is_dir():
        print(f"ERROR: source root does not exist: {root}", file=sys.stderr)
        return 1

    app_root = root / "tavern-app"
    if not app_root.is_dir():
        print(
            f"ERROR: {app_root} is missing; is this a wancDDY/ST-Ctrl checkout?",
            file=sys.stderr,
        )
        return 1

    # The release keystore is gitignored upstream, so the directory does not
    # exist in a fresh clone.  Create it now; the workflow drops release.jks in.
    keystore_dir = app_root / "keystore"
    if keystore_dir.is_dir():
        print(f"keystore dir: {keystore_dir} (already exists)")
    else:
        keystore_dir.mkdir(parents=True, exist_ok=True)
        print(f"keystore dir: {keystore_dir} (created)")

    errors: list[str] = []
    total = 0

    for label, rel_path, kind in TARGETS:
        path = root / rel_path
        if not path.is_file():
            errors.append(f"{label}: missing file {path}")
            print(f"{label}: MISSING ({rel_path})")
            continue

        original = path.read_bytes()
        count = original.count(OLD_OWNER)
        total += count
        print(f"{label}: {count} x {OLD_OWNER.decode()} ({rel_path})")

        if count == 0:
            # Already patched or upstream renamed the repository.  Both cases
            # need a human, and publishing a stale update source is worse than
            # a red job.
            errors.append(
                f"{label}: no {OLD_OWNER.decode()} found -- upstream layout "
                "changed or the tree is already patched; refusing to continue"
            )
            continue

        patched = original.replace(OLD_OWNER, NEW_OWNER)
        if patched == original:
            errors.append(f"{label}: replacement produced no change")
            continue
        path.write_bytes(patched)

        before = len(errors)
        if NEW_OWNER not in patched:
            errors.append(f"{label}: {NEW_OWNER.decode()} is not present after patching")
        if kind == "checker" and OLD_OWNER in patched:
            errors.append(f"{label}: {OLD_OWNER.decode()} is still present after patching")
        if kind == "ui":
            if OLD_NOTE in patched:
                errors.append(f"{label}: old UI wording is still present")
            if NEW_NOTE not in patched:
                errors.append(f"{label}: new UI wording is missing")
        if len(errors) == before:
            print(f"{label}: OK -> {NEW_OWNER.decode()}")

    if errors:
        print("", file=sys.stderr)
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1

    patch_gradle_packaging(app_root, errors)
    if errors:
        print("", file=sys.stderr)
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1

    print(f"done: {total} replacement(s) across {len(TARGETS)} file(s), all checks passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
