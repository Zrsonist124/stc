#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
构建 ST-Ctrl 移动端兼容的 SillyTavern 核心包。

流程：
  1. 确定 SillyTavern 版本（--version 或取最新正式版）；
  2. 下载官方源码 zip 并解压；
  3. 用 core-runtime/ 覆盖官方源码（core-patches.json 除外）；
  4. 从 wancDDY/ST-Ctrl 的最新 st-* release 下载 tavern-core.zip，
     只取出其中的 node_modules/（Android 可用依赖，不跑 npm install）；
  5. 按 core-patches.json 逐条打运行时补丁；
  6. node --check 校验被补丁修改的 JS/CJS；
  7. 裁剪构建无关目录，打成根目录为 server.js 的 zip；
  8. 非 --dry-run 时发布到本仓库 release（tag st-<version>）。

只依赖 Python 3.11+ 标准库和 PATH 里的 node。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIR = REPO_ROOT / "core-runtime"
PATCHES_FILE = RUNTIME_DIR / "core-patches.json"

ST_REPO = "SillyTavern/SillyTavern"
CTRL_REPO = "wancDDY/ST-Ctrl"
CORE_ASSET = "tavern-core.zip"
TAG_PREFIX = "st-"

API = (os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")
UPLOAD_API = (os.environ.get("GITHUB_UPLOAD_URL") or "https://uploads.github.com").rstrip("/")

USER_AGENT = "stc-core-builder/1.0 (+https://github.com/Zrsonist124/stc)"

# 官方源码里对移动端核心无用的构建/测试内容。
PRUNE_NAMES = ("tests", "docker", "colab", "package-lock.json", ".git", ".github")

# 作者发布的 tavern-core.zip 里带了一批只对桌面开发/多架构有用的文件。
# 已验证可在 Android 运行的 1.19.1b 核心不含这些内容；剔除后 zip 约 88MB，
# 否则会接近 108MB，App 的下载与解压都更慢。需要完整上游依赖时加
# --keep-deps-extra。
DEPS_PRUNE_PREFIXES = (
    "node_modules/protobufjs/cli/",
    "node_modules/highlight.js/scss/",
)
DEPS_PRUNE_FILES = {
    "node_modules/.package-lock.json",
    "node_modules/@jsquash/avif/codec/enc/avif_enc_mt.wasm",
    "node_modules/sillytavern-transformers/dist/ort-wasm-threaded.wasm",
    "node_modules/sillytavern-transformers/dist/ort-wasm.wasm",
}

RELEASE_BODY_TEMPLATE = """SillyTavern {source_version} 移动端兼容核心{label}，由 `build-core` 流水线自动构建。

- 核心版本：{version}
- 上游源码：SillyTavern {source_version}
- 运行时：ST-Ctrl（移动端兼容层 + 内存引擎）
- 资产：`tavern-core.zip`（App「检查核心更新」使用）
- 解压后根目录即 `server.js`

### 上游更新日志

{upstream}
"""


class BuildError(RuntimeError):
    """可预期的构建失败，直接打印信息并退出 1。"""


def log(message):
    print("[build-core] " + str(message), flush=True)


def _text(raw):
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace")
    return str(raw)


def _ssl_context():
    return ssl.create_default_context()


def _base_headers(token=None, api=False):
    headers = {"User-Agent": USER_AGENT}
    if api:
        headers["Accept"] = "application/vnd.github+json"
        headers["X-GitHub-Api-Version"] = "2022-11-28"
    if token:
        headers["Authorization"] = "Bearer " + token
    return headers


def api_call(url, token=None, method="GET", payload=None, timeout=60):
    """调用 GitHub API，返回 (status, raw_body)；HTTP 错误也作为返回值。"""
    headers = _base_headers(token, api=True)
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=_ssl_context()) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()
    except urllib.error.URLError as exc:
        raise BuildError("GitHub API 请求失败: %s (%s)" % (url, exc.reason)) from None


def api_json(url, token=None, method="GET", payload=None):
    status, raw = api_call(url, token=token, method=method, payload=payload)
    if status not in (200, 201):
        raise BuildError("GitHub API HTTP %d: %s\n%s" % (status, url, _text(raw)[:800]))
    try:
        return json.loads(raw.decode("utf-8"))
    except ValueError as exc:
        raise BuildError("GitHub API 返回的不是 JSON: %s (%s)" % (url, exc)) from None


def fetch_bytes(url, accept=None, timeout=60):
    headers = {"User-Agent": USER_AGENT}
    if accept:
        headers["Accept"] = accept
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=_ssl_context()) as response:
            return response.read()
    except urllib.error.HTTPError as exc:
        raise BuildError("HTTP %d: %s" % (exc.code, url)) from None
    except urllib.error.URLError as exc:
        raise BuildError("网络错误: %s (%s)" % (url, exc.reason)) from None


def download_file(url, dest, timeout=180):
    """流式下载，失败重试 3 次；不要一次性读进内存。"""
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    last_error = None
    for attempt in range(1, 4):
        try:
            if dest.exists():
                dest.unlink()
            log("下载 %s（第 %d/3 次）" % (url, attempt))
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            started = time.monotonic()
            with urllib.request.urlopen(request, timeout=timeout, context=_ssl_context()) as response, \
                    open(dest, "wb") as output:
                total = int(response.headers.get("Content-Length") or 0)
                done = 0
                next_log = 32 * 1024 * 1024
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
                    done += len(chunk)
                    if done >= next_log:
                        if total:
                            log("  ... %.1f / %.1f MB" % (done / 1048576, total / 1048576))
                        else:
                            log("  ... %.1f MB" % (done / 1048576))
                        next_log += 32 * 1024 * 1024
            actual = dest.stat().st_size
            if total and actual != total:
                raise BuildError("下载不完整: 期望 %d 字节，实际 %d 字节" % (total, actual))
            log("下载完成: %s (%.1f MB, %.1fs)" % (
                dest.name, actual / 1048576, time.monotonic() - started))
            return dest
        except urllib.error.HTTPError as exc:
            last_error = exc
            log("下载失败 HTTP %d: %s" % (exc.code, _text(exc.read())[:300]))
            if exc.code in (401, 403, 404):
                break
        except Exception as exc:  # noqa: BLE001 - 网络/磁盘错误都重试
            last_error = exc
            log("下载失败: %s" % exc)
        time.sleep(2 * attempt)
    raise BuildError("下载失败: %s (%s)" % (url, last_error))


_PRERELEASE_RE = re.compile(r"(?i)(alpha|beta|rc|pre|preview|dev|nightly|snapshot)")
_VERSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def is_prerelease(tag):
    return bool(_PRERELEASE_RE.search(tag or ""))


def atom_tags(url):
    body = fetch_bytes(url, accept="application/atom+xml")
    try:
        root = ET.fromstring(body)
    except ET.ParseError as exc:
        raise BuildError("解析 atom 失败: %s" % exc) from None
    namespace = {"a": "http://www.w3.org/2005/Atom"}
    tags = []
    for entry in root.findall("a:entry", namespace):
        link = entry.find("a:link", namespace)
        href = link.get("href", "") if link is not None else ""
        if "/releases/tag/" in href:
            tags.append(href.rsplit("/", 1)[-1])
    return tags


def resolve_latest_stable(token=None):
    """优先用 API；失败（限流/网络）时退回 releases.atom。"""
    api_url = "%s/repos/%s/releases?per_page=10" % (API, ST_REPO)
    try:
        releases = api_json(api_url, token=token)
        for release in releases:
            if release.get("draft") or release.get("prerelease"):
                continue
            tag = str(release.get("tag_name") or "").strip()
            if tag:
                log("最新正式版（API）: %s" % tag)
                return tag
        raise BuildError("API 返回的 release 里没有正式版")
    except Exception as exc:  # noqa: BLE001 - 任何 API 问题都走 atom 回退
        log("API 获取 SillyTavern 版本失败: %s" % exc)
        log("回退到 releases.atom")

    try:
        tags = atom_tags("https://github.com/%s/releases.atom" % ST_REPO)
    except Exception as exc:  # noqa: BLE001
        raise BuildError("无法确定 SillyTavern 最新版本: %s" % exc) from None
    for tag in tags:
        if tag and not is_prerelease(tag):
            log("最新正式版（atom）: %s" % tag)
            return tag
    raise BuildError("atom 里没有找到非 prerelease 版本")


def normalize_version(version):
    value = (version or "").strip()
    if value.startswith(TAG_PREFIX):
        value = value[len(TAG_PREFIX):]
    if not value or not _VERSION_RE.fullmatch(value):
        raise BuildError("版本号不合法: %r（只允许字母、数字、点、下划线和短横线）" % version)
    return value


def download_source(version, work_dir):
    url = "https://codeload.github.com/%s/zip/refs/tags/%s" % (
        ST_REPO, urllib.parse.quote(version, safe=""))
    return download_file(url, Path(work_dir) / ("sillytavern-%s.zip" % version))


def safe_extract(zip_path, dest):
    dest = Path(dest).resolve()
    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            target = (dest / info.filename).resolve()
            if target != dest and dest not in target.parents:
                raise BuildError("源码 zip 含非法路径: %s" % info.filename)
        archive.extractall(dest)


def extract_source(zip_path, dest):
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    log("解压 SillyTavern 源码: %s" % Path(zip_path).name)
    safe_extract(zip_path, dest)
    tops = [p for p in dest.iterdir() if p.is_dir() and p.name != "__MACOSX"]
    if len(tops) != 1:
        raise BuildError("源码包结构异常：期望 1 个顶层目录，实际 %d 个 (%s)" % (
            len(tops), [p.name for p in tops]))
    log("源码目录: %s" % tops[0].name)
    return tops[0]


def overlay_runtime(src_dir):
    if not RUNTIME_DIR.is_dir():
        raise BuildError("找不到运行时目录: %s" % RUNTIME_DIR)
    copied = 0
    for path in sorted(RUNTIME_DIR.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(RUNTIME_DIR)
        if rel.as_posix() == "core-patches.json":
            continue
        if "__pycache__" in rel.parts or rel.name == ".DS_Store":
            continue
        target = src_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
        copied += 1
    log("覆盖运行时文件: %d 个" % copied)
    for required in ("server-wrapper.cjs", "chat-memory/engine.cjs", "public/vue-runtime.js"):
        if not (src_dir / required).is_file():
            raise BuildError("运行时缺少必要文件: %s" % required)


def url_exists(url):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT}, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=60, context=_ssl_context()) as response:
            return 200 <= response.status < 400
    except urllib.error.HTTPError:
        return False
    except urllib.error.URLError as exc:
        log("  HEAD 检查失败: %s (%s)" % (url, exc.reason))
        return False


def resolve_deps_asset(token=None):
    """返回 (release_tag, tavern-core.zip 下载地址)。"""
    api_url = "%s/repos/%s/releases?per_page=30" % (API, CTRL_REPO)
    try:
        releases = api_json(api_url, token=token)
        for release in releases:
            if release.get("draft") or release.get("prerelease"):
                continue
            tag = str(release.get("tag_name") or "").strip()
            if not tag.startswith(TAG_PREFIX):
                continue
            for asset in release.get("assets") or []:
                if (asset.get("name") or "") != CORE_ASSET:
                    continue
                url = asset.get("browser_download_url") or ""
                if url:
                    log("依赖来源（API）: %s/%s" % (tag, CORE_ASSET))
                    return tag, url
        raise BuildError("API 返回的 st-* release 里没有 %s" % CORE_ASSET)
    except Exception as exc:  # noqa: BLE001 - 限流时走 atom + 直链
        log("API 查找依赖资产失败: %s" % exc)
        log("回退到 releases.atom + 直链")

    try:
        tags = atom_tags("https://github.com/%s/releases.atom" % CTRL_REPO)
    except Exception as exc:  # noqa: BLE001
        raise BuildError("无法查询 %s 的 release: %s" % (CTRL_REPO, exc)) from None
    for tag in tags:
        if not tag.startswith(TAG_PREFIX):
            continue
        url = "https://github.com/%s/releases/download/%s/%s" % (
            CTRL_REPO, urllib.parse.quote(tag, safe=""), CORE_ASSET)
        if url_exists(url):
            log("依赖来源（atom）: %s/%s" % (tag, CORE_ASSET))
            return tag, url
        log("  跳过 %s（没有 %s）" % (tag, CORE_ASSET))
    raise BuildError("找不到带 %s 的 st-* release（%s）" % (CORE_ASSET, CTRL_REPO))


def should_prune_dep(name):
    if name in DEPS_PRUNE_FILES:
        return True
    if any(name.startswith(prefix) for prefix in DEPS_PRUNE_PREFIXES):
        return True
    if name.startswith("node_modules/onnxruntime-web/dist/") and name.endswith(".wasm"):
        return True
    return False


def extract_node_modules(zip_path, src_dir, prune=True):
    total = 0
    kept = 0
    pruned = 0
    with zipfile.ZipFile(zip_path) as archive:
        infos = [i for i in archive.infolist()
                 if i.filename == "node_modules/" or i.filename.startswith("node_modules/")]
        if not infos:
            raise BuildError("%s 里没有 node_modules/" % Path(zip_path).name)
        for info in infos:
            name = info.filename
            if info.is_dir() or name.endswith("/"):
                continue
            total += 1
            if prune and should_prune_dep(name):
                pruned += 1
                continue
            rel = Path(name)
            if rel.is_absolute() or ".." in rel.parts:
                raise BuildError("依赖 zip 含非法路径: %s" % name)
            target = src_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, open(target, "wb") as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
            kept += 1
    log("node_modules: 候选 %d，解压 %d，剔除构建期文件 %d" % (total, kept, pruned))
    if kept <= 10000:
        raise BuildError("node_modules 条目过少（%d），依赖包可能不完整" % kept)


def load_patches():
    if not PATCHES_FILE.is_file():
        raise BuildError("找不到补丁文件: %s" % PATCHES_FILE)
    try:
        data = json.loads(PATCHES_FILE.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise BuildError("core-patches.json 解析失败: %s" % exc) from None
    if not isinstance(data, dict):
        raise BuildError("core-patches.json 顶层必须是对象")
    patches = data.get("patches")
    if not isinstance(patches, list) or not patches:
        raise BuildError("core-patches.json 里没有 patches 数组")
    for index, patch in enumerate(patches, 1):
        if not isinstance(patch, dict):
            raise BuildError("core-patches.json 第 %d 条不是对象" % index)
        if not isinstance(patch.get("path"), str) or not patch["path"]:
            raise BuildError("core-patches.json 第 %d 条的 path 为空" % index)
        lengths = {}
        for key in ("old", "new"):
            value = patch.get(key)
            if isinstance(value, str):
                values = [value]
            elif isinstance(value, list) and value and all(isinstance(item, str) and item for item in value):
                values = value
            else:
                raise BuildError("core-patches.json 第 %d 条的 %s 必须是字符串或非空字符串数组" % (index, key))
            if key == "old" and any(not item for item in values):
                raise BuildError("core-patches.json 第 %d 条含空 old 锚点" % index)
            lengths[key] = len(values)
        if lengths["old"] != lengths["new"]:
            raise BuildError("core-patches.json 第 %d 条的 old/new 变体数量不一致" % index)
        if "optional" in patch and not isinstance(patch["optional"], bool):
            raise BuildError("core-patches.json 第 %d 条的 optional 必须是布尔值" % index)
    return patches


def _escape_context(raw):
    text = raw.decode("utf-8", "replace")
    text = text.replace("\r", "\\r").replace("\n", "\\n")
    return text[:600]


def _snippet(blob, needle, width=60):
    index = -1
    probes = (needle, needle[:32], needle[:32].replace(b"\r\n", b"\n"))
    for probe in probes:
        if not probe:
            continue
        index = blob.find(probe)
        if index >= 0:
            needle = probe
            break
    if index < 0:
        return "未找到锚点；文件开头: " + _escape_context(blob[:120])
    start = max(0, index - width)
    end = min(len(blob), index + len(needle) + width)
    return _escape_context(blob[start:end])


def apply_patches_to_tree(src_dir, patches):
    targets = sorted({patch["path"] for patch in patches})
    blobs = {}
    for rel in targets:
        path = src_dir / rel
        if not path.is_file():
            raise BuildError("补丁目标文件不存在: %s" % rel)
        blobs[rel] = path.read_bytes()

    applied = 0
    skipped = 0
    replacements = 0
    failures = []

    for index, patch in enumerate(patches, 1):
        rel = patch["path"]
        olds = patch["old"] if isinstance(patch["old"], list) else [patch["old"]]
        news = patch["new"] if isinstance(patch["new"], list) else [patch["new"]]
        variants = [(old.encode("utf-8"), new.encode("utf-8")) for old, new in zip(olds, news)]
        optional = bool(patch.get("optional"))
        blob = blobs[rel]

        # 先判断补丁是否已经应用过（new 命中，含 LF 形式）。
        already = False
        for old, new in variants:
            new_lf = new.replace(b"\r\n", b"\n")
            if (new and new in blob) or (new_lf != new and new_lf in blob):
                already = True
                break
        if already:
            skipped += 1
            log("  [%02d] 跳过（new 已存在）: %s" % (index, rel))
            continue

        # 上游若已合入补丁但用 LF 换行，new 的 CRLF 版本不会命中；
        # 与参考 builder 一致，把 LF 形式规范化为补丁里的 CRLF 形式。
        normalized_new = False
        for old, new in variants:
            new_lf = new.replace(b"\r\n", b"\n")
            if new_lf != new and new_lf in blob:
                count = blob.count(new_lf)
                blob = blob.replace(new_lf, new)
                blobs[rel] = blob
                applied += 1
                replacements += count
                log("  [%02d] 应用（new 为 LF，规范化为 CRLF）: %s（%d 处）" % (index, rel, count))
                normalized_new = True
                break
        if normalized_new:
            continue

        done = False
        for old, new in variants:
            if old in blob:
                count = blob.count(old)
                blob = blob.replace(old, new)
                blobs[rel] = blob
                applied += 1
                replacements += count
                log("  [%02d] 应用: %s（%d 处）" % (index, rel, count))
                done = True
                break
        if done:
            continue

        # codeload 的源码是 LF；chats.js 里两条补丁的锚点带 CRLF。
        # 用 LF 归一化锚点命中后，仍然逐字节写入 new（其中包含 CRLF）。
        for old, new in variants:
            old_lf = old.replace(b"\r\n", b"\n")
            if old_lf != old and old_lf in blob:
                count = blob.count(old_lf)
                blob = blob.replace(old_lf, new)
                blobs[rel] = blob
                applied += 1
                replacements += count
                log("  [%02d] 应用（LF 归一化锚点）: %s（%d 处）" % (index, rel, count))
                done = True
                break
        if done:
            continue

        if optional:
            skipped += 1
            log("  [%02d] 跳过（可选补丁，当前源码不需要）: %s" % (index, rel))
            continue
        failures.append((index, rel, variants[0][0], blob))

    if failures:
        for index, rel, old, blob in failures:
            log("  [%02d] 补丁未命中: %s" % (index, rel))
            log("       上下文: %s" % _snippet(blob, old))
        raise BuildError("%d 条补丁无法对齐（官方源码可能已改动）；本次不写入任何补丁" % len(failures))

    changed = 0
    for rel, blob in blobs.items():
        path = src_dir / rel
        if path.read_bytes() != blob:
            path.write_bytes(blob)
            changed += 1
    log("补丁完成: applied=%d skipped=%d replacements=%d（写入 %d 个文件）" % (
        applied, skipped, replacements, changed))


def check_node_syntax(src_dir, paths):
    node = shutil.which("node")
    if not node:
        raise BuildError("找不到 node，无法执行 node --check（请确认 PATH）")
    checked = 0
    failures = []
    for rel in sorted(paths):
        if not rel.endswith((".js", ".cjs")):
            continue
        path = src_dir / rel
        try:
            proc = subprocess.run(
                [node, "--check", str(path)],
                capture_output=True, text=True, timeout=120,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise BuildError("执行 node --check 失败: %s (%s)" % (rel, exc)) from None
        if proc.returncode != 0:
            failures.append((rel, proc.stdout, proc.stderr))
        else:
            checked += 1
    if failures:
        for rel, stdout, stderr in failures:
            log("node --check 失败: %s" % rel)
            for text in (stdout, stderr):
                if text and text.strip():
                    log(text.strip())
        raise BuildError("%d 个文件未通过 node --check" % len(failures))
    log("node --check 通过: %d 个文件" % checked)


def prune_tree(src_dir):
    removed = []
    for name in PRUNE_NAMES:
        path = src_dir / name
        if path.is_dir():
            shutil.rmtree(path)
            removed.append(name + "/")
        elif path.exists():
            path.unlink()
            removed.append(name)
    log("裁剪: %s" % (", ".join(removed) if removed else "无"))


def stamp_core_version(src_dir, version):
    # App 的「检查核心更新」优先读取核心目录 package.json 的 version；补丁构建
    # 若不同步写入目标版本号，安装后仍会显示上游版本并反复提示有更新。
    pkg_path = Path(src_dir) / "package.json"
    try:
        with open(pkg_path, "r", encoding="utf-8") as source:
            pkg = json.load(source)
    except (OSError, ValueError) as exc:
        raise BuildError("读取核心 package.json 失败: %s" % exc)
    if not isinstance(pkg, dict):
        raise BuildError("核心 package.json 格式异常")
    pkg["version"] = version
    with open(pkg_path, "w", encoding="utf-8", newline="\n") as target:
        json.dump(pkg, target, ensure_ascii=False, indent=2)
        target.write("\n")
    log("写入核心版本号: package.json version=%s" % version)


def write_core_zip(src_dir, out_zip):
    out_zip = Path(out_zip)
    out_zip.parent.mkdir(parents=True, exist_ok=True)
    entries = []
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = sorted(d for d in dirs if d != ".git")
        for name in sorted(files):
            full = Path(root) / name
            if full.is_symlink():
                continue
            entries.append((full.relative_to(src_dir).as_posix(), full))
    if not entries:
        raise BuildError("没有可打包的文件")

    # App 的 CoreUpdater（v2.1.0 起）把「memory-engine/」当成运行时目录来合并和校验，
    # 而实际运行时（server-wrapper / stctrl-runtime / memory-service）require 的是
    # 「chat-memory/」。为了两边都能跑：chat-memory 原样保留，再把同一份内容以
    # memory-engine/ 前缀复制一份，供 App 合并与核心包校验使用。
    aliases = []
    for rel, full in entries:
        if rel.startswith("chat-memory/"):
            aliases.append(("memory-engine/" + rel[len("chat-memory/"):], full))
    if not aliases:
        raise BuildError("核心源码里没有 chat-memory/，无法生成 memory-engine/ 别名")
    entries.extend(aliases)
    entries.sort(key=lambda item: item[0])

    fixed_time = (2025, 1, 1, 0, 0, 0)
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED,
                         allowZip64=True, compresslevel=6) as archive:
        for index, (rel, full) in enumerate(entries, 1):
            info = zipfile.ZipInfo(rel, date_time=fixed_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            with open(full, "rb") as source, archive.open(info, "w") as target:
                shutil.copyfileobj(source, target, 1024 * 1024)
            if index % 2000 == 0:
                log("  已写入 %d/%d 个条目" % (index, len(entries)))
    log("打包完成: %d 个条目（含 memory-engine 别名 %d 个）, %.2f MB"
        % (len(entries), len(aliases), out_zip.stat().st_size / 1048576))
    return entries


def validate_core_zip(zip_path, expected_version=None):
    with zipfile.ZipFile(zip_path) as archive:
        names = archive.namelist()
        nameset = set(names)
        if len(names) != len(nameset):
            raise BuildError("核心 zip 含重复条目")
        for required in ("server.js", "server-wrapper.cjs"):
            if required not in nameset:
                raise BuildError("核心 zip 根目录缺少 %s" % required)
        nm_count = sum(1 for name in names if name.startswith("node_modules/"))
        if nm_count <= 10000:
            raise BuildError("node_modules 条目过少: %d" % nm_count)
        if "chat-memory/engine.cjs" not in nameset and \
                not any(name.startswith("memory-engine/") for name in names):
            raise BuildError("核心 zip 里既没有 chat-memory/ 也没有 memory-engine/")
        # App 的 CoreUpdater 会校验这两个路径（v2.1.0 起），缺了会在下载后拒绝安装。
        for required in ("chat-memory/router.cjs", "memory-engine/router.cjs"):
            if required not in nameset:
                raise BuildError("核心 zip 缺少 %s（App 核心更新校验会失败）" % required)
        if "src/server-main.js" not in nameset:
            raise BuildError("核心 zip 缺少 src/server-main.js")
        server_main = archive.read("src/server-main.js")
        if b"stctrl-memory" not in server_main:
            raise BuildError("src/server-main.js 里没有 stctrl-memory 标记，补丁可能未生效")
        if "core-patches.json" in nameset:
            raise BuildError("核心 zip 不应包含 core-patches.json")
        if expected_version:
            try:
                pkg = json.loads(archive.read("package.json").decode("utf-8"))
            except (KeyError, ValueError) as exc:
                raise BuildError("核心 zip 的 package.json 无法读取: %s" % exc)
            if pkg.get("version") != expected_version:
                raise BuildError(
                    "核心 zip 的 package.json 版本是 %r，应为 %r"
                    % (pkg.get("version"), expected_version))
    log("校验通过: server.js / server-wrapper.cjs / node_modules=%d / stctrl-memory" % nm_count)


def upstream_release_body(version, token=None):
    url = "%s/repos/%s/releases/tags/%s" % (
        API, ST_REPO, urllib.parse.quote(version, safe=""))
    try:
        status, raw = api_call(url, token=token)
        if status != 200:
            log("获取上游 release 说明失败: HTTP %d（body 留空）" % status)
            return ""
        data = json.loads(raw.decode("utf-8"))
        body = (data.get("body") or "").strip()
        if body:
            log("已获取上游 release 说明: %d 字符" % len(body))
        return body
    except Exception as exc:  # noqa: BLE001 - 更新日志拿不到不应阻断发布
        log("获取上游 release 说明失败: %s（body 留空）" % exc)
        return ""


def build_release_body(version, upstream, source_version=None):
    source_version = source_version or version
    upstream = (upstream or "").strip() or "（未获取到上游更新日志）"
    label = "" if source_version == version else "（补丁构建）"
    return RELEASE_BODY_TEMPLATE.format(
        version=version, source_version=source_version, label=label, upstream=upstream)


def upload_asset(url, zip_path, token):
    size = zip_path.stat().st_size
    headers = _base_headers(token)
    headers["Content-Type"] = "application/zip"
    headers["Content-Length"] = str(size)
    log("上传 %s (%.1f MB) ..." % (zip_path.name, size / 1048576))
    try:
        with open(zip_path, "rb") as source:
            request = urllib.request.Request(url, data=source, headers=headers, method="POST")
            with urllib.request.urlopen(request, timeout=1800, context=_ssl_context()) as response:
                status = response.status
                raw = response.read()
    except urllib.error.HTTPError as exc:
        raise BuildError("上传资产失败: HTTP %d\n%s" % (exc.code, _text(exc.read())[:800])) from None
    except urllib.error.URLError as exc:
        raise BuildError("上传资产失败: %s" % exc.reason) from None

    if status not in (200, 201):
        raise BuildError("上传资产失败: HTTP %d\n%s" % (status, _text(raw)[:800]))
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:
        data = {}
    log("上传完成: %s" % (data.get("browser_download_url") or url))


def publish_core(zip_path, version, token, source_version=None):
    repo = (os.environ.get("GITHUB_REPOSITORY") or "").strip()
    if not repo or "/" not in repo:
        raise BuildError("发布需要 GITHUB_REPOSITORY（owner/repo）")
    tag = TAG_PREFIX + version
    check_url = "%s/repos/%s/releases/tags/%s" % (
        API, repo, urllib.parse.quote(tag, safe=""))

    status, raw = api_call(check_url, token=token)
    release = None
    if status == 200:
        release = json.loads(raw.decode("utf-8"))
        asset_names = {a.get("name") for a in release.get("assets") or []}
        if CORE_ASSET in asset_names:
            log("release %s 已存在且包含 %s，跳过发布" % (tag, CORE_ASSET))
            return None
        # 发布到一半（release 建了、资产没传完）时补传，而不是永远跳过。
        log("release %s 已存在但缺少 %s，补传资产" % (tag, CORE_ASSET))
    elif status != 404:
        raise BuildError("查询 release %s 失败: HTTP %d\n%s" % (tag, status, _text(raw)[:600]))

    source_version = source_version or version
    if release is None:
        upstream = upstream_release_body(source_version, token)
        release_name = "SillyTavern %s（移动端兼容核心）" % source_version
        if source_version != version:
            release_name = "SillyTavern %s（移动端兼容核心 %s）" % (source_version, version)
        payload = {
            "tag_name": tag,
            "name": release_name,
            "body": build_release_body(version, upstream, source_version),
            "draft": False,
            "prerelease": False,
            # 核心 release 不要抢走 App 的 latest。
            "make_latest": "false",
        }
        log("创建 release %s ..." % tag)
        status, raw = api_call(
            "%s/repos/%s/releases" % (API, repo), token=token, method="POST", payload=payload)
        if status not in (200, 201):
            raise BuildError("创建 release 失败: HTTP %d\n%s" % (status, _text(raw)[:800]))
        release = json.loads(raw.decode("utf-8"))
        log("release 已创建: %s" % (release.get("html_url") or tag))

    release_id = release.get("id")
    if not release_id:
        raise BuildError("release 没有 id，无法上传资产")
    upload_url = "%s/repos/%s/releases/%s/assets?name=%s" % (
        UPLOAD_API, repo, release_id, urllib.parse.quote(CORE_ASSET, safe=""))
    upload_asset(upload_url, Path(zip_path), token)
    return release.get("html_url")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="构建 ST-Ctrl 移动端兼容的 SillyTavern 核心包")
    parser.add_argument("--version", help="SillyTavern 版本，例如 1.19.1；留空取最新正式版")
    parser.add_argument(
        "--source-version",
        help="构建补丁版时指定上游 SillyTavern 源码版本，例如 --version 1.20.1.1 --source-version 1.20.1；留空与 --version 相同")
    parser.add_argument("--dry-run", action="store_true", help="只构建本地 zip，不发布")
    parser.add_argument("--out-dir", default="dist", help="输出目录（默认 dist）")
    parser.add_argument(
        "--keep-deps-extra", action="store_true",
        help="保留上游 node_modules 里的构建期/多架构文件（默认剔除，产物约 108MB）")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    started = time.monotonic()
    token = (os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or "").strip()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    # 不要用 tempfile.mkdtemp：Windows 上它按 0700 建目录，DSH 沙箱里
    # 会让后续 Python 进程无权在该目录下创建子目录。默认 mode 即可。
    work_root = out_dir / ("_work-%d-%d" % (os.getpid(), time.time_ns()))
    work_root.mkdir(parents=False, exist_ok=False)
    try:
        if args.version:
            version = normalize_version(args.version)
        else:
            version = normalize_version(resolve_latest_stable(token))
        source_version = normalize_version(args.source_version) if args.source_version else version
        log("目标版本: %s" % version)
        if source_version != version:
            log("上游源码版本: %s" % source_version)

        downloads = work_root / "downloads"
        downloads.mkdir()
        src_parent = work_root / "src"
        src_parent.mkdir()

        source_zip = download_source(source_version, downloads)
        src_dir = extract_source(source_zip, src_parent)
        overlay_runtime(src_dir)

        deps_tag, deps_url = resolve_deps_asset(token)
        deps_zip = downloads / ("%s-%s" % (deps_tag, CORE_ASSET))
        download_file(deps_url, deps_zip)
        extract_node_modules(deps_zip, src_dir, prune=not args.keep_deps_extra)

        patches = load_patches()
        apply_patches_to_tree(src_dir, patches)
        check_node_syntax(src_dir, {patch["path"] for patch in patches})
        prune_tree(src_dir)
        stamp_core_version(src_dir, version)

        out_zip = out_dir / ("tavern-core-%s.zip" % version)
        write_core_zip(src_dir, out_zip)
        validate_core_zip(out_zip, version)

        if args.dry_run:
            log("--dry-run: 跳过发布，产物: %s" % out_zip)
        else:
            if not token:
                raise BuildError("发布需要 GITHUB_TOKEN 环境变量")
            publish_core(out_zip, version, token, source_version)

        log("完成，耗时 %.1f 秒" % (time.monotonic() - started))
        return 0
    except BuildError as exc:
        log("错误: %s" % exc)
        return 1
    except Exception:  # noqa: BLE001 - 未预期错误也要非 0 退出并留下栈
        traceback.print_exc()
        log("未预期错误，构建失败")
        return 1
    finally:
        shutil.rmtree(work_root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
