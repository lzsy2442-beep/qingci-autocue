using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("轻词提词器卸载程序")]
[assembly: AssemblyProduct("轻词提词器 LitePrompter")]

namespace LitePrompterSetup
{
    public class UninstallForm : Form
    {
        private const string AppDisplayName = "轻词提词器 (LitePrompter)";

        private readonly string _installDir;
        private readonly CheckBox _chkRemoveData;
        private readonly Button _btnUninstall;
        private readonly Button _btnCancel;
        private readonly Label _lblStatus;

        public UninstallForm(string installDir)
        {
            _installDir = installDir;
            Text = "卸载 轻词提词器";
            Width = 500;
            Height = 290;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(14, 17, 22);
            ForeColor = Color.FromArgb(241, 245, 249);
            Font = new Font("Microsoft YaHei UI", 9.5f);
            try
            {
                Icon ic = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ic != null) Icon = ic;
            }
            catch { }

            Label title = new Label();
            title.Text = "卸载 " + AppDisplayName;
            title.Font = new Font("Microsoft YaHei UI", 13f, FontStyle.Bold);
            title.ForeColor = Color.White;
            title.SetBounds(28, 24, 430, 30);
            Controls.Add(title);

            Label desc = new Label();
            desc.Text = "将移除桌面与开始菜单快捷方式、应用目录及其程序文件：\n" + _installDir;
            desc.ForeColor = Color.FromArgb(154, 164, 178);
            desc.SetBounds(28, 62, 435, 46);
            Controls.Add(desc);

            _chkRemoveData = new CheckBox();
            _chkRemoveData.Text = "同时删除本地保存的提词稿件与参数设置（不可恢复）";
            _chkRemoveData.ForeColor = Color.FromArgb(248, 180, 180);
            _chkRemoveData.Checked = false;
            _chkRemoveData.SetBounds(28, 122, 435, 26);
            Controls.Add(_chkRemoveData);

            _lblStatus = new Label();
            _lblStatus.Text = "";
            _lblStatus.ForeColor = Color.FromArgb(34, 211, 238);
            _lblStatus.SetBounds(28, 158, 435, 24);
            Controls.Add(_lblStatus);

            _btnUninstall = new Button();
            _btnUninstall.Text = "确认卸载";
            _btnUninstall.FlatStyle = FlatStyle.Flat;
            _btnUninstall.FlatAppearance.BorderSize = 0;
            _btnUninstall.BackColor = Color.FromArgb(220, 38, 38);
            _btnUninstall.ForeColor = Color.White;
            _btnUninstall.SetBounds(252, 198, 102, 34);
            _btnUninstall.Click += OnConfirmUninstall;
            Controls.Add(_btnUninstall);

            _btnCancel = new Button();
            _btnCancel.Text = "取消";
            _btnCancel.FlatStyle = FlatStyle.Flat;
            _btnCancel.FlatAppearance.BorderColor = Color.FromArgb(52, 61, 72);
            _btnCancel.BackColor = Color.FromArgb(24, 29, 36);
            _btnCancel.ForeColor = Color.White;
            _btnCancel.SetBounds(364, 198, 94, 34);
            _btnCancel.Click += delegate { Close(); };
            Controls.Add(_btnCancel);
        }

        private void OnConfirmUninstall(object sender, EventArgs e)
        {
            _btnUninstall.Enabled = false;
            _btnCancel.Enabled = false;
            _lblStatus.Text = "正在移除应用文件与快捷方式…";
            Application.DoEvents();

            string err;
            if (!ExecuteUninstall(_installDir, _chkRemoveData.Checked, out err))
            {
                MessageBox.Show(this, "卸载遇到异常：" + err, "卸载提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                _btnUninstall.Enabled = true;
                _btnCancel.Enabled = true;
                _lblStatus.Text = "";
                return;
            }

            _lblStatus.Text = "卸载完成。";
            MessageBox.Show(this, "已成功卸载 " + AppDisplayName + "。", "卸载完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            Close();
        }

        public static bool ExecuteUninstall(string installDir, bool removeUserData, out string error)
        {
            error = "";
            try
            {
                installDir = InstallFiles.NormalizeDirectory(installDir);
                string selfPath = Path.GetFullPath(Application.ExecutablePath);
                if (!InstallFiles.IsRegistered(installDir) ||
                    !string.Equals(selfPath, Path.Combine(installDir, "Uninstall.exe"), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("请从系统应用列表或已登记的安装目录运行卸载程序。");

                StopRunningApp(installDir);

                foreach (string filename in InstallFiles.Payload)
                {
                    if (filename != "Uninstall.exe") File.Delete(Path.Combine(installDir, filename));
                }

                // 1. 删除桌面与开始菜单快捷方式
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                TryDeleteFile(Path.Combine(desktop, "轻词提词器.lnk"));

                string startMenu = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "轻词提词器"
                );
                TryDeleteFile(Path.Combine(startMenu, "轻词提词器.lnk"));
                TryDeleteFile(Path.Combine(startMenu, "卸载 轻词提词器.lnk"));
                try { Directory.Delete(startMenu, false); } catch (IOException) { } catch (UnauthorizedAccessException) { }

                // 可选清理本地用户数据（WebView2Data & window.state）
                if (removeUserData)
                {
                    string userData = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "LitePrompter"
                    );
                    TryDeleteDirectory(userData);
                }

                Registry.CurrentUser.DeleteSubKeyTree(InstallFiles.RegistryPath, false);
                ScheduleSelfDelete(selfPath, installDir);
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        private static void StopRunningApp(string installDir)
        {
            try
            {
                string targetExe = Path.GetFullPath(Path.Combine(installDir, "LitePrompter.exe"));
                Process[] procs = Process.GetProcessesByName("LitePrompter");
                foreach (Process p in procs)
                {
                    try
                    {
                        string pPath = "";
                        try { pPath = p.MainModule.FileName; } catch { }
                        if (!string.IsNullOrEmpty(pPath) &&
                            string.Equals(Path.GetFullPath(pPath), targetExe, StringComparison.OrdinalIgnoreCase))
                        {
                            p.CloseMainWindow();
                            if (!p.WaitForExit(1500))
                            {
                                p.Kill();
                                p.WaitForExit(1500);
                            }
                        }
                    }
                    catch { }
                    finally { p.Dispose(); }
                }
                Thread.Sleep(250);
            }
            catch { }
        }

        private static void ScheduleSelfDelete(string exePath, string installDir)
        {
            const string cleanup =
                "Wait-Process -Id ([int]$env:LITEPROMPTER_UNINSTALL_PID) -ErrorAction SilentlyContinue; " +
                "Remove-Item -LiteralPath $env:LITEPROMPTER_UNINSTALL_EXE -ErrorAction SilentlyContinue; " +
                "try { [IO.Directory]::Delete($env:LITEPROMPTER_UNINSTALL_DIR, $false) } catch {}";
            string encoded = Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(cleanup));
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            var psi = new ProcessStartInfo(powershell, "-NoProfile -NonInteractive -EncodedCommand " + encoded);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WorkingDirectory = Path.GetTempPath();
            psi.EnvironmentVariables["LITEPROMPTER_UNINSTALL_PID"] = Process.GetCurrentProcess().Id.ToString();
            psi.EnvironmentVariables["LITEPROMPTER_UNINSTALL_EXE"] = exePath;
            psi.EnvironmentVariables["LITEPROMPTER_UNINSTALL_DIR"] = installDir;
            using (Process process = Process.Start(psi)) { }
        }

        private static void TryDeleteFile(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.SetAttributes(path, FileAttributes.Normal);
                    File.Delete(path);
                }
            }
            catch { }
        }

        private static void TryDeleteDirectory(string path)
        {
            try
            {
                if (Directory.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0)
                {
                    Directory.Delete(path, true);
                }
            }
            catch { }
        }

        [STAThread]
        public static int Main(string[] args)
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            bool silent = false;
            bool removeData = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(arg, "/SILENT", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (string.Equals(arg, "/PURGE", StringComparison.OrdinalIgnoreCase))
                {
                    removeData = true;
                }
            }

            if (silent)
            {
                string err;
                bool ok = ExecuteUninstall(exeDir, removeData, out err);
                return ok ? 0 : 1;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new UninstallForm(exeDir));
            return 0;
        }
    }
}
