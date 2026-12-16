using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("轻词提词器 Windows 安装包")]
[assembly: AssemblyProduct("轻词提词器 LitePrompter 安装向导")]

namespace LitePrompterSetup
{
    public class SetupForm : Form
    {
        private const string AppName = "轻词提词器";
        private const string AppDisplayName = "轻词提词器 (LitePrompter)";
        private static readonly string AppVersion = BuildMeta.Version;
        private const string PayloadResourceName = "payload.zip";

        private readonly TextBox _txtDir;
        private readonly Button _btnBrowse;
        private readonly CheckBox _chkDesktop;
        private readonly CheckBox _chkStartMenu;
        private readonly CheckBox _chkLaunch;
        private readonly ProgressBar _progress;
        private readonly Label _lblStatus;
        private readonly Button _btnInstall;
        private readonly Button _btnCancel;
        private bool _installed;
        private bool _installing;

        public SetupForm()
        {
            FormClosing += delegate(object sender, FormClosingEventArgs e) { if (_installing) e.Cancel = true; };
            Text = "轻词提词器 v" + AppVersion + " 安装向导";
            Width = 600;
            Height = 450;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(10, 13, 18);
            ForeColor = Color.FromArgb(241, 245, 249);
            Font = new Font("Microsoft YaHei UI", 9.5f);
            try
            {
                Icon ic = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ic != null) Icon = ic;
            }
            catch { }

            // 顶部品牌横幅
            Panel header = new Panel();
            header.SetBounds(0, 0, 600, 96);
            header.BackColor = Color.FromArgb(15, 20, 27);
            Controls.Add(header);

            PictureBox logoBox = new PictureBox();
            logoBox.SetBounds(26, 20, 56, 56);
            logoBox.SizeMode = PictureBoxSizeMode.Zoom;
            try
            {
                Icon ic = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ic != null) logoBox.Image = new Bitmap(ic.ToBitmap(), new Size(56, 56));
            }
            catch { }
            header.Controls.Add(logoBox);

            Label lblTitle = new Label();
            lblTitle.Text = "轻词提词器 · LitePrompter";
            lblTitle.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
            lblTitle.ForeColor = Color.White;
            lblTitle.SetBounds(96, 18, 460, 32);
            header.Controls.Add(lblTitle);

            Label lblSub = new Label();
            lblSub.Text = "Windows PC 桌面版 v" + AppVersion + "  |  100% 纯本地运行 · 零联网 · 零广告";
            lblSub.ForeColor = Color.FromArgb(34, 211, 238);
            lblSub.SetBounds(96, 54, 470, 22);
            header.Controls.Add(lblSub);

            Panel divider = new Panel();
            divider.SetBounds(0, 96, 600, 1);
            divider.BackColor = Color.FromArgb(36, 44, 54);
            Controls.Add(divider);

            // 安装目录选择
            Label lblDir = new Label();
            lblDir.Text = "安装目标文件夹：";
            lblDir.ForeColor = Color.FromArgb(203, 213, 225);
            lblDir.SetBounds(28, 118, 220, 22);
            Controls.Add(lblDir);

            _txtDir = new TextBox();
            _txtDir.Text = GetDefaultInstallDir();
            _txtDir.BackColor = Color.FromArgb(20, 25, 33);
            _txtDir.ForeColor = Color.White;
            _txtDir.BorderStyle = BorderStyle.FixedSingle;
            _txtDir.SetBounds(28, 144, 434, 28);
            Controls.Add(_txtDir);

            _btnBrowse = new Button();
            _btnBrowse.Text = "浏览…";
            _btnBrowse.FlatStyle = FlatStyle.Flat;
            _btnBrowse.FlatAppearance.BorderColor = Color.FromArgb(58, 69, 82);
            _btnBrowse.BackColor = Color.FromArgb(24, 30, 39);
            _btnBrowse.ForeColor = Color.White;
            _btnBrowse.SetBounds(472, 142, 86, 30);
            _btnBrowse.Click += OnBrowseDir;
            Controls.Add(_btnBrowse);

            // 快捷方式选项
            _chkDesktop = new CheckBox();
            _chkDesktop.Text = "创建桌面快捷方式 (Desktop Shortcut)";
            _chkDesktop.Checked = true;
            _chkDesktop.ForeColor = Color.FromArgb(226, 232, 240);
            _chkDesktop.SetBounds(28, 190, 480, 26);
            Controls.Add(_chkDesktop);

            _chkStartMenu = new CheckBox();
            _chkStartMenu.Text = "创建开始菜单快捷方式与卸载入口 (Start Menu)";
            _chkStartMenu.Checked = true;
            _chkStartMenu.ForeColor = Color.FromArgb(226, 232, 240);
            _chkStartMenu.SetBounds(28, 220, 480, 26);
            Controls.Add(_chkStartMenu);

            _chkLaunch = new CheckBox();
            _chkLaunch.Text = "安装完成后立即启动 轻词提词器";
            _chkLaunch.Checked = true;
            _chkLaunch.ForeColor = Color.FromArgb(226, 232, 240);
            _chkLaunch.SetBounds(28, 250, 480, 26);
            Controls.Add(_chkLaunch);

            _lblStatus = new Label();
            _lblStatus.Text = "支持 Word (.docx) / TXT / MD 本地导入、OLED 全黑防反光、四态镜像、键鼠/遥控全适配";
            _lblStatus.ForeColor = Color.FromArgb(148, 163, 184);
            _lblStatus.SetBounds(28, 294, 530, 22);
            Controls.Add(_lblStatus);

            _progress = new ProgressBar();
            _progress.SetBounds(28, 322, 530, 18);
            _progress.Minimum = 0;
            _progress.Maximum = 100;
            _progress.Value = 0;
            Controls.Add(_progress);

            _btnInstall = new Button();
            _btnInstall.Text = "立即安装";
            _btnInstall.FlatStyle = FlatStyle.Flat;
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.BackColor = Color.FromArgb(6, 182, 212);
            _btnInstall.ForeColor = Color.FromArgb(8, 12, 16);
            _btnInstall.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            _btnInstall.SetBounds(336, 358, 114, 36);
            _btnInstall.Click += OnInstallClick;
            Controls.Add(_btnInstall);

            _btnCancel = new Button();
            _btnCancel.Text = "取消";
            _btnCancel.FlatStyle = FlatStyle.Flat;
            _btnCancel.FlatAppearance.BorderColor = Color.FromArgb(52, 61, 72);
            _btnCancel.BackColor = Color.FromArgb(22, 27, 34);
            _btnCancel.ForeColor = Color.White;
            _btnCancel.SetBounds(460, 358, 98, 36);
            _btnCancel.Click += delegate { Close(); };
            Controls.Add(_btnCancel);
        }

        public static string GetDefaultInstallDir()
        {
            string registered = InstallFiles.GetRegisteredDirectory();
            if (registered != null) return registered;
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(local, "Programs", "LitePrompter");
        }

        private void OnBrowseDir(object sender, EventArgs e)
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 轻词提词器 的安装目录：";
                dlg.SelectedPath = Directory.Exists(_txtDir.Text) ? _txtDir.Text : GetDefaultInstallDir();
                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                {
                    string picked = dlg.SelectedPath.TrimEnd('\\');
                    if (!picked.EndsWith("LitePrompter", StringComparison.OrdinalIgnoreCase))
                    {
                        picked = Path.Combine(picked, "LitePrompter");
                    }
                    _txtDir.Text = picked;
                }
            }
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            if (_installed)
            {
                if (_chkLaunch.Checked) LaunchInstalledApp(_txtDir.Text.Trim());
                Close();
                return;
            }

            string targetDir = (_txtDir.Text ?? "").Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show(this, "请先指定有效的安装路径。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            _btnInstall.Enabled = false;
            _btnBrowse.Enabled = false;
            _txtDir.Enabled = false;
            _btnCancel.Enabled = false;
            _installing = true;

            string err;
            bool ok = ExecuteInstall(
                targetDir,
                _chkDesktop.Checked,
                _chkStartMenu.Checked,
                delegate(int pct, string msg)
                {
                    _progress.Value = Math.Max(0, Math.Min(100, pct));
                    _lblStatus.Text = msg;
                    _lblStatus.ForeColor = Color.FromArgb(34, 211, 238);
                    Application.DoEvents();
                },
                out err
            );
            _installing = false;

            if (!ok)
            {
                MessageBox.Show(
                    this,
                    "安装过程中遇到问题：\n" + err + "\n\n如果选择了系统受保护目录，请改选用户目录或以管理员身份运行安装程序。",
                    "安装失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                _progress.Value = 0;
                _lblStatus.Text = "安装未完成，请调整路径后重试。";
                _lblStatus.ForeColor = Color.FromArgb(248, 113, 113);
                _btnInstall.Enabled = true;
                _btnBrowse.Enabled = true;
                _txtDir.Enabled = true;
                _btnCancel.Enabled = true;
                return;
            }

            _installed = true;
            _lblStatus.Text = "安装成功！可从桌面快捷方式或开始菜单打开轻词提词器。";
            _btnInstall.Text = "完成";
            _btnInstall.Enabled = true;
            _btnCancel.Visible = false;

            if (_chkLaunch.Checked)
            {
                LaunchInstalledApp(targetDir);
                Close();
            }
        }

        public static bool ExecuteInstall(
            string targetDir,
            bool createDesktopShortcut,
            bool createStartMenuShortcut,
            Action<int, string> onProgress,
            out string error)
        {
            error = "";
            string stage = null;
            string backup = null;
            var installed = new System.Collections.Generic.List<string>();
            var undo = new System.Collections.Generic.Stack<Action>();
            bool keepBackup = false;
            try
            {
                if (onProgress != null) onProgress(10, "正在检查并准备目标目录…");
                targetDir = InstallFiles.NormalizeDirectory(targetDir);
                string registered = InstallFiles.GetRegisteredDirectory();
                if (registered != null && !string.Equals(registered, targetDir, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("已有轻词提词器安装在 " + registered +
                        "。请原位升级，或先卸载旧安装并保留文稿，再选择新目录。");
                if (Directory.Exists(targetDir) && registered == null &&
                    Directory.GetFileSystemEntries(targetDir).Length != 0)
                    throw new InvalidOperationException("请选择空目录，或使用系统登记的轻词提词器安装目录。");
                string parent = Path.GetDirectoryName(targetDir);
                stage = Path.Combine(parent, ".liteprompter-stage-" + Guid.NewGuid().ToString("N"));
                backup = Path.Combine(parent, ".liteprompter-backup-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(stage);

                if (onProgress != null) onProgress(30, "正在释放轻词提词器桌面程序与 WebView2 运行组件…");
                long totalBytes = 0;
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream payloadStream = asm.GetManifestResourceStream(PayloadResourceName))
                {
                    if (payloadStream == null)
                    {
                        error = "安装包内嵌载荷缺失。";
                        return false;
                    }
                    using (ZipArchive zip = new ZipArchive(payloadStream, ZipArchiveMode.Read))
                    {
                        int count = InstallFiles.Payload.Length;
                        int idx = 0;
                        foreach (string name in InstallFiles.Payload)
                        {
                            idx++;
                            ZipArchiveEntry entry = zip.GetEntry(name);
                            if (entry == null || entry.Length == 0)
                                throw new InvalidOperationException("安装载荷缺少文件：" + name);
                            string destPath = Path.Combine(stage, name);
                            using (Stream es = entry.Open())
                            using (FileStream fs = new FileStream(destPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                            {
                                es.CopyTo(fs);
                                if (fs.Length != entry.Length)
                                    throw new IOException("安装文件不完整：" + name);
                            }
                            totalBytes += entry.Length;

                            if (onProgress != null && count > 0)
                            {
                                int pct = 30 + (int)(idx * 45.0 / count);
                                onProgress(pct, "正在安装：" + entry.Name);
                            }
                        }
                    }
                }

                InstallFiles.RequireAppClosed(targetDir);
                Directory.CreateDirectory(targetDir);
                Directory.CreateDirectory(backup);
                foreach (string name in InstallFiles.Payload)
                {
                    string dest = Path.Combine(targetDir, name);
                    string staged = Path.Combine(stage, name);
                    if (File.Exists(dest))
                    {
                        if ((File.GetAttributes(dest) & FileAttributes.ReparsePoint) != 0)
                            throw new IOException("安装文件不能是符号链接：" + name);
                        File.Replace(staged, dest, Path.Combine(backup, name));
                    }
                    else
                    {
                        File.Move(staged, dest);
                    }
                    installed.Add(name);
                }

                string mainExe = Path.Combine(targetDir, "LitePrompter.exe");
                string uninstallExe = Path.Combine(targetDir, "Uninstall.exe");

                if (onProgress != null) onProgress(82, "正在创建快捷方式…");
                if (createDesktopShortcut)
                {
                    string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                    CreateShortcut(undo,
                        Path.Combine(desktop, AppName + ".lnk"),
                        mainExe,
                        targetDir,
                        "轻词提词器（Pure Local Teleprompter）"
                    );
                }

                if (createStartMenuShortcut)
                {
                    string startMenuDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                        AppName
                    );
                    bool createdStartMenuDir = !Directory.Exists(startMenuDir);
                    Directory.CreateDirectory(startMenuDir);
                    if (createdStartMenuDir)
                    {
                        undo.Push(() => {
                            try { if (Directory.Exists(startMenuDir)) Directory.Delete(startMenuDir, false); } catch { }
                        });
                    }
                    CreateShortcut(undo,
                        Path.Combine(startMenuDir, AppName + ".lnk"),
                        mainExe,
                        targetDir,
                        "轻词提词器（Pure Local Teleprompter）"
                    );
                    if (File.Exists(uninstallExe))
                    {
                        CreateShortcut(undo,
                            Path.Combine(startMenuDir, "卸载 " + AppName + ".lnk"),
                            uninstallExe,
                            targetDir,
                            "卸载轻词提词器"
                        );
                    }
                }

                if (onProgress != null) onProgress(92, "正在写入系统应用卸载登记信息…");
                int estimatedKb = (int)Math.Max(1024, (totalBytes + 1023) / 1024);
                RememberRegistration(undo);
                RegisterUninstallEntry(targetDir, mainExe, uninstallExe, estimatedKb);

                if (onProgress != null) onProgress(100, "安装完成");
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                while (undo.Count > 0)
                {
                    try { undo.Pop()(); }
                    catch (Exception rollback) { error += "\n系统登记或快捷方式恢复失败：" + rollback.Message; }
                }
                for (int i = installed.Count - 1; i >= 0; i--)
                {
                    string dest = Path.Combine(targetDir, installed[i]);
                    string previous = Path.Combine(backup, installed[i]);
                    try
                    {
                        if (File.Exists(previous)) File.Replace(previous, dest, null);
                        else File.Delete(dest);
                    }
                    catch (Exception)
                    {
                        keepBackup = true;
                    }
                }
                if (keepBackup) error += "\n部分旧文件需要从以下位置恢复：" + backup;
                return false;
            }
            finally
            {
                ClearStagingDirectory(stage);
                if (!keepBackup) ClearStagingDirectory(backup);
            }
        }

        private static void ClearStagingDirectory(string directory)
        {
            if (directory == null || !Directory.Exists(directory)) return;
            try
            {
                foreach (string name in InstallFiles.Payload) File.Delete(Path.Combine(directory, name));
                Directory.Delete(directory, false);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        private static void RegisterUninstallEntry(string installDir, string mainExe, string uninstallExe, int estimatedKb)
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(InstallFiles.RegistryPath))
            {
                if (key == null) return;
                key.SetValue("DisplayName", AppDisplayName, RegistryValueKind.String);
                key.SetValue("DisplayVersion", AppVersion, RegistryValueKind.String);
                key.SetValue("Publisher", "LitePrompter", RegistryValueKind.String);
                key.SetValue("DisplayIcon", mainExe + ",0", RegistryValueKind.String);
                key.SetValue("InstallLocation", installDir, RegistryValueKind.String);
                key.SetValue("UninstallString", "\"" + uninstallExe + "\"", RegistryValueKind.String);
                key.SetValue("QuietUninstallString", "\"" + uninstallExe + "\" /S", RegistryValueKind.String);
                key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd"), RegistryValueKind.String);
                key.SetValue("EstimatedSize", estimatedKb, RegistryValueKind.DWord);
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        private static void RememberRegistration(System.Collections.Generic.Stack<Action> undo)
        {
            using (var key = Registry.CurrentUser.OpenSubKey(InstallFiles.RegistryPath))
            {
                if (key == null)
                {
                    undo.Push(() => Registry.CurrentUser.DeleteSubKeyTree(InstallFiles.RegistryPath, false));
                    return;
                }
                var values = new System.Collections.Generic.Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                var kinds = new System.Collections.Generic.Dictionary<string, RegistryValueKind>();
                foreach (var name in key.GetValueNames())
                {
                    values[name] = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                    kinds[name] = key.GetValueKind(name);
                }
                undo.Push(() => {
                    using (var restored = Registry.CurrentUser.CreateSubKey(InstallFiles.RegistryPath))
                    {
                        foreach (var name in restored.GetValueNames())
                            if (!values.ContainsKey(name)) restored.DeleteValue(name, false);
                        foreach (var pair in values) restored.SetValue(pair.Key, pair.Value, kinds[pair.Key]);
                    }
                });
            }
        }

        private static void CreateShortcut(System.Collections.Generic.Stack<Action> undo,
            string shortcutPath, string targetPath, string workingDir, string description)
        {
            byte[] original = File.Exists(shortcutPath) ? File.ReadAllBytes(shortcutPath) : null;
            undo.Push(() => {
                if (original == null) File.Delete(shortcutPath);
                else File.WriteAllBytes(shortcutPath, original);
            });
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            try
            {
                object shortcut = shellType.InvokeMember(
                    "CreateShortcut",
                    BindingFlags.InvokeMethod,
                    null,
                    shell,
                    new object[] { shortcutPath }
                );
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDir });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description });
                string icon = Path.Combine(workingDir, "LitePrompter.ico");
                scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { icon + ",0" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            finally
            {
                try { System.Runtime.InteropServices.Marshal.FinalReleaseComObject(shell); } catch { }
            }
        }


        private static void LaunchInstalledApp(string targetDir)
        {
            try
            {
                string exe = Path.Combine(targetDir, "LitePrompter.exe");
                if (File.Exists(exe))
                {
                    ProcessStartInfo psi = new ProcessStartInfo(exe);
                    psi.WorkingDirectory = targetDir;
                    Process.Start(psi);
                }
            }
            catch { }
        }

        [STAThread]
        public static int Main(string[] args)
        {
            bool silent = false;
            bool launch = false;
            string customDir = GetDefaultInstallDir();
            foreach (string arg in args)
            {
                if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(arg, "/SILENT", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (string.Equals(arg, "/LAUNCH", StringComparison.OrdinalIgnoreCase))
                {
                    launch = true;
                }
                else if (arg.StartsWith("/DIR=", StringComparison.OrdinalIgnoreCase))
                {
                    string v = arg.Substring(5).Trim().Trim('"');
                    if (!string.IsNullOrEmpty(v)) customDir = v;
                }
            }

            if (silent)
            {
                string err;
                bool ok = ExecuteInstall(customDir, true, true, null, out err);
                if (ok && launch) LaunchInstalledApp(customDir);
                return ok ? 0 : 1;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
            return 0;
        }
    }
}
