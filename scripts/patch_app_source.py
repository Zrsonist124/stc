#!/usr/bin/env python3
"""Point the ST-Ctrl Android app's update checks at Zrsonist124/stc.

Usage:
    python scripts/patch_app_source.py <upstream-source-root> [--app-version X.Y.Z]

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

``--app-version`` publishes a patched build under a new app version while
keeping the upstream clone unchanged.  It sets ``versionName`` and increments
the upstream ``versionCode`` by one, so Android accepts it as an installable
upgrade and the in-app update checker sees a newer release.

Everything else stays upstream on purpose (memoryModelUrl in
app/build.gradle.kts, the AGPL source link in LanProxy.kt and
ABOUT_SOURCE_REPO in SettingsSubPages.kt).

Two behaviour changes ride along with the repository move.  v2.2.0's
``ReleaseFeedClient`` calls api.github.com unauthenticated and, on HTTP 403
or 429, throws ``RateLimited``; ``AppUpdateChecker`` then re-throws it when
its in-memory cache is empty, and the version page shows "查询次数已用完，
请一小时后再试".  Shared phone/VPN exits burn the 60-requests-per-hour
quota quickly.  The patch makes the app fall back to the Atom feed on any
API failure (as it already does for other errors) and removes the
rate-limit wording from the version page, so a spent API quota costs
freshness instead of turning the check into a refusal.

The Atom feed describes an entry with its release name in ``<title>``, not
its tag.  Those names are human-readable titles, while the tag lives in the
entry link (``/releases/tag/<tag>``).  Both upstream v2.2 parsers treated
the title as the tag, so the fallback showed fragments of release names as
versions and could no longer tell that an update existed.  The patch reads
the tag from the link for both the core and the app lists.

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

# v2.2.0 AppUpdateChecker: any API failure (including RateLimited) falls back
# to the Atom feed instead of re-throwing the rate-limit error.
APP_CHECKER_ANCHOR = (
    "                try {\n"
    "                    parseFromApi(ReleaseFeedClient.apiJson(force))\n"
    "                } catch (e: ReleaseFeedClient.RateLimited) {\n"
    "                    // The core list and this list share the same feed; what was parsed before\n"
    "                    // still describes the releases, so a spent quota only costs freshness.\n"
    "                    cachedReleases ?: throw e\n"
    "                } catch (_: Exception) {\n"
    "                    parseFromAtom(ReleaseFeedClient.atomXml(force))\n"
    "                }\n"
)
APP_CHECKER_REPLACEMENT = (
    "                try {\n"
    "                    parseFromApi(ReleaseFeedClient.apiJson(force))\n"
    "                } catch (_: Exception) {\n"
    "                    parseFromAtom(ReleaseFeedClient.atomXml(force))\n"
    "                }\n"
)

# Upstream v2.2.0 AppUpdateChecker Atom parser.  It is replaced before the
# repository slug replacement below, hence the old owner in the two URLs.
APP_ATOM_ANCHOR = """    // Atom feed (fallback)
    private fun parseFromAtom(body: String): List<AppRelease> {
        val entryRegex = Regex("<entry>.*?</entry>", RegexOption.DOT_MATCHES_ALL)
        val releases = entryRegex.findAll(body).mapNotNull { match ->
            val entry = match.value
            val title = Regex("<title>(.*?)</title>").find(entry)?.groupValues?.get(1)?.trim()
                ?: return@mapNotNull null
            // Only v-tags (app releases), not st-tags
            if (title.startsWith("st-", ignoreCase = true)) return@mapNotNull null
            val version = title.trimStart('v', 'V', ' ')
            val content = Regex("<content[^>]*>(.*?)</content>", RegexOption.DOT_MATCHES_ALL)
                .find(entry)?.groupValues?.get(1)?.trim() ?: ""
            val changelog = cleanChangelog(content)
            val downloadUrl = "https://github.com/wancDDY/ST-Ctrl/releases/tag/$title"
            val abiName = preferredAbiName()
            // Best-effort guess; the API path is preferred for the real name.
            val directUrl = if (abiName == null) {
                downloadUrl
            } else {
                "https://github.com/wancDDY/ST-Ctrl/releases/download/$title/ST-Ctrl-$title-$abiName.apk"
            }
            AppRelease(version = version, downloadUrl = downloadUrl,
                directDownloadUrl = directUrl, changelog = changelog)
        }.toList()
        if (releases.isEmpty()) throw Exception("未找到发布版本")
        val sorted = releases.sortedWith { left, right ->
            VersionComparator.compare(right.version, left.version)
        }
        cachedReleases = sorted
        return sorted
    }
"""

APP_ATOM_REPLACEMENT = r"""    // Atom feed (fallback). Entry titles are release names, not tags.
    private fun parseFromAtom(body: String): List<AppRelease> {
        val entryRegex = Regex("<entry>.*?</entry>", RegexOption.DOT_MATCHES_ALL)
        val releases = entryRegex.findAll(body).mapNotNull { match ->
            val entry = match.value
            val link = Regex("<link[^>]*href=\"([^\"]+)\"").find(entry)?.groupValues?.get(1) ?: ""
            val tag = link.substringAfter("/releases/tag/", "")
                .substringBefore("?").substringBefore("#").trimEnd('/')
            // Only v-tags (app releases), not st-tags
            if (tag.isEmpty() || tag.startsWith("st-", ignoreCase = true)) return@mapNotNull null
            val version = tag.trimStart('v', 'V', ' ')
            val content = Regex("<content[^>]*>(.*?)</content>", RegexOption.DOT_MATCHES_ALL)
                .find(entry)?.groupValues?.get(1)?.trim() ?: ""
            val changelog = cleanChangelog(content)
            val downloadUrl = "https://github.com/wancDDY/ST-Ctrl/releases/tag/$tag"
            val abiName = preferredAbiName()
            // Best-effort guess; the API path is preferred for the real name.
            val directUrl = if (abiName == null) {
                downloadUrl
            } else {
                "https://github.com/wancDDY/ST-Ctrl/releases/download/$tag/ST-Ctrl-$tag-$abiName.apk"
            }
            AppRelease(version = version, downloadUrl = downloadUrl,
                directDownloadUrl = directUrl, changelog = changelog)
        }.toList()
        if (releases.isEmpty()) throw Exception("未找到发布版本")
        val sorted = releases.sortedWith { left, right ->
            VersionComparator.compare(right.version, left.version)
        }
        cachedReleases = sorted
        return sorted
    }
"""

RATE_LIMIT_TEXT = "查询次数已用完，请一小时后再试"

VERSION_SCREEN_WORDING = (
    '        error is ReleaseFeedClient.RateLimited -> "' + RATE_LIMIT_TEXT + '"\n'
    '        lower.contains("403") || lower.contains("429") -> "' + RATE_LIMIT_TEXT + '"\n'
)
VERSION_SCREEN_REPLACEMENT = (
    '        lower.contains("403") || lower.contains("429") -> "更新服务器繁忙，请稍后重试"\n'
)

APP_UPDATE_CHECKER_REL = "tavern-app/app/src/main/java/com/tavern/app/update/AppUpdateChecker.kt"
VERSION_SCREEN_REL = "tavern-app/app/src/main/java/com/tavern/app/console/pages/VersionScreen.kt"
HOME_TAB_REL = "tavern-app/app/src/main/java/com/tavern/app/console/ConsoleHomeTab.kt"
CONSOLE_VIEW_MODEL_REL = "tavern-app/app/src/main/java/com/tavern/app/console/ConsoleViewModel.kt"
SERVER_STATUS_REL = "tavern-app/app/src/main/java/com/tavern/app/console/pages/ServerStatusScreen.kt"


# --- restored core update / rollback support (v2.2+ sources) ---

CORE_SUPPORT_KT = r"""
package com.tavern.app.update

import android.content.Context
import android.os.SystemClock
import com.tavern.app.console.SettingsState
import com.tavern.app.node.NodeRunner
import com.tavern.app.node.NodeState
import com.tavern.app.util.AssetExtractor
import com.tavern.app.util.FileUtils
import com.tavern.app.util.JsonUtil
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream

/**
 * A core release from the repository's st-* tags.
 */
data class CoreRelease(
    val version: String,
    val tag: String,
    val downloadUrl: String,
)

/**
 * Reads the core version that is actually installed on disk.
 *
 * [AssetExtractor] records every installed core (bundled or manually downloaded)
 * in core_version.txt inside filesDir.  package.json is only the fallback for a
 * checkout that has not recorded its version yet.
 */
object CoreVersionReader {
    fun readInstalled(context: Context): String {
        val recorded = runCatching {
            File(context.filesDir, "core_version.txt").readText().trim()
        }.getOrDefault("")
        if (recorded.isNotEmpty()) return recorded
        return runCatching {
            JsonUtil.readVersion(File(AssetExtractor.getCoreDir(context), "package.json"), "")
        }.getOrDefault("")
    }

    fun isManual(context: Context): Boolean {
        val flag = runCatching {
            File(context.filesDir, "core_manual_update.txt").readText().trim()
        }.getOrDefault("")
        if (flag.isEmpty()) return false
        val appVersion = runCatching {
            context.packageManager
                .getPackageInfo(context.packageName, 0)
                .versionName
                ?: ""
        }.getOrDefault("")
        return flag == appVersion
    }
}

object CoreReleaseChecker {
    private const val REPO_BASE = "https://github.com/Zrsonist124/stc"
    private var cached: List<CoreRelease>? = null

    fun getCached(): List<CoreRelease>? = cached

    suspend fun listAllVersions(force: Boolean = false): Result<List<CoreRelease>> =
        withContext(Dispatchers.IO) {
            runCatching {
                try {
                    parseFromApi(ReleaseFeedClient.apiJson(force))
                } catch (_: Exception) {
                    parseFromAtom(ReleaseFeedClient.atomXml(force))
                }
            }
        }

    suspend fun check(force: Boolean = false): Result<CoreRelease> =
        listAllVersions(force).map {
            it.maxWithOrNull { left, right -> VersionComparator.compare(left.version, right.version) }
                ?: throw Exception("未找到核心发布版本")
        }

    private fun parseFromApi(json: String): List<CoreRelease> {
        val arr = JSONArray(json)
        val list = mutableListOf<CoreRelease>()
        for (i in 0 until arr.length()) {
            val rel = arr.getJSONObject(i)
            val tag = rel.optString("tag_name", "").trim()
            if (!tag.startsWith("st-", ignoreCase = true)) continue
            if (rel.optBoolean("prerelease", false)) continue
            val version = tag.substring(3)
            var directUrl = ""
            val assets = rel.optJSONArray("assets")
            if (assets != null) {
                for (j in 0 until assets.length()) {
                    val a = assets.getJSONObject(j)
                    val name = a.optString("name", "")
                    if (name == "tavern-core.zip" || (name.endsWith(".zip") && name.contains("core"))) {
                        directUrl = a.optString("browser_download_url", "")
                        if (directUrl.isNotEmpty()) break
                    }
                }
            }
            if (directUrl.isEmpty()) {
                val base = rel.optString("html_url", "").substringBefore("/releases/tag/")
                directUrl = "${base.ifEmpty { REPO_BASE }}/releases/download/$tag/tavern-core.zip"
            }
            list += CoreRelease(version = version, tag = tag, downloadUrl = directUrl)
        }
        if (list.isEmpty()) throw Exception("未找到核心发布版本")
        val sorted = list.sortedWith { left, right -> VersionComparator.compare(right.version, left.version) }
        cached = sorted
        return sorted
    }

    private fun parseFromAtom(body: String): List<CoreRelease> {
        val entryRegex = Regex("<entry>.*?</entry>", RegexOption.DOT_MATCHES_ALL)
        val releases = entryRegex.findAll(body).mapNotNull { match ->
            val entry = match.value
            val link = Regex("<link[^>]*href=\"([^\"]+)\"").find(entry)?.groupValues?.get(1) ?: ""
            val tag = link.substringAfter("/releases/tag/", "")
                .substringBefore("?").substringBefore("#").trimEnd('/')
            if (tag.isEmpty() || !tag.startsWith("st-", ignoreCase = true)) return@mapNotNull null
            val base = link.substringBefore("/releases/tag/")
            val version = tag.substring(3)
            val directUrl = "${base.ifEmpty { REPO_BASE }}/releases/download/$tag/tavern-core.zip"
            CoreRelease(version = version, tag = tag, downloadUrl = directUrl)
        }.toList()
        if (releases.isEmpty()) throw Exception("未找到核心发布版本")
        val sorted = releases.sortedWith { left, right -> VersionComparator.compare(right.version, left.version) }
        cached = sorted
        return sorted
    }
}

object CoreUpdateEngine {
    data class InstallResult(val ok: Boolean, val message: String, val cancelled: Boolean = false)

    @Volatile private var cancelRequested = false
    @Volatile private var activeConn: HttpURLConnection? = null
    @Volatile private var activeStream: InputStream? = null

    fun resetCancel() {
        cancelRequested = false
    }

    fun cancelDownload() {
        cancelRequested = true
        try { activeConn?.disconnect() } catch (_: Exception) {}
        try { activeStream?.close() } catch (_: Exception) {}
    }

    suspend fun applyUpdate(
        context: Context,
        downloadUrl: String,
        version: String,
        onProgress: (Float, String) -> Unit,
    ): InstallResult = withContext(Dispatchers.IO) {
        if (downloadUrl.isBlank() || !downloadUrl.startsWith("http")) {
            return@withContext InstallResult(false, "未找到该核心版本的下载地址")
        }
        val safeVersion = version.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val zipFile = File(context.cacheDir, "tavern-core-update-$safeVersion.zip")
        val tmpRoot = File(context.cacheDir, "core-update-tmp")
        try {
            downloadZip(downloadUrl, zipFile, onProgress)
            if (cancelRequested) return@withContext InstallResult(false, "已取消更新", cancelled = true)
            onProgress(0.45f, "正在解压核心…")
            val tmpCore = extractZip(zipFile, tmpRoot)
            if (cancelRequested) return@withContext InstallResult(false, "已取消更新", cancelled = true)
            if (!tmpCore.exists()) throw Exception("核心压缩包结构不正确")
            onProgress(0.72f, "正在写入运行环境…")
            File(context.filesDir, "core-runtime-stamp").delete()
            CoreUpdater.ensureRuntimePatches(context, tmpCore)
            if (!File(tmpCore, "server.js").exists() || !File(tmpCore, "server-wrapper.cjs").exists()) {
                throw Exception("核心缺少启动文件")
            }
            if (!File(tmpCore, "chat-memory").isDirectory && !File(tmpCore, "memory-engine").isDirectory) {
                throw Exception("核心缺少记忆模块")
            }
            onProgress(0.85f, "正在替换核心文件…")
            installCore(context, tmpCore, version)
            onProgress(1f, "更新完成")
            InstallResult(true, "核心已更新到 $version")
        } catch (e: Exception) {
            if (cancelRequested) InstallResult(false, "已取消更新", cancelled = true)
            else InstallResult(false, e.message ?: "更新失败")
        } finally {
            try { zipFile.delete() } catch (_: Exception) {}
            try { tmpRoot.deleteRecursively() } catch (_: Exception) {}
            activeConn = null
            activeStream = null
        }
    }

    private fun downloadZip(url: String, dest: File, onProgress: (Float, String) -> Unit) {
        dest.parentFile?.mkdirs()
        var lastError: Exception? = null
        for (attempt in 1..3) {
            if (cancelRequested) throw Exception("已取消")
            try {
                if (dest.exists()) dest.delete()
                val conn = URL(url).openConnection() as HttpURLConnection
                activeConn = conn
                conn.instanceFollowRedirects = true
                conn.connectTimeout = 15_000
                conn.readTimeout = 30_000
                conn.setRequestProperty("User-Agent", "ST-Ctrl/1.0")
                val code = conn.responseCode
                if (code != HttpURLConnection.HTTP_OK) throw Exception("下载失败（HTTP $code）")
                val total = conn.contentLengthLong
                conn.inputStream.use { input ->
                    activeStream = input
                    FileOutputStream(dest).use { output ->
                        val buffer = ByteArray(65536)
                        var done = 0L
                        var lastUpdate = 0L
                        while (true) {
                            if (cancelRequested) throw Exception("已取消")
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            done += read
                            val now = SystemClock.elapsedRealtime()
                            if (now - lastUpdate > 200) {
                                lastUpdate = now
                                val frac = if (total > 0) (done.toFloat() / total) * 0.45f else 0f
                                onProgress(frac.coerceIn(0f, 0.45f), "正在下载核心 ${(done / 1048576)} MB")
                            }
                        }
                    }
                }
                activeStream = null
                conn.disconnect()
                activeConn = null
                if (dest.length() < 1024) throw Exception("下载的核心压缩包不完整")
                return
            } catch (e: Exception) {
                lastError = e
                activeStream = null
                activeConn = null
                if (cancelRequested) throw e
                if (attempt < 3) Thread.sleep(1500)
            }
        }
        throw lastError ?: Exception("下载失败")
    }

    private fun extractZip(zipFile: File, tmpRoot: File): File {
        tmpRoot.deleteRecursively()
        tmpRoot.mkdirs()
        val basePath = tmpRoot.canonicalPath
        var count = 0
        ZipInputStream(zipFile.inputStream().buffered()).use { zis ->
            var entry = zis.nextEntry
            while (entry != null) {
                if (cancelRequested) throw Exception("已取消")
                val rawName = entry.name.replace('\\', '/')
                if (rawName.isNotEmpty() && !rawName.startsWith("/") && !rawName.contains("..")) {
                    val target = File(tmpRoot, rawName)
                    if (target.canonicalPath.startsWith(basePath + File.separator)) {
                        if (entry.isDirectory) {
                            target.mkdirs()
                        } else {
                            target.parentFile?.mkdirs()
                            FileOutputStream(target).use { out -> zis.copyTo(out, 65536) }
                        }
                    }
                }
                zis.closeEntry()
                count++
                entry = zis.nextEntry
            }
        }
        if (File(tmpRoot, "server.js").exists()) return tmpRoot
        val dirs = tmpRoot.listFiles()?.filter { it.isDirectory } ?: emptyList()
        val nested = dirs.firstOrNull { File(it, "server.js").exists() }
        return nested ?: tmpRoot
    }

    private fun installCore(context: Context, newCore: File, version: String) {
        val filesDir = context.filesDir
        val coreDir = File(filesDir, "core")
        val coreBak = File(filesDir, "core-update-bak")
        val dataBak = File(filesDir, "data-update-bak")
        val extBak = File(context.cacheDir, "ext-update-bak")
        val configBak = File(filesDir, "config-update-bak")
        val optsBak = File(filesDir, "tavern-opts-update-bak")
        val journal = File(filesDir, "core-update-journal.json")
        try {
            journal.writeText("{\"stage\":\"swap\"}")
            if (File(coreDir, "data").exists()) FileUtils.moveDirSafely(File(coreDir, "data"), dataBak)
            if (File(coreDir, "public/scripts/extensions/third-party").exists()) {
                FileUtils.moveDirSafely(File(coreDir, "public/scripts/extensions/third-party"), extBak)
            }
            if (File(coreDir, "config.yaml").exists()) moveFile(File(coreDir, "config.yaml"), configBak)
            if (File(coreDir, "tavern-opts.json").exists()) moveFile(File(coreDir, "tavern-opts.json"), optsBak)
            if (coreDir.exists()) FileUtils.moveDirSafely(coreDir, coreBak)
            if (!newCore.renameTo(coreDir)) FileUtils.moveDirSafely(newCore, coreDir)
        } catch (e: Exception) {
            restoreCoreState(coreDir, coreBak, dataBak, extBak, configBak, optsBak, journal)
            throw e
        }
        try {
            if (dataBak.exists()) FileUtils.moveDirSafely(dataBak, File(coreDir, "data"))
            if (extBak.exists()) {
                val extDir = File(coreDir, "public/scripts/extensions/third-party")
                extDir.parentFile?.mkdirs()
                FileUtils.moveDirSafely(extBak, extDir)
            }
            if (configBak.exists()) moveFile(configBak, File(coreDir, "config.yaml"))
            if (optsBak.exists()) moveFile(optsBak, File(coreDir, "tavern-opts.json"))
            File(filesDir, "core_version.txt").writeText(version)
            val appVersion = try {
                context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: ""
            } catch (_: Exception) {
                ""
            }
            if (appVersion.isNotEmpty()) File(filesDir, "core_manual_update.txt").writeText(appVersion)
            journal.delete()
            if (coreBak.exists()) coreBak.deleteRecursively()
        } catch (e: Exception) {
            restoreCoreState(coreDir, coreBak, dataBak, extBak, configBak, optsBak, journal)
            throw Exception("恢复数据失败：${e.message}")
        }
    }

    private fun restoreCoreState(
        coreDir: File,
        coreBak: File,
        dataBak: File,
        extBak: File,
        configBak: File,
        optsBak: File,
        journal: File,
    ) {
        try {
            if (coreBak.exists()) {
                if (coreDir.exists()) coreDir.deleteRecursively()
                FileUtils.moveDirSafely(coreBak, coreDir)
            }
            if (dataBak.exists()) FileUtils.moveDirSafely(dataBak, File(coreDir, "data"))
            if (extBak.exists()) {
                val extDir = File(coreDir, "public/scripts/extensions/third-party")
                extDir.parentFile?.mkdirs()
                FileUtils.moveDirSafely(extBak, extDir)
            }
            if (configBak.exists()) moveFile(configBak, File(coreDir, "config.yaml"))
            if (optsBak.exists()) moveFile(optsBak, File(coreDir, "tavern-opts.json"))
            journal.delete()
        } catch (_: Exception) {}
    }

    private fun moveFile(src: File, dst: File) {
        if (!src.exists()) return
        try { dst.deleteRecursively() } catch (_: Exception) {}
        dst.parentFile?.mkdirs()
        if (src.renameTo(dst)) return
        src.copyRecursively(dst, overwrite = true)
        src.deleteRecursively()
    }
}

object CoreUpdateController {
    sealed class State {
        object Idle : State()
        data class Running(val version: String, val progress: Float, val phase: String) : State()
        data class Finished(
            val ok: Boolean,
            val message: String,
            val version: String,
            val cancelled: Boolean = false,
        ) : State()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow<State>(State.Idle)
    val state: StateFlow<State> = _state.asStateFlow()
    private var job: Job? = null

    fun start(context: Context, release: CoreRelease) {
        if (_state.value is State.Running) return
        val app = context.applicationContext
        CoreUpdateEngine.resetCancel()
        job = scope.launch {
            _state.value = State.Running(release.version, 0f, "准备更新…")
            var cancelled = false
            var ok = false
            var message = ""
            try {
                CoreUpdater.beginUpdate(app)
                val stopped = stopNode(app)
                if (!stopped) throw Exception("服务未能停止，请稍后重试")
                val result = CoreUpdateEngine.applyUpdate(app, release.downloadUrl, release.version) { progress, phase ->
                    _state.value = State.Running(release.version, progress, phase)
                }
                cancelled = result.cancelled
                if (!result.ok) {
                    message = result.message
                } else {
                    val restarted = restartNode(app)
                    message = if (restarted) "核心已切换到 ${release.version}，服务已重启"
                    else "核心已切换到 ${release.version}，请在首页手动启动服务"
                    ok = true
                }
            } catch (e: Exception) {
                message = e.message ?: "更新失败"
            } finally {
                try { CoreUpdater.endUpdate(app) } catch (_: Exception) {}
                CoreUpdateEngine.resetCancel()
            }
            _state.value = State.Finished(ok, message, release.version, cancelled)
        }
    }

    fun cancel() {
        CoreUpdateEngine.cancelDownload()
    }

    fun clear() {
        if (_state.value is State.Finished) _state.value = State.Idle
    }

    private suspend fun stopNode(app: Context): Boolean = withContext(Dispatchers.IO) {
        val port = SettingsState.nodePort()
        if (!NodeRunner.isPortOpen(port)) return@withContext true
        NodeRunner.requestStop(app)
        var closedAt = 0L
        val deadline = SystemClock.elapsedRealtime() + 20_000L
        while (SystemClock.elapsedRealtime() < deadline) {
            if (!NodeRunner.isPortOpen(port)) {
                if (closedAt == 0L) closedAt = SystemClock.elapsedRealtime()
                if (SystemClock.elapsedRealtime() - closedAt >= 500L) return@withContext true
            } else {
                closedAt = 0L
            }
            delay(200)
        }
        false
    }

    private suspend fun restartNode(app: Context): Boolean = withContext(Dispatchers.IO) {
        val port = SettingsState.nodePort()
        val coreDir = AssetExtractor.getCoreDir(app)
        runCatching { SettingsState.preparePerfParams(app) }
        runCatching { SettingsState.writeTavernServerOpts(app, coreDir) }
        NodeState.setStarting()
        NodeRunner.requestStart(app)
        val deadline = SystemClock.elapsedRealtime() + NodeRunner.STARTUP_TIMEOUT_MS
        while (SystemClock.elapsedRealtime() < deadline) {
            if (NodeRunner.isPortOpen(port) && NodeRunner.isNodeHealthy(port)) {
                NodeState.setRunning(port)
                runCatching { SettingsState.markTavernServerOptsRead(app) }
                return@withContext true
            }
            delay(500)
        }
        false
    }
}
"""

CORE_IMPORTS_ADDITION = r"""
import com.tavern.app.update.CoreRelease
import com.tavern.app.update.CoreReleaseChecker
import com.tavern.app.update.CoreUpdateController
import com.tavern.app.update.CoreVersionReader
"""

CORE_STATE_BLOCK = r"""

    // [stc-patch:core-updates] core update/rollback state and actions
    var coreCheckStatus by remember { mutableStateOf<StatusLine?>(null) }
    var isCheckingCore by remember { mutableStateOf(false) }
    var coreReleases by remember { mutableStateOf<List<CoreRelease>?>(null) }
    var showCoreVersions by remember { mutableStateOf(false) }
    var isLoadingCoreVersions by remember { mutableStateOf(false) }
    var pendingCoreRelease by remember { mutableStateOf<CoreRelease?>(null) }
    val coreUpdateState by CoreUpdateController.state.collectAsState()
    var showAppVersions by remember { mutableStateOf(false) }
    var isLoadingAppVersions by remember { mutableStateOf(false) }

    fun refreshCoreVersion() {
        scope.launch {
            coreVersion = withContext(Dispatchers.IO) {
                CoreVersionReader.readInstalled(ctx)
            }
        }
    }

    fun checkCoreUpdate() {
        isCheckingCore = true
        coreCheckStatus = null
        scope.launch {
            CoreReleaseChecker.check(force = true).fold(
                onSuccess = { latest ->
                    coreCheckStatus = if (
                        coreVersion.isBlank() ||
                        VersionComparator.isNewer(latest.version, coreVersion)
                    ) StatusLine("发现新核心版本 ${latest.version}")
                    else StatusLine("已是最新版本")
                },
                onFailure = { coreCheckStatus = StatusLine(readFailure(it), isError = true) },
            )
            isCheckingCore = false
        }
    }

    fun loadCoreVersions() {
        isLoadingCoreVersions = true
        coreCheckStatus = null
        scope.launch {
            CoreReleaseChecker.listAllVersions(force = true).fold(
                onSuccess = { list ->
                    coreReleases = list
                    showCoreVersions = list.isNotEmpty()
                },
                onFailure = { coreCheckStatus = StatusLine(readFailure(it), isError = true) },
            )
            isLoadingCoreVersions = false
        }
    }

    fun loadAppVersions() {
        isLoadingAppVersions = true
        appCheckError = null
        scope.launch {
            AppUpdateChecker.listAllVersions(ctx, force = true).fold(
                onSuccess = { list ->
                    allAppVersions = list
                    showAppVersions = list.isNotEmpty()
                },
                onFailure = { appCheckError = StatusLine(readFailure(it), isError = true) },
            )
            isLoadingAppVersions = false
        }
    }
"""

CORE_UI_BLOCK = r"""
            // [stc-patch:core-updates] core update and rollback controls
            Spacer(modifier = Modifier.height(12.dp))
            SoftActionButton(
                text = "检查核心更新",
                onClick = { checkCoreUpdate() },
                enabled = coreUpdateState !is CoreUpdateController.State.Running,
                loading = isCheckingCore,
                modifier = Modifier.fillMaxWidth()
            )
            Spacer(modifier = Modifier.height(8.dp))
            SoftActionButton(
                text = if (showCoreVersions) "收起核心版本列表" else "选择核心版本",
                onClick = {
                    if (showCoreVersions) showCoreVersions = false else loadCoreVersions()
                },
                enabled = coreUpdateState !is CoreUpdateController.State.Running,
                loading = isLoadingCoreVersions && !showCoreVersions,
                modifier = Modifier.fillMaxWidth()
            )
            coreCheckStatus?.let { line ->
                Text(
                    line.text,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (line.isError) LocalAppColors.current.error else muted,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 8.dp),
                )
            }
            val coreRunning = coreUpdateState as? CoreUpdateController.State.Running
            if (coreRunning != null) {
                Surface(
                    shape = AppCardShape,
                    color = surface,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp).clip(AppCardShape),
                ) {
                    Column(modifier = Modifier.padding(AppSpacing.lg)) {
                        Text(
                            "正在安装核心 ${coreRunning.version}",
                            style = MaterialTheme.typography.titleSmall,
                            color = onBg,
                        )
                        Spacer(modifier = Modifier.height(6.dp))
                        Text(coreRunning.phase, style = MaterialTheme.typography.bodySmall, color = muted)
                        Spacer(modifier = Modifier.height(8.dp))
                        com.tavern.app.console.components.RoundedProgressBar(
                            progress = coreRunning.progress,
                            modifier = Modifier.fillMaxWidth(),
                            color = LocalAppColors.current.action,
                        )
                        Spacer(modifier = Modifier.height(8.dp))
                        Text(
                            "取消更新",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalAppColors.current.error,
                            modifier = Modifier
                                .clip(RoundedCornerShape(AppRadius.sm))
                                .clickable { CoreUpdateController.cancel() }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
            }
            val coreFinished = coreUpdateState as? CoreUpdateController.State.Finished
            if (coreFinished != null) {
                Surface(
                    shape = AppCardShape,
                    color = surface,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp).clip(AppCardShape),
                ) {
                    Column(modifier = Modifier.padding(AppSpacing.lg)) {
                        Text(
                            coreFinished.message,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (coreFinished.ok) muted else LocalAppColors.current.error,
                        )
                        Spacer(modifier = Modifier.height(6.dp))
                        Text(
                            "知道了",
                            style = MaterialTheme.typography.labelSmall,
                            color = accent,
                            modifier = Modifier
                                .clip(RoundedCornerShape(AppRadius.sm))
                                .clickable {
                                    CoreUpdateController.clear()
                                    coreCheckStatus = null
                                    if (coreFinished.ok) refreshCoreVersion()
                                }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }
            }
            val coreList = coreReleases
            if (showCoreVersions && coreList != null) {
                Surface(
                    shape = AppCardShape,
                    color = surface,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp).clip(AppCardShape),
                ) {
                    Column(modifier = Modifier.padding(AppSpacing.lg)) {
                        Text("核心版本", style = MaterialTheme.typography.titleSmall, color = onBg)
                        coreList.forEach { release ->
                            Spacer(modifier = Modifier.height(10.dp))
                            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(release.version, style = MaterialTheme.typography.bodyMedium, color = onBg)
                                    val relation = when {
                                        coreVersion.isBlank() -> ""
                                        release.version == coreVersion -> "当前版本"
                                        isNewer(release.version, coreVersion) -> "新版本"
                                        else -> "回退到此版本"
                                    }
                                    if (relation.isNotBlank()) {
                                        Text(relation, style = MaterialTheme.typography.labelSmall, color = muted)
                                    }
                                }
                                SoftActionButton(
                                    text = if (release.version == coreVersion) "重装" else "安装",
                                    onClick = { pendingCoreRelease = release },
                                    enabled = coreUpdateState !is CoreUpdateController.State.Running,
                                    modifier = Modifier.width(96.dp),
                                )
                            }
                        }
                    }
                }
            }
"""

APP_VERSIONS_BLOCK = r"""
            Spacer(modifier = Modifier.height(8.dp))
            SoftActionButton(
                text = if (showAppVersions) "收起 App 版本列表" else "选择 App 版本",
                onClick = { if (showAppVersions) showAppVersions = false else loadAppVersions() },
                enabled = apkDownloadTask == null,
                loading = isLoadingAppVersions && !showAppVersions,
                modifier = Modifier.fillMaxWidth()
            )
            val appList = allAppVersions
            if (showAppVersions && appList != null) {
                Surface(
                    shape = AppCardShape,
                    color = surface,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp).clip(AppCardShape),
                ) {
                    Column(modifier = Modifier.padding(AppSpacing.lg)) {
                        Text("App 版本（支持回退）", style = MaterialTheme.typography.titleSmall, color = onBg)
                        appList.forEach { release ->
                            Spacer(modifier = Modifier.height(10.dp))
                            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text("v${release.version}", style = MaterialTheme.typography.bodyMedium, color = onBg)
                                    val relation = when {
                                        release.version == appVersion -> "当前版本"
                                        isNewer(release.version, appVersion) -> "新版本"
                                        else -> "回退到此版本"
                                    }
                                    Text(relation, style = MaterialTheme.typography.labelSmall, color = muted)
                                }
                                SoftActionButton(
                                    text = if (release.version == appVersion) "重装" else "安装",
                                    onClick = { downloadApk(release.directDownloadUrl, release.version) },
                                    enabled = apkDownloadTask == null && release.directDownloadUrl.isNotBlank(),
                                    modifier = Modifier.width(96.dp),
                                )
                            }
                        }
                    }
                }
            }
"""

DIALOG_BLOCK = r"""
    pendingCoreRelease?.let { release ->
        AppAlertDialog(
            shape = AppPanelShape,
            onDismissRequest = { pendingCoreRelease = null },
            title = { Text(if (isNewer(release.version, coreVersion)) "更新核心" else "切换核心版本") },
            text = { Text("确定将核心切换到 ${release.version}？更新时服务会短暂停止，聊天数据和设置保持不动。") },
            confirmButton = {
                DialogConfirmButton(text = "确定", onClick = {
                    pendingCoreRelease = null
                    CoreUpdateController.start(ctx, release)
                })
            },
            dismissButton = {
                DialogDismissButton(text = "取消", onClick = { pendingCoreRelease = null })
            },
            containerColor = MaterialTheme.colorScheme.surface,
            titleContentColor = MaterialTheme.colorScheme.onSurface,
            textContentColor = MaterialTheme.colorScheme.onSurface,
        )
    }
"""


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


def patch_rate_limit_fallback(root: Path, errors: list[str]) -> None:
    """Make a spent GitHub API quota fall back to Atom instead of refusing."""
    checker = root / APP_UPDATE_CHECKER_REL
    screen = root / VERSION_SCREEN_REL
    if not checker.is_file() and not screen.is_file():
        # v2.1.0 and earlier have no RateLimited path at all.
        print("rate-limit fallback: not applicable (v2.1-era sources)")
        return
    if not checker.is_file():
        errors.append(f"AppUpdateChecker.kt: missing file {checker}")
        return

    text = checker.read_bytes().decode("utf-8")
    if "ReleaseFeedClient" not in text:
        print("AppUpdateChecker.kt: no v2.2 feed client, rate-limit fallback not applicable")
    elif "parseFromAtom(ReleaseFeedClient.atomXml(force))" in text and "ReleaseFeedClient.RateLimited" not in text:
        print("AppUpdateChecker.kt: Atom fallback already in place")
    else:
        anchor = APP_CHECKER_ANCHOR
        replacement = APP_CHECKER_REPLACEMENT
        if anchor not in text:
            anchor = APP_CHECKER_ANCHOR.replace("\n", "\r\n")
            replacement = APP_CHECKER_REPLACEMENT.replace("\n", "\r\n")
        if anchor not in text:
            errors.append(
                "AppUpdateChecker.kt: the v2.2 RateLimited catch block does not "
                "match the expected anchor; refusing to guess"
            )
        else:
            checker.write_bytes(text.replace(anchor, replacement).encode("utf-8"))
            print("AppUpdateChecker.kt: API failures fall back to the Atom feed")

    if screen.is_file():
        screen_text = screen.read_bytes().decode("utf-8")
        if RATE_LIMIT_TEXT not in screen_text:
            print("VersionScreen.kt: rate-limit wording already gone")
        else:
            anchor = VERSION_SCREEN_WORDING
            replacement = VERSION_SCREEN_REPLACEMENT
            if anchor not in screen_text:
                anchor = VERSION_SCREEN_WORDING.replace("\n", "\r\n")
                replacement = VERSION_SCREEN_REPLACEMENT.replace("\n", "\r\n")
            if anchor not in screen_text:
                errors.append(
                    "VersionScreen.kt: the rate-limit wording block does not match "
                    "the expected anchor; refusing to guess"
                )
            else:
                screen.write_bytes(screen_text.replace(anchor, replacement).encode("utf-8"))
                print("VersionScreen.kt: rate-limit wording replaced")
            if RATE_LIMIT_TEXT in screen.read_bytes().decode("utf-8"):
                errors.append("VersionScreen.kt: rate-limit wording is still present after patching")


def patch_atom_feed_tags(root: Path, errors: list[str]) -> None:
    """Read the real release tag from Atom links rather than display titles."""
    checker = root / APP_UPDATE_CHECKER_REL
    if not checker.is_file():
        print("Atom tag parsing: not applicable (no AppUpdateChecker.kt)")
        return
    text = checker.read_bytes().decode("utf-8")
    if "ReleaseFeedClient.atomXml" not in text:
        print("Atom tag parsing: not applicable (v2.1-era sources)")
        return
    anchor = APP_ATOM_ANCHOR
    replacement = APP_ATOM_REPLACEMENT
    if anchor not in text:
        anchor = APP_ATOM_ANCHOR.replace("\n", "\r\n")
        replacement = APP_ATOM_REPLACEMENT.replace("\n", "\r\n")
    if anchor not in text:
        errors.append(
            "AppUpdateChecker.kt: the v2.2 Atom parser does not match the expected "
            "anchor; refusing to guess"
        )
        return
    patched = text.replace(anchor, replacement, 1)
    checker.write_bytes(patched.encode("utf-8"))
    if 'val tag = link.substringAfter("/releases/tag/", "")' not in patched:
        errors.append("AppUpdateChecker.kt: Atom tag fix missing after patching")
        return
    print("AppUpdateChecker.kt: Atom entries use the tag from their link")


CORE_SUPPORT_KT_REL = UPDATE_DIR + "/CoreUpdateSupport.kt"
ASSET_EXTRACTOR_REL = "tavern-app/app/src/main/java/com/tavern/app/util/AssetExtractor.kt"

CORE_IMPORTS_ANCHOR = "import com.tavern.app.update.VersionComparator\n"
CORE_IMPORTS_REPLACEMENT = CORE_IMPORTS_ANCHOR + CORE_IMPORTS_ADDITION

CORE_STATE_ANCHOR = "    var showCancelDownload by remember { mutableStateOf(false) }\n"

CORE_VERSION_INIT_ANCHOR = (
    '    var coreVersion by remember { mutableStateOf("") }\n'
    '    LaunchedEffect(Unit) {\n'
    '        coreVersion = withContext(Dispatchers.IO) {\n'
    '            runCatching {\n'
    '                com.tavern.app.util.JsonUtil.readVersion(\n'
    '                    java.io.File(AssetExtractor.getCoreDir(ctx), "package.json"), "")\n'
    '            }.getOrDefault("")\n'
    '        }\n'
    '    }\n'
)
CORE_VERSION_INIT_REPLACEMENT = (
    '    var coreVersion by remember { mutableStateOf("") }\n'
    '    // [stc-patch:core-updates] show the installed core, including manual updates\n'
    '    LaunchedEffect(Unit) {\n'
    '        coreVersion = withContext(Dispatchers.IO) {\n'
    '            CoreVersionReader.readInstalled(ctx)\n'
    '        }\n'
    '    }\n'
)

CORE_REVISION_ANCHOR = "    val coreRevision = remember { AssetExtractor.readBundledRevision(ctx) }\n"
CORE_REVISION_REPLACEMENT = (
    "    val coreRevision = remember { AssetExtractor.readBundledRevision(ctx) }\n"
    "    val coreIsManual = remember { CoreVersionReader.isManual(ctx) }\n"
)

CORE_SUBTITLE_ANCHOR = '                                "内置在应用里，随应用版本一起更新，修订 $coreRevision。",\n'
CORE_SUBTITLE_REPLACEMENT = (
    '                                if (coreIsManual) {\n'
    '                                    "通过手动更新安装，随应用版本一起检查更新，修订 $coreRevision。"\n'
    '                                } else {\n'
    '                                    "内置在应用里，随应用版本一起更新，修订 $coreRevision。"\n'
    '                                },\n'
)

CORE_UI_ANCHOR = '            AppSectionLabel("应用更新", horizontalInset = 0.dp)\n'
CORE_UI_REPLACEMENT = CORE_UI_BLOCK + "\n" + CORE_UI_ANCHOR

APP_BUTTON_ANCHOR = (
    '            Spacer(modifier = Modifier.height(12.dp))\n'
    '            SoftActionButton(\n'
    '                text = "检查 App 更新",\n'
    '                onClick = { checkAppUpdate() },\n'
    '                enabled = true,\n'
    '                loading = isCheckingApp,\n'
    '                modifier = Modifier.fillMaxWidth()\n'
    '            )\n'
    '\n'
    '            Spacer(modifier = Modifier.height(32.dp))\n'
)
APP_BUTTON_REPLACEMENT = (
    '            Spacer(modifier = Modifier.height(12.dp))\n'
    '            SoftActionButton(\n'
    '                text = "检查 App 更新",\n'
    '                onClick = { checkAppUpdate() },\n'
    '                enabled = true,\n'
    '                loading = isCheckingApp,\n'
    '                modifier = Modifier.fillMaxWidth()\n'
    '            )\n'
    '\n'
    + APP_VERSIONS_BLOCK +
    '\n'
    '            Spacer(modifier = Modifier.height(32.dp))\n'
)

DOWNLOAD_CHECK_ANCHOR = (
    '                    val currentVersion = try {\n'
    '                        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "0"\n'
    '                    } catch (_: Exception) {\n'
    '                        "0"\n'
    '                    }\n'
    '                    if (!VersionComparator.isNewer(archive.versionName ?: "0", currentVersion)) {\n'
    '                        throw Exception("下载包版本不高于当前版本")\n'
    '                    }\n'
)
DOWNLOAD_CHECK_REPLACEMENT = (
    '                    // [stc-patch:allow-rollback] old and current versions may be installed on purpose\n'
)

DIALOG_PREFIX = (
    '            containerColor = MaterialTheme.colorScheme.surface,\n'
    '            titleContentColor = MaterialTheme.colorScheme.onSurface,\n'
    '            textContentColor = MaterialTheme.colorScheme.onSurface\n'
    '        )\n'
    '    }\n'
    '\n'
)
DIALOG_ANCHOR = DIALOG_PREFIX + "}\n"
DIALOG_REPLACEMENT = DIALOG_PREFIX + DIALOG_BLOCK + "\n}\n"

ASSET_ANCHOR = (
    "        if (VersionComparator.isNewer(bundledVersion, extractedVersion)) return true\n"
    "        if (manualUpdateVersion != null) return false\n"
)
ASSET_REPLACEMENT = (
    "        // [stc-patch:core-updates] a manual core update wins over the bundled version\n"
    "        if (manualUpdateVersion != null) return false\n"
    "        if (VersionComparator.isNewer(bundledVersion, extractedVersion)) return true\n"
)

HOME_VERSION_ANCHOR = (
    "        coreVersion = withContext(Dispatchers.IO) {\n"
    "            JsonUtil.readVersion(\n"
    "                File(AssetExtractor.getCoreDir(context), \"package.json\"),\n"
    "                \"\",\n"
    "            )\n"
    "        }\n"
)
HOME_VERSION_REPLACEMENT = (
    "        // [stc-patch:core-updates] read the installed core version, including manual updates\n"
    "        coreVersion = withContext(Dispatchers.IO) {\n"
    "            com.tavern.app.update.CoreVersionReader.readInstalled(context)\n"
    "        }\n"
)

SERVER_STATUS_VERSION_ANCHOR = (
    "        coreVersion = withContext(Dispatchers.IO) {\n"
    "            runCatching {\n"
    "                JsonUtil.readVersion(File(AssetExtractor.getCoreDir(context), \"package.json\"), \"\")\n"
    "            }.getOrDefault(\"\")\n"
    "        }\n"
)
SERVER_STATUS_VERSION_REPLACEMENT = (
    "        // [stc-patch:core-updates] read the installed core version, including manual updates\n"
    "        coreVersion = withContext(Dispatchers.IO) {\n"
    "            com.tavern.app.update.CoreVersionReader.readInstalled(context)\n"
    "        }\n"
)

VIEW_MODEL_VERSION_ANCHOR = (
    "                    withContext(Dispatchers.IO) {\n"
    "                        JsonUtil.readVersion(java.io.File(coreDir, \"package.json\"), \"\")\n"
    "                    }.ifBlank { coreVersion }\n"
)
VIEW_MODEL_VERSION_REPLACEMENT = (
    "                    withContext(Dispatchers.IO) {\n"
    "                        // [stc-patch:core-updates] backup metadata uses the installed core version\n"
    "                        com.tavern.app.update.CoreVersionReader.readInstalled(ctx)\n"
    "                    }.ifBlank { coreVersion }\n"
)


def _replace_anchor(text: str, anchor: str, replacement: str) -> tuple[str, bool]:
    if anchor in text:
        return text.replace(anchor, replacement, 1), True
    crlf_anchor = anchor.replace("\n", "\r\n")
    if crlf_anchor in text:
        return text.replace(crlf_anchor, replacement.replace("\n", "\r\n"), 1), True
    return text, False


EXTENSIONS_PAGES_REL = "tavern-app/app/src/main/java/com/tavern/app/console/pages"
GITLAB_TAG_SOURCE_FILES = ("ExtensionsSources.kt", "ExtensionsScreen.kt")
GITLAB_TAG_ANCHOR = (
    '    val releases = JSONArray(body)\n'
    '    if (releases.length() == 0) return null\n'
    '    return releases.getJSONObject(0).optString("tag_name", "").ifBlank { null }\n'
    '}\n'
)
GITLAB_TAG_REPLACEMENT = (
    '    val releases = JSONArray(body)\n'
    '    val releaseTag = if (releases.length() > 0) {\n'
    '        releases.getJSONObject(0).optString("tag_name", "")\n'
    '    } else {\n'
    '        ""\n'
    '    }\n'
    '    if (releaseTag.isNotBlank()) return releaseTag\n'
    '    // Projects without Releases (often mirrors) still carry the version in manifest.json.\n'
    '    val base = "https://$host/api/v4/projects/$project"\n'
    '    val branch = fetchDefaultBranch(base) ?: return null\n'
    '    val manifestUrl = "https://$host/$path/-/raw/${encodedBranch(branch)}/manifest.json"\n'
    '    val manifestConn = URL(manifestUrl).openConnection() as HttpURLConnection\n'
    '    manifestConn.setRequestProperty("User-Agent", "TavernApp")\n'
    '    manifestConn.connectTimeout = 10_000\n'
    '    manifestConn.readTimeout = 10_000\n'
    '    val manifestBody = manifestConn.inputStream.bufferedReader().use { it.readText() }\n'
    '    manifestConn.disconnect()\n'
    '    return JSONObject(manifestBody).optString("version", "").ifBlank { null }\n'
    '}\n'
)


def patch_gitlab_extension_version(root: Path, errors: list[str]) -> None:
    """Read the manifest version when a GitLab repository has no Releases."""
    pages = root / EXTENSIONS_PAGES_REL
    candidates: list[tuple[str, Path, str]] = []
    for name in GITLAB_TAG_SOURCE_FILES:
        path = pages / name
        if not path.is_file():
            continue
        text = path.read_bytes().decode("utf-8")
        if "fun fetchGitLabTag(" in text:
            candidates.append((name, path, text))
    if not candidates:
        if not pages.is_dir() or not any((pages / name).is_file() for name in GITLAB_TAG_SOURCE_FILES):
            print("GitLab extension version fallback: not applicable (no extension pages source)")
        else:
            errors.append(
                "GitLab extension version fallback: fetchGitLabTag not found in "
                "ExtensionsSources.kt or ExtensionsScreen.kt; refusing to guess"
            )
        return
    marker = 'fetchDefaultBranch(base)'
    for name, path, text in candidates:
        if marker in text:
            print(f"{name}: GitLab manifest version fallback already present")
            continue
        patched, ok = _replace_anchor(text, GITLAB_TAG_ANCHOR, GITLAB_TAG_REPLACEMENT)
        if not ok:
            errors.append(
                f"{name}: GitLab release lookup anchor does not match; refusing to guess"
            )
            continue
        if marker not in patched:
            errors.append(f"{name}: GitLab manifest version fallback missing after patching")
            continue
        path.write_bytes(patched.encode("utf-8"))
        print(f"{name}: GitLab extension checks fall back to manifest version")


def patch_core_update_features(root: Path, errors: list[str]) -> None:
    """Restore core check/update/rollback and App rollback on v2.2+ sources."""
    feed = root / UPDATE_DIR / "ReleaseFeedClient.kt"
    if not feed.is_file():
        # v2.1.0 and earlier already carry their own core update screen.
        print("core update features: not applicable (v2.1-era sources)")
        return

    kt_path = root / CORE_SUPPORT_KT_REL
    kt_path.parent.mkdir(parents=True, exist_ok=True)
    current_kt = kt_path.read_text(encoding="utf-8") if kt_path.is_file() else ""
    if current_kt.replace("\r\n", "\n") == CORE_SUPPORT_KT.replace("\r\n", "\n"):
        print("CoreUpdateSupport.kt: already present")
    else:
        kt_path.write_text(CORE_SUPPORT_KT, encoding="utf-8")
        print("CoreUpdateSupport.kt: core check/update/rollback helper added")

    screen = root / VERSION_SCREEN_REL
    if not screen.is_file():
        errors.append(f"VersionScreen.kt: missing file {screen}")
    else:
        text = screen.read_bytes().decode("utf-8")
        if "stc-patch:core-updates" in text:
            print("VersionScreen.kt: core update UI already present")
        else:
            steps = (
                ("imports", CORE_IMPORTS_ANCHOR, CORE_IMPORTS_REPLACEMENT),
                ("core revision state", CORE_REVISION_ANCHOR, CORE_REVISION_REPLACEMENT),
                ("core version initial read", CORE_VERSION_INIT_ANCHOR, CORE_VERSION_INIT_REPLACEMENT),
                ("state", CORE_STATE_ANCHOR, CORE_STATE_ANCHOR + CORE_STATE_BLOCK),
                ("core subtitle", CORE_SUBTITLE_ANCHOR, CORE_SUBTITLE_REPLACEMENT),
                ("core UI", CORE_UI_ANCHOR, CORE_UI_REPLACEMENT),
                ("app versions", APP_BUTTON_ANCHOR, APP_BUTTON_REPLACEMENT),
                ("rollback check", DOWNLOAD_CHECK_ANCHOR, DOWNLOAD_CHECK_REPLACEMENT),
                ("dialog", DIALOG_ANCHOR, DIALOG_REPLACEMENT),
            )
            for label, anchor, replacement in steps:
                text, ok = _replace_anchor(text, anchor, replacement)
                if not ok:
                    errors.append(
                        "VersionScreen.kt: anchor for " + label + " does not match; refusing to guess"
                    )
                    break
            else:
                screen.write_bytes(text.encode("utf-8"))
                print("VersionScreen.kt: core update, core rollback and App rollback UI added")

        final_screen = screen.read_bytes().decode("utf-8")
        for marker in (
            "stc-patch:core-updates",
            "CoreVersionReader.readInstalled(ctx)",
            "CoreVersionReader.isManual(ctx)",
            "检查核心更新",
            "选择核心版本",
            "选择 App 版本",
        ):
            if marker not in final_screen:
                errors.append("VersionScreen.kt: expected marker missing after patching: " + marker)
        if "下载包版本不高于当前版本" in final_screen:
            errors.append("VersionScreen.kt: old app version check is still present after patching")

    extractor = root / ASSET_EXTRACTOR_REL
    if not extractor.is_file():
        errors.append(f"AssetExtractor.kt: missing file {extractor}")
    else:
        text = extractor.read_bytes().decode("utf-8")
        manual_line = "if (manualUpdateVersion != null) return false"
        bundled_line = "if (VersionComparator.isNewer(bundledVersion, extractedVersion)) return true"
        manual_idx = text.find(manual_line)
        bundled_idx = text.find(bundled_line)
        if manual_idx != -1 and bundled_idx != -1 and manual_idx < bundled_idx:
            print("AssetExtractor.kt: manual core update precedence already in place")
        else:
            text, ok = _replace_anchor(text, ASSET_ANCHOR, ASSET_REPLACEMENT)
            if not ok:
                errors.append(
                    "AssetExtractor.kt: shouldExtractCore anchor does not match; refusing to guess"
                )
            else:
                extractor.write_bytes(text.encode("utf-8"))
                print("AssetExtractor.kt: manual core updates now win over the bundled version")

    version_read_targets = (
        ("ConsoleHomeTab.kt", HOME_TAB_REL, HOME_VERSION_ANCHOR, HOME_VERSION_REPLACEMENT,
         "CoreVersionReader.readInstalled(context)"),
        ("ServerStatusScreen.kt", SERVER_STATUS_REL, SERVER_STATUS_VERSION_ANCHOR,
         SERVER_STATUS_VERSION_REPLACEMENT, "CoreVersionReader.readInstalled(context)"),
        ("ConsoleViewModel.kt", CONSOLE_VIEW_MODEL_REL, VIEW_MODEL_VERSION_ANCHOR,
         VIEW_MODEL_VERSION_REPLACEMENT, "CoreVersionReader.readInstalled(ctx)"),
    )
    for label, rel, anchor, replacement, marker in version_read_targets:
        path = root / rel
        if not path.is_file():
            errors.append(f"{label}: missing file {path}")
            continue
        text = path.read_bytes().decode("utf-8")
        if marker in text:
            print(f"{label}: installed core version read already in place")
            continue
        text, ok = _replace_anchor(text, anchor, replacement)
        if not ok:
            errors.append(
                f"{label}: installed core version anchor does not match; refusing to guess"
            )
            continue
        path.write_bytes(text.encode("utf-8"))
        if marker not in text:
            errors.append(f"{label}: expected marker missing after patching: {marker}")
        else:
            print(f"{label}: installed core version read updated (core_version.txt)")


def patch_app_version(root: Path, errors: list[str], version: str, version_code: str = "") -> None:
    if not version:
        return
    import re

    if not re.fullmatch(r"\d+(?:\.\d+){1,3}", version):
        errors.append(f"invalid --app-version {version!r}; expected 2 to 4 numeric components, e.g. 2.2.1")
        return
    if version_code and not re.fullmatch(r"\d+", version_code):
        errors.append(f"invalid --version-code {version_code!r}; expected a positive integer")
        return
    gradle = root / GRADLE_REL
    if not gradle.is_file():
        errors.append(f"app version: missing {gradle}")
        return
    text = gradle.read_bytes().decode("utf-8")
    name_pattern = re.compile(r'(?m)^(\s*versionName\s*=\s*")([^"]+)(")')
    code_pattern = re.compile(r"(?m)^(\s*versionCode\s*=\s*)(\d+)(\s*)$")
    name_match = name_pattern.search(text)
    code_match = code_pattern.search(text)
    if not name_match or not code_match:
        errors.append("app version: versionName/versionCode anchors do not match; refusing to guess")
        return
    old_name = name_match.group(2)
    old_code = int(code_match.group(2))
    new_code = int(version_code) if version_code else old_code + 1
    if new_code <= 0:
        errors.append(f"invalid --version-code {version_code!r}; expected a positive integer")
        return
    text, name_count = name_pattern.subn(lambda m: f"{m.group(1)}{version}{m.group(3)}", text, count=1)
    text, code_count = code_pattern.subn(lambda m: f"{m.group(1)}{new_code}{m.group(3)}", text, count=1)
    if name_count != 1 or code_count != 1:
        errors.append("app version: expected exactly one versionName/versionCode match")
        return
    gradle.write_bytes(text.encode("utf-8"))
    print(f"app/build.gradle.kts: versionName {old_name} -> {version}, versionCode {old_code} -> {new_code}")


MAIN_ACTIVITY_REL = "tavern-app/app/src/main/java/com/tavern/app/MainActivity.kt"
TAVERN_KEEP_PAGE_MARKER = "stc-patch:keep-tavern-page"
TAVERN_RESTART_ANCHOR = (
    "                if (running && !wasRunning && webView != null) {\n"
    "                    requestTavernReload(\"service restarted\")\n"
    "                }\n"
)
TAVERN_RESTART_REPLACEMENT = (
    "                if (running && !wasRunning && webView != null) {\n"
    "                    // stc-patch:keep-tavern-page: a same-port restart reuses the retained\n"
    "                    // page; only a changed port needs the page to load again.\n"
    "                    val livePort = NodeState.port.value\n"
    "                    if (lastLoadedPort == livePort) {\n"
    "                        android.util.Log.i(\"STCtrlRefresh\", \"service restarted on the loaded port; keeping page\")\n"
    "                    } else if (composeScreen.value == \"webview\" && com.tavern.app.ApplicationState.appVisible) {\n"
    "                        android.util.Log.i(\"STCtrlRefresh\", \"reloading tavern page for changed port: $livePort\")\n"
    "                        refreshTavern(livePort)\n"
    "                    } else {\n"
    "                        requestTavernReload(\"service restarted on a changed port\")\n"
    "                    }\n"
    "                }\n"
)
TAVERN_REQUEST_RELOAD_ANCHOR = (
    "    /**\n"
    "     * Reloads the tavern page, or defers it while that page is on screen. Reloading under\n"
    "     * the user's finger reads as the app randomly refreshing, and the new data is only\n"
    "     * needed the next time the page is opened anyway.\n"
    "     */\n"
    "    private fun requestTavernReload(reason: String) {\n"
    "        // A reply being written lives in the page, so a reload now would take it and its streamed\n"
    "        // text with it, leaving the reader with the old content and nothing said about the loss.\n"
    "        // The reason is kept instead and the reload runs after the reply ends.\n"
    "        if (com.tavern.app.console.GenerationState.busy()) {\n"
    "            deferredTavernReload = reason\n"
    "            android.util.Log.i(\"STCtrlRefresh\", \"reload held back by a reply in flight: $reason\")\n"
    "            return\n"
    "        }\n"
    "        if (composeScreen.value == \"webview\" && com.tavern.app.ApplicationState.appVisible) {\n"
    "            pendingTavernReload = true\n"
    "            android.util.Log.i(\"STCtrlRefresh\", \"reload deferred until next entry: $reason\")\n"
    "            return\n"
    "        }\n"
    "        android.util.Log.i(\"STCtrlRefresh\", \"reloading tavern page: $reason\")\n"
    "        refreshTavern(NodeState.port.value)\n"
    "    }\n"
)
TAVERN_REQUEST_RELOAD_REPLACEMENT = (
    "    /**\n"
    "     * Marks the retained tavern page for a reload on its next entry instead of loading it\n"
    "     * in the background. The new data is only needed the next time the page is opened.\n"
    "     */\n"
    "    private fun requestTavernReload(reason: String) {\n"
    "        // stc-patch:keep-tavern-page: never reload the retained page in the background.\n"
    "        // A reply in flight is allowed to finish before the reason is recorded.\n"
    "        if (com.tavern.app.console.GenerationState.busy()) {\n"
    "            deferredTavernReload = reason\n"
    "            android.util.Log.i(\"STCtrlRefresh\", \"reload held back by a reply in flight: $reason\")\n"
    "            return\n"
    "        }\n"
    "        if (webView != null) {\n"
    "            pendingTavernReload = true\n"
    "            android.util.Log.i(\"STCtrlRefresh\", \"reload deferred until next entry: $reason\")\n"
    "            return\n"
    "        }\n"
    "        android.util.Log.i(\"STCtrlRefresh\", \"reload skipped; no live page: $reason\")\n"
    "    }\n"
)


def patch_tavern_refresh_behavior(root: Path, errors: list[str]) -> None:
    """Do not reload the retained tavern WebView in the background."""
    activity = root / MAIN_ACTIVITY_REL
    if not activity.is_file():
        errors.append(f"MainActivity.kt: missing file {activity}")
        return
    text = activity.read_bytes().decode("utf-8")
    if TAVERN_KEEP_PAGE_MARKER in text:
        print("MainActivity.kt: keep-tavern-page refresh policy already present")
        return
    text, ok = _replace_anchor(text, TAVERN_RESTART_ANCHOR, TAVERN_RESTART_REPLACEMENT)
    if not ok:
        errors.append(
            "MainActivity.kt: NodeState restart reload anchor does not match; refusing to guess"
        )
        return
    text, ok = _replace_anchor(text, TAVERN_REQUEST_RELOAD_ANCHOR, TAVERN_REQUEST_RELOAD_REPLACEMENT)
    if not ok:
        errors.append(
            "MainActivity.kt: requestTavernReload anchor does not match; refusing to guess"
        )
        return
    activity.write_bytes(text.encode("utf-8"))
    final_text = activity.read_bytes().decode("utf-8")
    for marker in (
        TAVERN_KEEP_PAGE_MARKER,
        "lastLoadedPort == livePort",
        "reload skipped; no live page",
    ):
        if marker not in final_text:
            errors.append("MainActivity.kt: expected marker missing after patching: " + marker)
            return
    print("MainActivity.kt: tavern page kept across same-port restarts; console changes reload on next entry")


def main(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Patch an upstream ST-Ctrl checkout for Zrsonist124/stc")
    parser.add_argument("root", help="upstream source root containing tavern-app/")
    parser.add_argument("--app-version", default="", help="new numeric versionName, e.g. 2.2.1; auto-increments versionCode")
    parser.add_argument("--version-code", default="", help="explicit positive integer versionCode; must exceed the installed build")
    args = parser.parse_args(argv[1:])
    app_version = args.app_version.strip()
    if app_version[:1] in ("v", "V"):
        app_version = app_version[1:]
    app_version_code = args.version_code.strip()
    if app_version_code and not app_version:
        print("ERROR: --version-code requires --app-version", file=sys.stderr)
        return 1

    root = Path(args.root).expanduser().resolve()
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
    patch_atom_feed_tags(root, errors)
    total, patched_names = patch_owner_strings(root, errors)

    patch_gradle_packaging(app_root, errors)
    patch_rate_limit_fallback(root, errors)
    patch_core_update_features(root, errors)
    patch_gitlab_extension_version(root, errors)
    patch_tavern_refresh_behavior(root, errors)
    patch_app_version(root, errors, app_version, app_version_code)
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
