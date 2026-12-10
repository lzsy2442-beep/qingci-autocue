using System;
using System.IO;
using Microsoft.Win32;

namespace LitePrompterSetup
{
    internal static class InstallFiles
    {
        public const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\LitePrompter";

        public static readonly string[] Payload = {
            "LitePrompter.exe",
            "Uninstall.exe",
            "WebView2Loader.dll",
            "Microsoft.Web.WebView2.Core.dll",
            "Microsoft.Web.WebView2.WinForms.dll"
        };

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
