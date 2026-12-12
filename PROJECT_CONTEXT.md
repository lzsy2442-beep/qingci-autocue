# 轻词提词器 · 项目交接

## 当前基线 · v1.7.2

轻词是纯本地提词器。Web/PWA、Windows 和 Android 共用一套静态页面，支持稿件编辑、Word 导入、全屏滚动提词、人声触发的定速滚动和本地备份。

| 平台 | 交付与运行方式 |
| --- | --- |
| Web / iPad | 直接打开 `index.html`，或通过静态服务访问。PWA 离线缓存需要 HTTPS 或 localhost。本机预览双击 `启动本地服务.bat`，默认端口为 8088。 |
| Windows 10/11 x64 | `轻词提词器-v1.7.2-Windows-Setup.exe`，依赖 Edge WebView2 Runtime。当前安装包未做 Authenticode 签名。 |
| Android / 兼容 APK 的鸿蒙设备 | `轻词提词器-v1.7.2.apk`，包名 `com.liteprompter.tablet`，最低 Android API 23。升级沿用原签名证书。 |

## 从哪里改

| 任务 | 入口 |
| --- | --- |
| 页面、编辑与恢复 | `index.html`、`css/styles.css`、`js/app.js`（含文件、剪贴板和麦克风三级授权及撤销、延迟粘贴检查）。`js/storage.js` 管稿库、并发写入、草稿恢复与 JSON 备份。 |
| 文稿与播放 | `js/parser.js` 共用一套分词逻辑渲染标记和统计时长。`js/docx.js` 本地解析 Word，`js/prompter.js` 管滚动、镜像、播放控制、Web Audio 采音、摩擦声过滤和跨端 VoiceGate 三帧起音确认。 |
| 离线与预览 | `sw.js`、`manifest.webmanifest`、`assets/`。本地服务实现在 `启动本地服务.ps1`。 |
| Windows | `windows/src/LitePrompterApp.cs` 管窗口、WebView2 麦克风授权与原生桥接，同目录的 `Setup.cs`、`Uninstall.cs`、`InstallFiles.cs` 管安装、升级和卸载。`windows/build_pc.ps1` 构建程序及多尺寸透明圆角 `LitePrompter.ico`，安装器将其用于快捷方式。 |
| Android | `android/src/com/liteprompter/tablet/MainActivity.java` 管本地资源、麦克风运行时授权、文件选取、导出和生命周期存盘。同目录 `VoiceInput.java` 串行管理 AudioRecord 采音与启动全零回退，`VoiceFeatures.java` 计算音量和周期性并过滤高频摩擦及短周期共振，只向页面传递数值。构建运行 `android/build_apk.ps1`。 |
| 文档 | 安装、校验和本地构建见 `README.md`，功能介绍见 `产品简介.md`。 |

## 改动时要守住的约定

- **离线与隐私**：Web 支持 `file://`，脚本、字体和 Word 解析均使用本地资源。原生桥接仅向受信任的本地页面开放。文件、剪贴板和麦克风分别选择禁止本次、允许本次或始终允许。选择文件前、读取拖放文件前均须检查授权。长期授权仅存本机，可从导入/导出撤销，独立于备份。人声仅控制滚动启停，速度取自手动设置。音频只在本机实时分析，停声约 300 ms 暂停滚动并保持监听，手动暂停、退出或滚到底时释放麦克风。Android 清单仅声明 `RECORD_AUDIO`，保持零联网权限及 `allowBackup="false"`。
- **稿件安全**：按篇存储，写入时加锁并核对 `rev` 和 `writeToken`。兼容 v1 稿库，索引损坏时先备份再重建。恢复草稿沿用原 ID。单篇超过 50 万字符须报错，保存失败时仍可导出编辑中的正文。
- **资源同步**：增删 Web 资源时，同步 `sw.js` 预缓存、本地服务的 Python 和 PowerShell 两份白名单，以及 Windows、Android 各自的运行时白名单和打包清单。当前共分发 13 个 Web 文件。
- **发版**：核对 `android/AndroidManifest.xml` 的 `versionCode` / `versionName`（172 / 1.7.2），Windows 构建据此生成版本（1.7.2.0）。`sw.js` 的 `CACHE_VERSION` 与 `js/app.js` 的 `EXPECTED_SW_VERSION` 须一致。重打包后更新发布文档中的体积和校验信息。
- **构建环境**：含中文的 `.ps1` 使用 UTF-8 BOM，兼容 Windows PowerShell 5.1。Android 图标在临时构建目录生成。

## 近期进展

- **2026-12-09 · v1.5.4**　修复退出时重复生成恢复草稿、保存失败后导出正文及 Windows 升级路径处理。已验证草稿与配额回归、Windows 安装路径逻辑、分发包内 Web 资源及 APK v1/v2/v3 签名。Windows 安装向导完整交互与 Android 真机安装仍待验证。
- **2026-12-09 · 平台收缩**　停止 macOS、Linux 原生版开发，清理对应工程和安装包、旧版分发包及历史审核报告。
- **2026-12-09 · 交接文档精简**　合并重复清单与历史日志，核对平台入口、版本及当前安装包文件名。产品版本仍为 v1.5.4。

- **2026-12-09 · v1.5.5**　正常退出遇到保存失败时保留编辑器并提供导出；正式稿删除失败时保留恢复副本；正文保存成功后若旧副本清理失败则提示并重试。已做存储故障注入、两端构建、13 项内嵌资源比对及 APK 原证书签名验证。Windows 实际窗口关闭和 Android 真机返回键仍待验证。

- **2026-12-10 · GitHub 源码与 README 同步**　同步范围为 v1.5.5 的 Web/PWA、Windows 和 Android 源码、构建脚本及项目文档。README 增加三平台快速开始、v1.5.5 变更、旧地址稿件恢复步骤和 APK 文件 SHA-256。核对了两个本地安装包的体积和 SHA-256、13 个 Web 文件的总字节数及 README 相对链接，JavaScript 通过语法检查。安装包、宣传素材和本地复审报告未纳入本次源码提交。

- **2026-12-12 · v1.7.2**　同步语音跟随、三级授权、Windows 安装与升级改动，以及 Android 原生采音实现。验证 13 项网页资源与 Windows 和 Android 安装包一致。真实麦克风与平板效果待实测。
