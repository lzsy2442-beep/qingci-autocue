using System;
using System.IO;
using System.Diagnostics;
using Microsoft.Win32;

namespace LitePrompterSetup
{
    internal static class InstallFiles
    {
        public const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\LitePrompter";

        public static readonly string[] Payload = {
            "LitePrompter.exe",
            "LitePrompter.ico",
            "Uninstall.exe",
            "WebView2Loader.dll",
            "Microsoft.Web.WebView2.Core.dll",
            "Microsoft.Web.WebView2.WinForms.dll"
        };

        public static void RequireAppClosed(string directory)
        {
            string target = Path.GetFullPath(Path.Combine(directory, "LitePrompter.exe"));
            Process[] processes = Process.GetProcessesByName("LitePrompter");
            try
            {
                foreach (Process process in processes)
                {
                    string path;
                    try { path = process.MainModule.FileName; }
                    catch (Exception)
                    {
                        try { if (process.HasExited) continue; }
                        catch (System.ComponentModel.Win32Exception) { }
                        catch (InvalidOperationException) { }
                        throw new IOException("无法确认提词器是否已关闭，请保存稿件并关闭后重试。");
                    }
                    if (string.Equals(path, target, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("轻词提词器仍在运行，请先保存或导出稿件，关闭应用后重试。");
                }
            }
            finally
            {
                foreach (Process process in processes) process.Dispose();
            }
        }

        public static bool IsRegistered(string directory)
        {
            return string.Equals(GetRegisteredDirectory(), directory, StringComparison.OrdinalIgnoreCase);
        }

        public static string GetRegisteredDirectory()
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RegistryPath))
            {
                string registered = key == null ? null : key.GetValue("InstallLocation") as string;
                return string.IsNullOrWhiteSpace(registered) ? null : Path.GetFullPath(registered).TrimEnd('\\');
            }
        }

        public static string NormalizeDirectory(string path)
        {
            string full = Path.GetFullPath(path);
            if (string.Equals(full, Path.GetPathRoot(full), StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("请选择专用应用目录，不能直接使用驱动器根目录。");
            string directory = full.TrimEnd('\\');
            if (Directory.Exists(directory) && (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("安装目录不能是符号链接或目录联接。");
            return directory;
        }
    }
}
