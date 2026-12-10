# 轻词提词器 · 项目交接

## 当前基线 · v1.5.5

轻词是纯本地提词器。Web/PWA、Windows 和 Android 共用一套静态页面，支持稿件编辑、Word 导入、全屏滚动提词和本地备份。

| 平台 | 交付与运行方式 |
| --- | --- |
| Web / iPad | 直接打开 `index.html`，或通过静态服务访问。PWA 离线缓存需要 HTTPS 或 localhost。本机预览双击 `启动本地服务.bat`，默认端口为 8088。 |
| Windows 10/11 x64 | `轻词提词器-v1.5.5-Windows-Setup.exe`，依赖 Edge WebView2 Runtime。当前安装包未做 Authenticode 签名。 |
| Android / 兼容 APK 的鸿蒙设备 | `轻词提词器-v1.5.5.apk`，包名 `com.liteprompter.tablet`，最低 Android API 23。升级沿用原签名证书。 |

## 从哪里改

| 任务 | 入口 |
| --- | --- |
| 页面、编辑与恢复 | `index.html`、`css/styles.css`、`js/app.js`。`js/storage.js` 管稿库、并发写入、草稿恢复与 JSON 备份。 |
| 文稿与播放 | `js/parser.js` 共用一套分词逻辑渲染标记和统计时长。`js/docx.js` 本地解析 Word，`js/prompter.js` 管滚动、镜像和播放控制。 |
| 离线与预览 | `sw.js`、`manifest.webmanifest`、`assets/`。本地服务实现在 `启动本地服务.ps1`。 |
| Windows | `windows/src/LitePrompterApp.cs` 管窗口与原生桥接，同目录的 `Setup.cs`、`Uninstall.cs`、`InstallFiles.cs` 管安装、升级和卸载。构建运行 `windows/build_pc.ps1`。 |
| Android | `android/src/com/liteprompter/tablet/MainActivity.java` 管本地资源、文件导出与生命周期存盘。构建运行 `android/build_apk.ps1`。 |
| 文档与宣传 | 安装、校验及旧端口稿库恢复见 `README.md`，功能介绍见 `产品简介.md`。宣传工程在 `宣传制作/v9/`，下一版成片按 `轻词宣传视频_第10版.mp4` 命名。 |

## 改动时要守住的约定

- **离线与隐私**：Web 支持 `file://`，脚本、字体和 Word 解析均使用本地资源。原生桥接仅向受信任的本地页面开放。Android 清单保持零权限及 `allowBackup="false"`。
- **稿件安全**：按篇存储，写入时加锁并核对 `rev` 和 `writeToken`。兼容 v1 稿库，索引损坏时先备份再重建。恢复草稿沿用原 ID。单篇超过 50 万字符须报错，保存失败时仍可导出编辑中的正文。
- **资源同步**：增删 Web 资源时，同步 `sw.js` 预缓存、本地服务的 Python 和 PowerShell 两份白名单，以及 Windows、Android 各自的运行时白名单和打包清单。当前共分发 13 个 Web 文件。
- **发版**：核对 `android/AndroidManifest.xml` 的 `versionCode` / `versionName`（155 / 1.5.5），Windows 构建据此生成版本（1.5.5.0）。`sw.js` 的 `CACHE_VERSION` 与 `js/app.js` 的 `EXPECTED_SW_VERSION` 须一致。重打包后更新发布文档中的体积和校验信息。
- **构建环境**：含中文的 `.ps1` 使用 UTF-8 BOM，兼容 Windows PowerShell 5.1。Android 图标在临时构建目录生成。

## 近期进展

- **2026-12-09 · v1.5.4**　修复退出时重复生成恢复草稿、保存失败后导出正文及 Windows 升级路径处理。已验证草稿与配额回归、Windows 安装路径逻辑、分发包内 Web 资源及 APK v1/v2/v3 签名。Windows 安装向导完整交互与 Android 真机安装仍待验证。
- **2026-12-09 · 平台收缩**　停止 macOS、Linux 原生版开发，清理对应工程和安装包、旧版分发包及历史审核报告。
- **2026-12-09 · 交接文档精简**　合并重复清单与历史日志，核对平台入口、版本及当前安装包文件名。产品版本仍为 v1.5.4。

- **2026-12-09 · v1.5.5**　正常退出遇到保存失败时保留编辑器并提供导出；正式稿删除失败时保留恢复副本；正文保存成功后若旧副本清理失败则提示并重试。已做存储故障注入、两端构建、13 项内嵌资源比对及 APK 原证书签名验证。Windows 实际窗口关闭和 Android 真机返回键仍待验证。

- **2026-12-10 · GitHub 源码与 README 同步**　同步范围为 v1.5.5 的 Web/PWA、Windows 和 Android 源码、构建脚本及项目文档。README 增加三平台快速开始、v1.5.5 变更、旧地址稿件恢复步骤和 APK 文件 SHA-256。核对了两个本地安装包的体积和 SHA-256、13 个 Web 文件的总字节数及 README 相对链接，JavaScript 通过语法检查。安装包、宣传素材和本地复审报告未纳入本次源码提交。

按 `AGENTS.md` 约定，任务开始时先读本文，结束时更新受影响的基线、文件地图，并追加交付结果、验证范围和遗留事项。
