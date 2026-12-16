using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("轻词提词器 LitePrompter")]
[assembly: AssemblyProduct("轻词提词器 LitePrompter")]
[assembly: AssemblyDescription("极简、轻量、纯本地专业桌面提词器")]

namespace LitePrompterDesktop
{
    internal static class NativeMethods
    {
        public const uint ES_CONTINUOUS = 0x80000000;
        public const uint ES_SYSTEM_REQUIRED = 0x00000001;
        public const uint ES_DISPLAY_REQUIRED = 0x00000002;

        public const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

        public const int SW_RESTORE = 9;
        public const int WM_USER = 0x0400;
        public const int WM_SHOW_LITEPROMPTER = WM_USER + 101;

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("dwmapi.dll", PreserveSig = true)]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool PostMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool IsIconic(IntPtr hWnd);
    }

    /// <summary>
    /// 暴露给前端 JS (window.LitePrompterNative) 的纯本地原生桥接对象
    /// </summary>
    [ClassInterface(ClassInterfaceType.AutoDual)]
    [ComVisible(true)]
    public class LitePrompterNativeBridge
    {
        private readonly MainForm _form;

        public LitePrompterNativeBridge(MainForm form)
        {
            _form = form;
        }

        public bool isNativeApp()
        {
            return _form.HasTrustedDocument();
        }

        public string getPlatform()
        {
            return _form.HasTrustedDocument() ? "windows" : "";
        }

        public string readClipboard()
        {
            return _form.HasTrustedDocument() ? _form.ReadClipboardTextSafe() : "";
        }

        public bool writeClipboard(string text)
        {
            return _form.HasTrustedDocument() && _form.WriteClipboardTextSafe(text);
        }

        public void setKeepScreenOn(bool keepOn)
        {
            if (_form.HasTrustedDocument()) _form.SetKeepScreenOn(keepOn);
        }

        public void setFullscreen(bool enable)
        {
            if (_form.HasTrustedDocument()) _form.SetFullscreenMode(enable);
        }

        public bool isFullscreen()
        {
            return _form.HasTrustedDocument() && _form.IsFullscreenMode;
        }

        public void setStatusBarTheme(bool isLight)
        {
            if (_form.HasTrustedDocument()) _form.ApplyTitleBarTheme(isLight);
        }

        public string saveTextFile(string filename, string content, string mimeType)
        {
            return _form.HasTrustedDocument() ? _form.SaveTextFileToDocuments(filename, content, mimeType) : "";
        }
    }

    public class MainForm : Form
    {
        private const string WindowTitle = "轻词提词器 · LitePrompter";
        private const string VirtualHost = "liteprompter.local";
        private const string StartUrl = "https://" + VirtualHost + "/index.html";
        private const string ResourcePrefix = "www/";
        private const string CspHeader =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
            "img-src 'self' data: blob:; object-src 'none'; base-uri 'none'";

        private static readonly HashSet<string> AllowedAssets = new HashSet<string>(StringComparer.Ordinal)
        {
            "index.html",
            "manifest.webmanifest",
            "sw.js",
            "css/styles.css",
            "js/storage.js",
            "js/parser.js",
            "js/docx.js",
            "js/prompter.js",
            "js/app.js",
            "assets/icon.svg",
            "assets/icon-180.png",
            "assets/icon-192.png",
            "assets/icon-512.png"
        };

        private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".html", "text/html; charset=utf-8" },
            { ".css", "text/css; charset=utf-8" },
            { ".js", "application/javascript; charset=utf-8" },
            { ".webmanifest", "application/manifest+json; charset=utf-8" },
            { ".json", "application/json; charset=utf-8" },
            { ".svg", "image/svg+xml" },
            { ".png", "image/png" }
        };

        private static readonly HashSet<string> AllowedExportMimes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "text/plain",
            "application/json"
        };

        private static readonly HashSet<string> ReservedDosNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "CON", "PRN", "AUX", "NUL",
            "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
            "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
        };

        private readonly WebView2 _webView;
        private readonly LitePrompterNativeBridge _bridge;
        private CoreWebView2Environment _wvEnv;
        private bool _isFullscreen;
        private bool _isLightTheme;
        private bool _isDisposingClose;
        private bool _closeFlushDone;
        private FormWindowState _savedWindowState = FormWindowState.Normal;
        private Rectangle _savedBounds;

        public bool IsFullscreenMode
        {
            get { return _isFullscreen; }
        }

        public MainForm()
        {
            Text = WindowTitle;
            Width = 1280;
            Height = 820;
            MinimumSize = new Size(920, 600);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(10, 11, 13);
            try
            {
                Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (appIcon != null) Icon = appIcon;
            }
            catch { }

            RestoreWindowBounds();

            _bridge = new LitePrompterNativeBridge(this);
            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Color.FromArgb(10, 11, 13);
            Controls.Add(_webView);

            Shown += OnFormShown;
            Deactivate += OnFormDeactivate;
            Resize += delegate {
                if (WindowState == FormWindowState.Minimized)
                {
                    FlushWebViewAsync();
                }
            };
            FormClosing += OnFormClosing;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyDwmTitleBarTheme(_isLightTheme);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_SHOW_LITEPROMPTER)
            {
                if (WindowState == FormWindowState.Minimized)
                {
                    WindowState = FormWindowState.Normal;
                }
                Activate();
                NativeMethods.SetForegroundWindow(Handle);
                return;
            }
            base.WndProc(ref m);
        }

        private async void OnFormShown(object sender, EventArgs e)
        {
            Shown -= OnFormShown;
            await InitializeWebViewAsync();
        }

        private async Task InitializeWebViewAsync()
        {
            try
            {
                string runtimeVer = null;
                try
                {
                    runtimeVer = CoreWebView2Environment.GetAvailableBrowserVersionString();
                }
                catch { }

                if (string.IsNullOrEmpty(runtimeVer))
                {
                    MessageBox.Show(
                        this,
                        "未检测到 Microsoft Edge WebView2 运行时，轻词提词器需要系统内置的 WebView2 组件才能运行。\n\nWindows 11 默认已自带该组件；若为精简版系统或 Windows 10，请先安装 Microsoft Edge WebView2 Runtime 后重试。",
                        "缺少 WebView2 运行组件",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    _closeFlushDone = true;
                    Close();
                    return;
                }

                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string userDataDir = Path.Combine(localAppData, "LitePrompter", "WebView2Data");
                Directory.CreateDirectory(userDataDir);

                _wvEnv = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                await _webView.EnsureCoreWebView2Async(_wvEnv);

                CoreWebView2 core = _webView.CoreWebView2;
                CoreWebView2Settings settings = core.Settings;
                settings.AreDevToolsEnabled = false;
                settings.IsStatusBarEnabled = false;
                settings.IsZoomControlEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;
                settings.AreDefaultContextMenusEnabled = true;
                settings.IsBuiltInErrorPageEnabled = true;

                // 注册虚拟域名离线拦截器（仅允许白名单 13 项资源）
                core.AddWebResourceRequestedFilter("https://*/*", CoreWebView2WebResourceContext.All);
                core.AddWebResourceRequestedFilter("http://*/*", CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += OnWebResourceRequested;
                core.NavigationStarting += OnNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.PermissionRequested += OnPermissionRequested;

                // 注入 window.LitePrompterNative 同步桥接代理
                core.AddHostObjectToScript("LitePrompterNative", _bridge);
                await core.AddScriptToExecuteOnDocumentCreatedAsync(
                    "(function(){" +
                    "try{" +
                    "if(window.top === window && location.origin === 'https://liteprompter.local' && !window.LitePrompterNative && window.chrome && window.chrome.webview && window.chrome.webview.hostObjects){" +
                    "window.LitePrompterNative = window.chrome.webview.hostObjects.sync.LitePrompterNative;" +
                    "}" +
                    "}catch(_){}" +
                    "})();"
                );

                core.Navigate(StartUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    this,
                    "轻词提词器桌面内核初始化失败：\n" + ex.Message,
                    "启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                _closeFlushDone = true;
                Close();
            }
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            if (_wvEnv == null || e.Request == null) return;

            Uri uri;
            if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out uri) || !IsTrustedUri(uri))
            {
                e.Response = _wvEnv.CreateWebResourceResponse(null, 403, "Forbidden", "Content-Type: text/plain; charset=utf-8");
                return;
            }

            string method = e.Request.Method ?? "GET";
            if (!string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(method, "HEAD", StringComparison.OrdinalIgnoreCase))
            {
                e.Response = _wvEnv.CreateWebResourceResponse(null, 405, "Method Not Allowed", "Content-Type: text/plain; charset=utf-8");
                return;
            }

            string path = (uri.AbsolutePath ?? "/").TrimStart('/');
            if (string.IsNullOrEmpty(path)) path = "index.html";
            if (!AllowedAssets.Contains(path))
            {
                e.Response = _wvEnv.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain; charset=utf-8");
                return;
            }

            byte[] data = LoadEmbeddedWebAsset(path);
            if (data == null)
            {
                e.Response = _wvEnv.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain; charset=utf-8");
                return;
            }

            string ext = Path.GetExtension(path);
            string mime;
            if (!MimeTypes.TryGetValue(ext ?? "", out mime))
            {
                mime = "application/octet-stream";
            }

            string headers =
                "Content-Type: " + mime + "\r\n" +
                "Cache-Control: no-store\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "X-Frame-Options: DENY\r\n" +
                "Referrer-Policy: no-referrer\r\n" +
                "Content-Security-Policy: " + CspHeader;

            Stream bodyStream = string.Equals(method, "HEAD", StringComparison.OrdinalIgnoreCase)
                ? new MemoryStream(new byte[0], false)
                : new MemoryStream(data, false);
            e.Response = _wvEnv.CreateWebResourceResponse(bodyStream, 200, "OK", headers);
        }

        private static byte[] LoadEmbeddedWebAsset(string assetPath)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string resName = ResourcePrefix + assetPath;
            using (Stream s = asm.GetManifestResourceStream(resName))
            {
                if (s == null) return null;
                using (MemoryStream ms = new MemoryStream())
                {
                    s.CopyTo(ms);
                    return ms.ToArray();
                }
            }
        }

        private static bool IsTrustedUri(Uri uri)
        {
            return uri != null &&
                   string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                   uri.IsDefaultPort && string.IsNullOrEmpty(uri.UserInfo) &&
                   string.Equals(uri.Host, VirtualHost, StringComparison.OrdinalIgnoreCase);
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (string.IsNullOrEmpty(e.Uri) || string.Equals(e.Uri, "about:blank", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            Uri uri;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri) || !IsTrustedUri(uri))
            {
                e.Cancel = true;
            }
        }

        internal bool HasTrustedDocument()
        {
            Uri uri;
            return _webView != null && _webView.CoreWebView2 != null &&
                   Uri.TryCreate(_webView.CoreWebView2.Source, UriKind.Absolute, out uri) &&
                   IsTrustedUri(uri) &&
                   string.Equals(uri.AbsolutePath, "/index.html", StringComparison.Ordinal);
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            Uri origin;
            if (e.PermissionKind == CoreWebView2PermissionKind.Microphone &&
                HasTrustedDocument() && Uri.TryCreate(e.Uri, UriKind.Absolute, out origin) && IsTrustedUri(origin))
            {
                // 页面按本机权限偏好确认，授权仅用于本次请求。
                e.SavesInProfile = false;
                e.State = CoreWebView2PermissionState.Allow;
                return;
            }
            if (e.PermissionKind != CoreWebView2PermissionKind.ClipboardRead)
            {
                e.State = CoreWebView2PermissionState.Deny;
            }
        }

        private void OnFormDeactivate(object sender, EventArgs e)
        {
            FlushWebViewAsync();
        }

        private async void FlushWebViewAsync()
        {
            try
            {
                if (_webView != null && _webView.CoreWebView2 != null)
                {
                    await _webView.CoreWebView2.ExecuteScriptAsync(
                        "window.LitePrompter && window.LitePrompter.flushForNativeLifecycle(false, " +
                        (WindowState == FormWindowState.Minimized ? "true" : "false") + ")"
                    );
                }
            }
            catch { }
        }

        private async void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.WindowsShutDown)
            {
                FlushWebViewAsync();
                SetKeepScreenOn(false);
                SaveWindowBounds();
                return;
            }
            if (_closeFlushDone)
            {
                SetKeepScreenOn(false);
                SaveWindowBounds();
                return;
            }

            if (_isDisposingClose)
            {
                e.Cancel = true;
                return;
            }

            if (_webView != null && _webView.CoreWebView2 != null)
            {
                e.Cancel = true;
                _isDisposingClose = true;
                try
                {
                    Task<string> scriptTask = _webView.CoreWebView2.ExecuteScriptAsync(
                        "window.LitePrompter && window.LitePrompter.flushForNativeLifecycle(true)"
                    );
                    if (await Task.WhenAny(scriptTask, Task.Delay(1200)) == scriptTask)
                    {
                        string result = await scriptTask;
                        if (result == "false") return;
                        if (result == "true")
                        {
                            _closeFlushDone = true;
                            BeginInvoke(new Action(Close));
                            return;
                        }
                    }
                    ShowCloseFlushWarning();
                }
                catch { ShowCloseFlushWarning(); }
                finally { _isDisposingClose = false; }
            }
            else
            {
                SetKeepScreenOn(false);
                SaveWindowBounds();
            }
        }

        /* ==================== 原生能力实现 ==================== */
        private void ShowCloseFlushWarning()
        {
            MessageBox.Show(this, "无法确认稿件已保存，已取消关闭。请重试或导出正文。", Text,
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        public string ReadClipboardTextSafe()
        {
            try
            {
                if (InvokeRequired)
                {
                    return (string)Invoke(new Func<string>(ReadClipboardTextSafe));
                }
                if (Clipboard.ContainsText(TextDataFormat.UnicodeText))
                {
                    return Clipboard.GetText(TextDataFormat.UnicodeText) ?? "";
                }
                if (Clipboard.ContainsText())
                {
                    return Clipboard.GetText() ?? "";
                }
                return "";
            }
            catch
            {
                return "";
            }
        }

        public bool WriteClipboardTextSafe(string text)
        {
            try
            {
                if (InvokeRequired)
                {
                    return (bool)Invoke(new Func<string, bool>(WriteClipboardTextSafe), text);
                }
                if (string.IsNullOrEmpty(text))
                {
                    Clipboard.Clear();
                }
                else
                {
                    Clipboard.SetDataObject(text, true, 5, 40);
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        public void SetKeepScreenOn(bool keepOn)
        {
            try
            {
                if (keepOn)
                {
                    NativeMethods.SetThreadExecutionState(
                        NativeMethods.ES_CONTINUOUS | NativeMethods.ES_DISPLAY_REQUIRED | NativeMethods.ES_SYSTEM_REQUIRED
                    );
                }
                else
                {
                    NativeMethods.SetThreadExecutionState(NativeMethods.ES_CONTINUOUS);
                }
            }
            catch { }
        }

        public void SetFullscreenMode(bool enable)
        {
            if (InvokeRequired)
            {
                Invoke(new Action<bool>(SetFullscreenMode), enable);
                return;
            }
            if (_isFullscreen == enable) return;

            _isFullscreen = enable;
            if (enable)
            {
                _savedWindowState = WindowState;
                _savedBounds = (WindowState == FormWindowState.Normal) ? Bounds : RestoreBounds;
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Normal;
                Bounds = Screen.FromControl(this).Bounds;
            }
            else
            {
                FormBorderStyle = FormBorderStyle.Sizable;
                if (!_savedBounds.IsEmpty && _savedBounds.Width >= 600 && _savedBounds.Height >= 400)
                {
                    Bounds = _savedBounds;
                }
                WindowState = _savedWindowState;
                ApplyDwmTitleBarTheme(_isLightTheme);
            }
        }

        public void ApplyTitleBarTheme(bool isLight)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<bool>(ApplyTitleBarTheme), isLight);
                return;
            }
            _isLightTheme = isLight;
            Color bg = isLight ? Color.FromArgb(236, 234, 228) : Color.FromArgb(10, 11, 13);
            BackColor = bg;
            if (_webView != null) _webView.DefaultBackgroundColor = bg;
            ApplyDwmTitleBarTheme(isLight);
        }

        private void ApplyDwmTitleBarTheme(bool isLight)
        {
            if (!IsHandleCreated) return;
            try
            {
                int dark = isLight ? 0 : 1;
                int hr = NativeMethods.DwmSetWindowAttribute(
                    Handle,
                    NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE,
                    ref dark,
                    Marshal.SizeOf(typeof(int))
                );
                if (hr != 0)
                {
                    NativeMethods.DwmSetWindowAttribute(
                        Handle,
                        NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1,
                        ref dark,
                        Marshal.SizeOf(typeof(int))
                    );
                }
            }
            catch { }
        }

        public string SaveTextFileToDocuments(string filename, string content, string mimeType)
        {
            string tempPath = null;
            try
            {
                string baseMime = (mimeType ?? "").Split(';')[0].Trim().ToLowerInvariant();
                if (!AllowedExportMimes.Contains(baseMime)) return "";

                string safeName = SanitizeExportFilename(filename, baseMime);
                string docsDir = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
                if (string.IsNullOrEmpty(docsDir)) return "";
                string targetDir = Path.Combine(docsDir, "LitePrompter");
                Directory.CreateDirectory(targetDir);

                string fullPath = EnsureUniquePath(targetDir, safeName);
                tempPath = fullPath + ".tmp_" + Guid.NewGuid().ToString("N").Substring(0, 8);
                File.WriteAllText(tempPath, content ?? "", new UTF8Encoding(false));
                if (File.Exists(fullPath))
                {
                    fullPath = EnsureUniquePath(targetDir, safeName);
                }
                File.Move(tempPath, fullPath);
                return fullPath;
            }
            catch
            {
                return "";
            }
            finally
            {
                if (tempPath != null)
                {
                    try { File.Delete(tempPath); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
        }

        private static string SanitizeExportFilename(string rawName, string baseMime)
        {
            string name = Path.GetFileName(rawName ?? "");
            char[] invalid = Path.GetInvalidFileNameChars();
            StringBuilder sb = new StringBuilder(name.Length);
            for (int i = 0; i < name.Length; i++)
            {
                char ch = name[i];
                if (Array.IndexOf(invalid, ch) >= 0 || ch < 32) sb.Append('_');
                else sb.Append(ch);
            }
            name = sb.ToString().Trim().Trim('.');
            if (string.IsNullOrEmpty(name)) name = "轻词导出";

            string ext = Path.GetExtension(name);
            string stem = Path.GetFileNameWithoutExtension(name);
            if (string.IsNullOrEmpty(stem) || ReservedDosNames.Contains(stem))
            {
                stem = "轻词导出";
            }

            if (string.Equals(baseMime, "application/json", StringComparison.OrdinalIgnoreCase))
            {
                ext = ".json";
            }
            else if (!string.Equals(ext, ".txt", StringComparison.OrdinalIgnoreCase) &&
                     !string.Equals(ext, ".md", StringComparison.OrdinalIgnoreCase))
            {
                ext = ".txt";
            }

            if (stem.Length > 80) stem = stem.Substring(0, 80);
            return stem + ext;
        }

        private static string EnsureUniquePath(string dir, string filename)
        {
            string candidate = Path.Combine(dir, filename);
            if (!File.Exists(candidate)) return candidate;

            string stem = Path.GetFileNameWithoutExtension(filename);
            string ext = Path.GetExtension(filename);
            for (int i = 1; i < 1000; i++)
            {
                string next = Path.Combine(dir, string.Format("{0} ({1}){2}", stem, i, ext));
                if (!File.Exists(next)) return next;
            }
            return Path.Combine(dir, stem + "_" + DateTime.Now.ToString("yyyyMMddHHmmss") + ext);
        }

        /* ==================== 窗口尺寸记忆 ==================== */
        private static string GetWindowStateFilePath()
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(local, "LitePrompter", "window.state");
        }

        private void RestoreWindowBounds()
        {
            try
            {
                string path = GetWindowStateFilePath();
                if (!File.Exists(path)) return;
                string[] parts = File.ReadAllText(path, Encoding.UTF8).Trim().Split(',');
                if (parts.Length < 5) return;

                int x, y, w, h;
                if (!int.TryParse(parts[0], out x) ||
                    !int.TryParse(parts[1], out y) ||
                    !int.TryParse(parts[2], out w) ||
                    !int.TryParse(parts[3], out h))
                {
                    return;
                }
                if (w < 920 || h < 600) return;

                Rectangle rect = new Rectangle(x, y, w, h);
                bool visibleOnAnyScreen = false;
                foreach (Screen sc in Screen.AllScreens)
                {
                    Rectangle inter = Rectangle.Intersect(sc.WorkingArea, rect);
                    if (inter.Width >= 200 && inter.Height >= 150)
                    {
                        visibleOnAnyScreen = true;
                        break;
                    }
                }
                if (!visibleOnAnyScreen) return;

                StartPosition = FormStartPosition.Manual;
                Bounds = rect;
                if (string.Equals(parts[4], "Maximized", StringComparison.OrdinalIgnoreCase))
                {
                    WindowState = FormWindowState.Maximized;
                }
            }
            catch { }
        }

        private void SaveWindowBounds()
        {
            try
            {
                string path = GetWindowStateFilePath();
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                Rectangle rect = _isFullscreen
                    ? _savedBounds
                    : (WindowState == FormWindowState.Normal ? Bounds : RestoreBounds);
                FormWindowState ws = _isFullscreen ? _savedWindowState : WindowState;
                if (ws == FormWindowState.Minimized) ws = FormWindowState.Normal;
                if (rect.Width < 920 || rect.Height < 600) return;

                string line = string.Format(
                    "{0},{1},{2},{3},{4}",
                    rect.X, rect.Y, rect.Width, rect.Height, ws.ToString()
                );
                File.WriteAllText(path, line, Encoding.UTF8);
            }
            catch { }
        }

        [STAThread]
        public static void Main()
        {
            bool createdNew;
            using (Mutex singleMutex = new Mutex(true, "LitePrompter_PC_SingleInstance_Mutex_v1", out createdNew))
            {
                if (!createdNew)
                {
                    IntPtr existing = NativeMethods.FindWindow(null, WindowTitle);
                    if (existing != IntPtr.Zero)
                    {
                        if (NativeMethods.IsIconic(existing))
                        {
                            NativeMethods.ShowWindow(existing, NativeMethods.SW_RESTORE);
                        }
                        NativeMethods.PostMessage(existing, NativeMethods.WM_SHOW_LITEPROMPTER, IntPtr.Zero, IntPtr.Zero);
                    }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }
}
