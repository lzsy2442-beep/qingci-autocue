# 轻词提词器 LitePrompter - 一键轻量级 Windows PC 版与安装包构建脚本
# 使用系统内置 .NET Framework 4.x csc.exe + Microsoft.Web.WebView2（零 Visual Studio / Node / Electron 依赖）
param(
    [string]$ToolsRoot = $(if ($env:LITEPROMPTER_TOOLS_ROOT) { $env:LITEPROMPTER_TOOLS_ROOT } else { Join-Path $env:USERPROFILE ".liteprompter-tools" }),
    [string]$OutSetup = "",
    [string]$WebView2Version = "1.0.3179.45",
    [string]$WebView2PackageSha256 = "",
    [string]$CodeSigningThumbprint = "",
    [string]$TimestampServer = ""
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$WinDir = Join-Path $ProjectRoot "windows"
$ManifestPath = Join-Path $ProjectRoot "android\AndroidManifest.xml"

if (-not (Test-Path $ManifestPath)) {
    throw "未找到 AndroidManifest.xml 以同步版本号: $ManifestPath"
}

[xml]$manifestXml = Get-Content -Path $ManifestPath -Encoding UTF8
$verName = $manifestXml.manifest.GetAttribute("versionName", "http://schemas.android.com/apk/res/android")
if (-not $verName) { $verName = "1.0.0" }
if (-not $OutSetup) {
    $OutSetup = Join-Path $ProjectRoot ("轻词提词器-v" + $verName + "-Windows-Setup.exe")
}

# 解析合法的 4 段式 Windows 程序集版本号
$verParts = @($verName -replace '[^0-9\.]', '' -split '\.' | Where-Object { $_ -ne '' })
while ($verParts.Count -lt 4) { $verParts += "0" }
$asmVer = ($verParts[0..3]) -join "."

$signingCertificate = $null
if ($CodeSigningThumbprint) {
    if ($CodeSigningThumbprint -notmatch '^[a-fA-F0-9]{40}$') { throw "无效的代码签名证书指纹" }
    $signingCertificate = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
        Where-Object { $_.Thumbprint -eq $CodeSigningThumbprint -and $_.HasPrivateKey } |
        Select-Object -First 1
    if (-not $signingCertificate) { throw "当前用户证书库中找不到带私钥的匹配代码签名证书" }
}

function Sign-ReleaseExecutable([string]$Path) {
    if (-not $signingCertificate) { return }
    $signingOptions = @{ LiteralPath = $Path; Certificate = $signingCertificate; HashAlgorithm = 'SHA256' }
    if ($TimestampServer) { $signingOptions.TimestampServer = $TimestampServer }
    $signature = Set-AuthenticodeSignature @signingOptions
    if ($signature.Status -ne 'Valid') { throw "Windows 签名验证失败：$Path ($($signature.Status))" }
    if ($TimestampServer -and -not $signature.TimeStamperCertificate) { throw "Windows 签名缺少时间戳：$Path" }
}

$csc = Get-ChildItem "C:\Windows\Microsoft.NET\Framework64" -Filter "csc.exe" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $csc -or -not (Test-Path $csc)) {
    throw "未找到 .NET Framework x64 C# 编译器 (csc.exe)"
}

function Find-RealPython {
    $candidates = @()
    if ($env:LITEPROMPTER_PYTHON -and (Test-Path $env:LITEPROMPTER_PYTHON)) {
        $candidates += $env:LITEPROMPTER_PYTHON
    }
    foreach ($cmdName in @('python', 'python3')) {
        $cmds = Get-Command $cmdName -All -ErrorAction SilentlyContinue
        foreach ($c in $cmds) {
            if ($c.Source -and ($c.Source -notmatch 'WindowsApps\\python')) {
                $candidates += $c.Source
            }
        }
    }
    foreach ($exe in ($candidates | Select-Object -Unique)) {
        try {
            $ver = & $exe -I --version 2>&1
            if ($LASTEXITCODE -eq 0 -and ($ver -match 'Python 3')) {
                return $exe
            }
        } catch {}
    }
    return $null
}

$pythonExe = Find-RealPython
if (-not $pythonExe) {
    throw "未找到 Python 3（用于生成多分辨率 app.ico 图标），可通过 LITEPROMPTER_PYTHON 指定"
}

New-Item -ItemType Directory -Force -Path $ToolsRoot | Out-Null
$ResolvedToolsRoot = (Resolve-Path $ToolsRoot).Path
if ($WebView2Version -notmatch '^[0-9]+(?:\.[0-9]+){2,3}(?:-[0-9A-Za-z.-]+)?$') {
    throw "无效的 WebView2 NuGet 版本"
}
if ($WebView2Version -eq "1.0.3179.45") {
    $WebView2PackageSha256 = "70bd381c5d67f97a6a80294001cde125ab5b24b6d36098ad901d8e15efd752d0"
}
if ($WebView2PackageSha256 -notmatch '^[a-fA-F0-9]{64}$') {
    throw "指定其他 WebView2 版本时，请用 -WebView2PackageSha256 提供已核实的 NuGet SHA-256"
}
$package = Join-Path $ResolvedToolsRoot ("webview2-" + $WebView2Version + ".zip")
$cacheMutex = [Threading.Mutex]::new($false, ("LitePrompter-WebView2-" + $WebView2Version))
$cacheHeld = $false
try {
    try { $cacheHeld = $cacheMutex.WaitOne(120000) }
    catch [Threading.AbandonedMutexException] { $cacheHeld = $true }
    if (-not $cacheHeld) {
        throw "等待其他构建完成 WebView2 ($WebView2Version) 缓存下载超时"
    }

    $needsDownload = $true
    if (Test-Path -LiteralPath $package -PathType Leaf) {
        Write-Host "[1/6] 正在核验已缓存的 Microsoft.Web.WebView2 ($WebView2Version)..."
        if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -eq $WebView2PackageSha256) {
            $needsDownload = $false
        } else {
            Write-Warning "WebView2 缓存包校验不匹配，准备重新下载：$package"
            Remove-Item -LiteralPath $package -Force -ErrorAction SilentlyContinue
        }
    }
    if ($needsDownload) {
        Write-Host "[1/6] 正在下载 Microsoft.Web.WebView2 ($WebView2Version)..."
        $tmpNupkg = $package + "." + [Guid]::NewGuid().ToString("N") + ".download"
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$WebView2Version/microsoft.web.webview2.$WebView2Version.nupkg"
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        try {
            Invoke-WebRequest -Uri $url -OutFile $tmpNupkg -UseBasicParsing
            if ((Get-FileHash -LiteralPath $tmpNupkg -Algorithm SHA256).Hash -ne $WebView2PackageSha256) {
                throw "下载的 WebView2 包 SHA-256 校验失败"
            }
            Move-Item -LiteralPath $tmpNupkg -Destination $package -Force
        } finally {
            Remove-Item -LiteralPath $tmpNupkg -Force -ErrorAction SilentlyContinue
        }
    }
} finally {
    if ($cacheHeld) { $cacheMutex.ReleaseMutex() }
    $cacheMutex.Dispose()
}

if ((Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ne $WebView2PackageSha256) {
    throw "WebView2 缓存包 SHA-256 校验失败：$package"
}
. (Join-Path $ProjectRoot 'build-common.ps1')
Invoke-LiteBuild $ResolvedToolsRoot $OutSetup {
param($BuildDir)
$setupStage = Join-Path $BuildDir "Setup.exe"
$Wv2Dir = Join-Path $BuildDir "webview2"
Expand-Archive -LiteralPath $package -DestinationPath $Wv2Dir
$Wv2CoreDll = Join-Path $Wv2Dir "lib\net462\Microsoft.Web.WebView2.Core.dll"
$Wv2WinFormsDll = Join-Path $Wv2Dir "lib\net462\Microsoft.Web.WebView2.WinForms.dll"
$Wv2LoaderDll = Join-Path $Wv2Dir "runtimes\win-x64\native\WebView2Loader.dll"
$PayloadDir = Join-Path $BuildDir "payload"
New-Item -ItemType Directory -Force -Path $PayloadDir | Out-Null

Write-Host "[2/6] 从 assets/icon-512.png 生成多分辨率 Windows 图标 (app.ico)..."
$IconSrc = Join-Path $ProjectRoot "assets\icon-512.png"
$IcoPath = Join-Path $BuildDir "app.ico"
$icoPy = @"
import sys
from pathlib import Path
from xml.etree import ElementTree
from PIL import Image, ImageDraw
source = Path(sys.argv[1])
im = Image.open(source).convert('RGBA')
# ICO 沿用 SVG 外轮廓，排除为平板启动图标铺设的矩形底色。
rect = ElementTree.parse(source.with_name('icon.svg')).find('{http://www.w3.org/2000/svg}rect')
x, y, w, h, radius = [int(rect.get(k)) for k in ('x','y','width','height','rx')]
edge = int(rect.get('stroke-width')) // 2
mask = Image.new('L', (2048, 2048))
bounds = (x-edge, y-edge, x+w+edge, y+h+edge)
ImageDraw.Draw(mask).rounded_rectangle(tuple(n*4 for n in bounds), (radius+edge)*4, fill=255)
sizes = [(n,n) for n in (16,24,32,48,64,128,256)]
icons = []
for size in sizes:
    icon = im.resize(size, Image.Resampling.LANCZOS)
    icon.putalpha(mask.resize(size, Image.Resampling.BOX))
    icons.append(icon)
icons[-1].save(sys.argv[2], format='ICO', sizes=sizes, append_images=icons[:-1])
"@
& $pythonExe -B -c $icoPy $IconSrc $IcoPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $IcoPath)) {
    throw "生成 app.ico 失败，请确认已安装 Python Pillow"
}

Write-Host "[3/6] 校验核心 Web 资产白名单并生成版本元数据..."
$AllowedWebAssets = @(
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
)

$resArgs = New-Object System.Collections.Generic.List[string]
foreach ($rel in $AllowedWebAssets) {
    $srcPath = Join-Path $ProjectRoot ($rel -replace '/', '\')
    if (-not (Test-Path $srcPath)) {
        throw "缺少核心 Web 资产: $srcPath"
    }
    $resArgs.Add("/resource:$srcPath,www/$rel")
}

$BuildMetaCs = Join-Path $BuildDir "BuildMeta.cs"
$metaCode = @"
using System.Reflection;
[assembly: AssemblyVersion("$asmVer")]
[assembly: AssemblyFileVersion("$asmVer")]
internal static class BuildMeta
{
    public const string Version = "$verName";
}
"@
[System.IO.File]::WriteAllText($BuildMetaCs, $metaCode, (New-Object System.Text.UTF8Encoding($true)))

$manifestTemplate = Join-Path $WinDir "app.manifest"
[xml]$desktopManifest = Get-Content -LiteralPath $manifestTemplate -Raw -Encoding UTF8
$desktopIdentity = $desktopManifest.DocumentElement.SelectSingleNode("*[local-name()='assemblyIdentity']")
$desktopIdentity.SetAttribute("version", $asmVer)
$WinManifest = Join-Path $BuildDir "app.manifest"
$desktopManifest.Save($WinManifest)
$AppCs = Join-Path $WinDir "src\LitePrompterApp.cs"
$UninstallCs = Join-Path $WinDir "src\Uninstall.cs"
$InstallFilesCs = Join-Path $WinDir "src\InstallFiles.cs"
$SetupCs = Join-Path $WinDir "src\Setup.cs"
$MainExe = Join-Path $PayloadDir "LitePrompter.exe"
$UninstallExe = Join-Path $PayloadDir "Uninstall.exe"

Write-Host "[4/6] 编译轻词提词器主程序 (LitePrompter.exe, x64)..."
$appArgs = @(
    "/nologo",
    "/optimize+",
    "/target:winexe",
    "/platform:x64",
    "/utf8output",
    "/win32icon:$IcoPath",
    "/win32manifest:$WinManifest",
    "/reference:System.dll",
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    "/reference:$Wv2CoreDll",
    "/reference:$Wv2WinFormsDll",
    "/out:$MainExe"
) + $resArgs.ToArray() + @($AppCs, $BuildMetaCs)

& $csc @appArgs
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $MainExe)) {
    throw "编译 LitePrompter.exe 失败"
}

Copy-Item -Path $Wv2CoreDll -Destination (Join-Path $PayloadDir "Microsoft.Web.WebView2.Core.dll") -Force
Copy-Item -Path $Wv2WinFormsDll -Destination (Join-Path $PayloadDir "Microsoft.Web.WebView2.WinForms.dll") -Force
Copy-Item -Path $Wv2LoaderDll -Destination (Join-Path $PayloadDir "WebView2Loader.dll") -Force

Write-Host "[5/6] 编译卸载程序 (Uninstall.exe) 并压缩应用载荷..."
& $csc /nologo /optimize+ /target:winexe /platform:x64 /utf8output "/win32icon:$IcoPath" "/win32manifest:$WinManifest" `
    /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll `
    "/out:$UninstallExe" $UninstallCs $InstallFilesCs $BuildMetaCs
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $UninstallExe)) {
    throw "编译 Uninstall.exe 失败"
}
Copy-Item -LiteralPath $IcoPath -Destination (Join-Path $PayloadDir 'LitePrompter.ico')
Sign-ReleaseExecutable $MainExe
Sign-ReleaseExecutable $UninstallExe

$PayloadZip = Join-Path $BuildDir "payload.zip"
Compress-Archive -Path "$PayloadDir\*" -DestinationPath $PayloadZip -CompressionLevel Optimal -Force

Write-Host "[6/6] 封装独立 Windows 安装包 ($OutSetup)..."
& $csc /nologo /optimize+ /target:winexe /platform:x64 /utf8output "/win32icon:$IcoPath" "/win32manifest:$WinManifest" `
    /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll `
    /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll `
    "/resource:$PayloadZip,payload.zip" `
    "/out:$setupStage" $SetupCs $InstallFilesCs $BuildMetaCs
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $setupStage)) {
    throw "编译 Windows 安装包失败"
}
Sign-ReleaseExecutable $setupStage
Publish-LitePackage $setupStage $OutSetup

$item = Get-Item $OutSetup
$kb = [math]::Round($item.Length / 1024.0, 1)
Write-Host ""
Write-Host "Windows PC 安装包构建成功: $($item.FullName) ($kb KiB / $($item.Length) 字节)"
Write-Host "载荷内含文件: LitePrompter.ico, LitePrompter.exe, Uninstall.exe, WebView2Loader.dll, Microsoft.Web.WebView2.*.dll"

}
