#!/usr/bin/env python3
"""Point the ST-Ctrl Android app's update checks at Zrsonist124/stc.

Usage:
    python scripts/patch_app_source.py <upstream-source-root>

``<upstream-source-root>`` is a checkout of wancDDY/ST-Ctrl -- the directory
that contains ``tavern-app/``.  The repository slug appears in the Kotlin
sources of the update feed and the update checkers:

  * app/src/main/java/com/tavern/app/update/*.kt
      v2.1.0 and earlier: UpdateChecker.kt, AppUpdateChecker.kt
      v2.2.0 and later:  ReleaseFeedClient.kt, AppUpdateChecker.kt
  * app/src/main/java/com/tavern/app/console/pages/CoreUpdateScreen.kt
      v2.1.0 and earlier only, for the "list comes from <repo>" note.

Every file under ``update/`` that mentions the author repository is patched,
and so is the UI note where it still exists.  The script refuses to run when
no update source was patched, when the app update checker was not among them,
or when the author repository is still present after patching: a silent no-op
after an upstream refactor would publish an APK that still updates from the
author's repository.

Everything else stays upstream on purpose (memoryModelUrl in
app/build.gradle.kts, the AGPL source link in LanProxy.kt and
ABOUT_SOURCE_REPO in SettingsSubPages.kt).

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

# The v2.1-era UI note (a superset of the slug above).  Replacing the slug
# turns it into the new note automatically; this constant is only used to
# prove the old wording is gone afterwards.
OLD_NOTE = "wancDDY/ST-Ctrl 的版本发布记录".encode("utf-8")

UPDATE_DIR = "tavern-app/app/src/main/java/com/tavern/app/update"
UPDATE_FILES = (
    "tavern-app/app/src/main/java/com/tavern/app/update/ReleaseFeedClient.kt",
    "tavern-app/app/src/main/java/com/tavern/app/update/UpdateChecker.kt",
    "tavern-app/app/src/main/java/com/tavern/app/update/AppUpdateChecker.kt",
)
UI_FILES = (
    "tavern-app/app/src/main/java/com/tavern/app/console/pages/CoreUpdateScreen.kt",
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


def find_targets(root: Path) -> list[Path]:
    """Every Kotlin file we own: all of update/ plus the legacy UI screen."""
    targets: list[Path] = []
    update_dir = root / UPDATE_DIR
    if update_dir.is_dir():
        targets.extend(sorted(p for p in update_dir.rglob("*.kt") if p.is_file()))
    for rel in UI_FILES:
        path = root / rel
        if path.is_file():
            targets.append(path)
    for rel in UPDATE_FILES:
        path = root / rel
        if path.is_file() and path not in targets:
            targets.append(path)
    return targets


def patch_owner_strings(root: Path, errors: list[str]) -> tuple[int, list[str]]:
    """Replace the author repository slug in the update/UI sources."""
    patched_names: list[str] = []
    total = 0
    for path in find_targets(root):
        original = path.read_bytes()
        count = original.count(OLD_OWNER)
        if count == 0:
            continue
        patched = original.replace(OLD_OWNER, NEW_OWNER)
        if patched == original:
            errors.append(f"{path.name}: replacement produced no change")
            continue
        path.write_bytes(patched)
        total += count
        patched_names.append(path.name)
        print(f"{path.name}: {count} x {OLD_OWNER.decode()} ({path.relative_to(root).as_posix()})")
        if OLD_OWNER in patched:
            errors.append(f"{path.name}: {OLD_OWNER.decode()} is still present after patching")
        if NEW_OWNER not in patched:
            errors.append(f"{path.name}: {NEW_OWNER.decode()} is not present after patching")
        if OLD_NOTE in patched:
            errors.append(f"{path.name}: old UI wording is still present")

    if total == 0:
        errors.append(
            f"no file under {UPDATE_DIR} mentions {OLD_OWNER.decode()} -- upstream "
            "layout changed or the tree is already patched; refusing to continue"
        )

    # The core/app release feed must have moved to this repository, and so must
    # the app update checker.  Check by file name so an upstream rename that
    # drops one of them fails loudly instead of publishing stale URLs.
    if not any(name in patched_names for name in ("ReleaseFeedClient.kt", "UpdateChecker.kt")):
        errors.append(
            "ReleaseFeedClient.kt / UpdateChecker.kt was not patched -- the core and "
            "app update feed would still point at the author repository"
        )
    if "AppUpdateChecker.kt" not in patched_names:
        errors.append(
            "AppUpdateChecker.kt was not patched -- app updates would still point "
            "at the author repository"
        )
    return total, patched_names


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
    total, patched_names = patch_owner_strings(root, errors)

    patch_gradle_packaging(app_root, errors)
    if errors:
        print("", file=sys.stderr)
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1

    print(
        f"done: {total} replacement(s) across {len(patched_names)} file(s), "
        "all checks passed"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
