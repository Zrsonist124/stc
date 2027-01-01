# stc —— SillyTavern 移动端内核与 App 的自构建流水线

这个仓库只做两件事，互不依赖：

| 流水线 | 产物 | tag | 资产 | 谁在用 |
| --- | --- | --- | --- | --- |
| `build-core` | SillyTavern 官方源码 + 移动端运行时的**核心 zip** | `st-<版本>`，如 `st-1.19.1` | `tavern-core.zip` | App 的「检查核心更新」 |
| `build-app` | 由上游 [wancDDY/ST-Ctrl](https://github.com/wancDDY/ST-Ctrl) 源码重编、签名、换过更新源并修复更新解析的 **APK** | 默认与上游相同，如 `v2.1.0`；可填 `app_version` 发布修复版 | `ST-Ctrl-<tag>-arm64.apk` | App 的「检查 App 更新」 |

两者都发布在本仓库的 Releases 里。App 按 tag 区分：`st-` 开头是核心，其余是 App。

**构建顺序**：先有 `st-*` 核心，再编 App。`build-app` 会把本仓库最新的 `st-*` 核心塞进
APK 的 `assets/core/tavern-core.zip`，这样全新安装就是最新核心，也补上了 App 更新核心时
要合并的 `memory-engine/**` 目录。没有 `st-*` 核心时会退回上游自带核心并给出 warning。

## 目录

```
core-runtime/                 # 覆盖到官方 ST 源码上的移动端运行时
  core-patches.json           #   26 条源码补丁（锚点 old → new）
  server-wrapper.cjs, chat-memory/**, public/vue-runtime.js, ...
scripts/
  build_core.py               # 核心构建 + 发布
  patch_app_source.py         # 把 App 源码里的更新源改成 Zrsonist124/stc
.github/workflows/
  build-core.yml
  build-app.yml
```

## 一次性配置

1. **Actions 权限**：仓库 Settings → Actions → General → Workflow permissions 选 **Read and write permissions**（两个 workflow 里也声明了 `permissions: contents: write`，但组织策略可能覆盖）。
2. **签名密钥**（只需要 App 构建用）：三个 secret

   | Secret | 内容 |
   | --- | --- |
   | `KEYSTORE_B64` | `keystore` 文件的 base64（`[Convert]::ToBase64String([IO.File]::ReadAllBytes("release.jks"))` 或 `base64 -w0 release.jks`） |
   | `STCTRL_KEYSTORE_PASSWORD` | keystore 密码 |
   | `STCTRL_KEY_PASSWORD` | key 密码 |

   keystore 的 keyAlias 必须是 `stctrl`（workflow 里用 `-PSTCTRL_KEY_ALIAS=stctrl` 传入）。
   一旦换了 keystore，手机上已装的旧包签名不同，**必须卸载重装**并先备份。

## 触发与升级方式

- **手动**：Actions → 选 workflow → Run workflow。`build-core` 可以填 `version`（如 `1.19.1`）指定版本，留空则取 SillyTavern 最新正式版。
- **App 修复版（v2.2.5）**：`build-app` 的手动运行参数已经默认填好 `tag=v2.2.0`、
  `app_version=2.2.5`、`version_code=15`。在 Actions 里打开 `build-app` → Run workflow，保持默认值并运行即可
  （不需要先手动上传 APK，也不需要勾选 `force`）。工作流会从上游 `v2.2.0` 源码构建，
  将 APK 的 `versionName` 改为 `2.2.5`、`versionCode` 设为 15，并发布为 `v2.2.5`
  （资产 `ST-Ctrl-v2.2.5-arm64.apk`）。v2.2.4 修复了原生「插件」页对没有 Release 的 GitLab 仓库
  一直提示「未找到发布版本」的问题；v2.2.5 在此基础上保留该修复，并让 App 保留内置酒馆页面：
  同端口核心服务重启不再刷新页面，控制台的数据变更只在下次进入酒馆时刷新，不再于后台重载。
  不填 `app_version` 时保持原来的行为：版本号和上游一致。
  这个发布仍使用已配置的签名密钥，手机上的旧 App 可以直接覆盖升级，也会被「检查 App 更新」发现。
- **核心补丁版**：如果要修复已发布的核心，让 App 把补丁识别为新版本，可填四段版本号并另填
  `source_version` 指定要打补丁的上游源码。例如 `version=1.20.2.2`、`source_version=1.20.2`，
  会以 SillyTavern 1.20.2 源码和仓库当前运行时/补丁构建并发布 `st-1.20.2.2`。正常构建留空
  `source_version` 即可。1.20.1.2 修复了内置 Git 更新 GitLab 扩展时的 422 错误（clone 地址自动补 `.git`）。
  1.20.2.1 修复了酒馆使用中偶发「聊天无法保存」「Token 计数时发生错误」、刷新页面后才恢复的问题：
  内嵌网页刷新核心会话后，前端会自动重新获取 CSRF token 并重试被拒绝的请求。
  `build_core.py` 打包时会把核心包 `package.json` 的 `version` 写成目标版本号，App 安装后显示的
  已装版本才与 release 一致；1.20.2.1 的包内仍是上游 `1.20.2`，请用 1.20.2.2 及之后的补丁包。
  1.20.2.3 优化了手机端卡顿：Android WebView 下流式输出的重绘频率上限降为 15 FPS（用户设置更低时仍按用户设置），
  移动端聊天区对屏幕外的消息跳过布局与绘制、去掉发送区/顶栏的背景模糊；桌面端行为不变。
  1.20.2.4 修复了 1.20.2.3 在 Android WebView 下发现新消息后旧消息可能被自动隐藏的问题：
  移除了消息上的 `content-visibility` 优化，保留流式 15 FPS 上限和移动端背景模糊关闭，桌面端行为不变。
  1.20.2.5 继续优化长聊天卡顿：用户消息发送后立即显示，不再等整段聊天保存完成；
  Android WebView 下流式输出在完整美化连续两次超过 60ms 时改用纯文本预览、最终消息仍完整美化，
  并把 Token 计数放到文本显示之后；流式期间自动滚动最多每 250ms 一次，减少长聊天布局开销。
  1.20.2.6 修复 1.20.2.5 后的体验问题：聊天保存改为分块序列化避免长内容发送后卡顿；
  流式自动滚动只在用户真正向上滚动时锁定，避免发送/重生成后停在前面消息处；
  Android 下重生成立即移除旧消息并从一开始就用纯文本预览，最终消息仍完整美化。
  1.20.2.7 继续优化重新生成卡顿：Android 流式预览期间跳过消息美化正则（最终消息仍完整跑正则与美化），
  重新生成删除旧消息后先让页面绘制一帧；构造提示词时把全聊天消息与推理的正则处理改为分片执行，
  每批之间让出主线程，避免长聊天重新生成时一次卡住整个界面。
- **自动**：
  - `build-core` 每天 04:00 UTC 检查 SillyTavern 有没有新版本，有就构建并发布 `st-<版本>`。
  - `build-app` 每天 05:00 UTC 检查上游 ST-Ctrl 有没有新 APK release，有就按该 tag 重编、签名、发布同 tag 的 `-arm64.apk`。
    目前上游最新仍是 `v2.2.0`，所以第一次自动运行会改为构建并发布修复版 `v2.2.5`；
    发布成功后再次运行会跳过，直到上游发布更高版本再按上游版本号构建。
  - 推送到 `main` 且修改了 `build-app.yml` 或 `patch_app_source.py` 时也会自动运行 `build-app`，
    因此把本次修复提交到 GitHub 后不需要手动上传任何东西。
- **App 内**：「检查核心更新」只看 `st-*`，「检查 App 更新」只看非 `st-*`。所以核心与 App 是**分开升级**的。

核心更新日志直接取 release body；`build-core` 会把上游 SillyTavern 的 release 说明一起写进去。

### App 更新列表为什么曾漏掉新版本

v2.2.0 的 Atom 兜底解析曾把 `<entry><title>` 当成 release tag。GitHub 的 Atom 标题实际是
release 标题，例如 `ST Ctrl v2.2.0`；结果版本字符串变成无法正确比较的展示标题，
界面就可能显示「已是最新版本」。`patch_app_source.py` 现在从
`<link href=".../releases/tag/…">` 取 tag，App 只收非 `st-*`，核心只收 `st-*`；API 路径不变。
发布 release 时仍建议 tag 使用 `v<版本>`、标题使用 `ST Ctrl v<版本>`。

### 核心包为什么同时有 chat-memory/ 和 memory-engine/

- 运行时（`server-wrapper.cjs` / `stctrl-runtime.cjs` / `memory-service.cjs`）实际 `require`
  的是 `chat-memory/`；
- App 的 `CoreUpdater`（v2.1.0 起）在合并内置运行时和校验更新包时找的是 `memory-engine/`。

所以 `build_core.py` 打包时把 `chat-memory/**` 原样保留，再复制一份同内容的
`memory-engine/**`（约几十个 .cjs，体积可忽略）。`validate_core_zip` 会强制两边
`router.cjs` 都在，缺一个就失败。

## 本地验证

```powershell
# 核心：只构建不发布
python scripts/build_core.py --version 1.19.1 --dry-run --out-dir dist

# 在已发布的 1.20.2 上打补丁，发布供 App 识别的 1.20.2.2 更新
python scripts/build_core.py --version 1.20.2.2 --source-version 1.20.2 --dry-run --out-dir dist

# App 源码补丁：在 clone 下来的上游源码根目录执行
python scripts/patch_app_source.py path\to\upstream-src

# 给 App 源码打补丁并发布为修复版（versionCode 自动加 1）
python scripts/patch_app_source.py path\to\upstream-src --app-version 2.2.1
```

核心构建需要联网（SillyTavern 源码、作者仓库的 `tavern-core.zip` 用来复用 Android 可用的 `node_modules`）。
App 构建需要 Git LFS（`jniLibs/**/libnode.so` 是 LFS 文件，111MB）、Android SDK 的 NDK `29.0.14206865` 与 CMake `3.22.1`。

## 第一次上线（手机上要做什么）

1. 在原 App 里「数据 → 备份」导出一份聊天数据（换签名必须卸载重装）。
2. 在本仓库 Actions 里手动跑一次 `build-core`（`version=1.19.1`），等 `st-1.19.1` release 出现。
3. 再手动跑一次 `build-app`（`tag=v2.1.0`），等 `ST-Ctrl-v2.1.0-arm64.apk` 出现。
4. 卸载旧 App → 安装新 APK → 用备份恢复数据。
5. 之后：核心更新（`st-*`）与 App 更新（非 `st-*`）都能在 App 内直接完成，不用再卸载。

## 已知限制（重要）

- **`node_modules` 复用作者的核心包**，不跟 SillyTavern 新版本一起升级。ST 大版本如果新增/升级了依赖，需要在 `scripts/build_core.py` 里改成 `npm install --os=android --cpu=arm64 --ignore-scripts` 并人工验证。补丁锚点失效时脚本会报错退出，不会发布坏包。
- **App 的补丁清单会被清空**：核心包已带 26 条补丁，`build-app` 会把 APK 里的 `core-patches.json` 写成空清单，避免 App 再拿「未打补丁」的锚点去匹配。
- **首次顺序**：先跑 `build-core`（或先手动发一个 `st-*` release），再跑 `build-app`；否则 APK 带的是上游旧核心。
- App 重编用的是上游源码 + 我们只改更新源；上游如果改了 Gradle/NDK 版本，workflow 里的 NDK 版本号要跟着改。
- 首次构建会下载 NDK/CMake、Gradle 依赖和 LFS 文件，约 2–3GB，耗时 10–25 分钟；之后有缓存会快很多。
- 本仓库的运行时文件来自 ST-Ctrl（AGPL-3.0），保留上游 `NOTICE` 与 `LICENSE-AGPL`；核心里包含的 SillyTavern 源码同样遵循其 AGPL 许可。
