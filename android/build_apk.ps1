# 轻词提词器 LitePrompter - 一键轻量级 APK 构建脚本（无需 Gradle / Android Studio）
# 口令通过环境变量 LITEPROMPTER_KS_PASS 或 -KeystorePass / 交互输入传入，源码中不保存明文口令
param(
    [string]$ToolsRoot = $(if ($env:LITEPROMPTER_TOOLS_ROOT) { $env:LITEPROMPTER_TOOLS_ROOT } else { Join-Path $env:USERPROFILE ".liteprompter-tools" }),
    [string]$OutApk = "",
    [switch]$DevelopmentKey,
    [string]$KeystorePath = $(if ($env:LITEPROMPTER_KEYSTORE) { $env:LITEPROMPTER_KEYSTORE } else { "" }),
    [string]$KeyAlias = "liteprompter",
    [string]$KeystorePass = $env:LITEPROMPTER_KS_PASS
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$AndroidDir = Join-Path $ProjectRoot "android"
$ManifestPath = Join-Path $AndroidDir "AndroidManifest.xml"

if (-not (Test-Path $ManifestPath)) {
    throw "未找到 AndroidManifest.xml: $ManifestPath"
}

# 从 AndroidManifest.xml 动态读取版本号，默认输出到当前项目根目录，避免跨检出目录误覆盖
[xml]$manifestXml = Get-Content -Path $ManifestPath -Encoding UTF8
$nsMgr = New-Object System.Xml.XmlNamespaceManager($manifestXml.NameTable)
$nsMgr.AddNamespace("android", "http://schemas.android.com/apk/res/android")
$verName = $manifestXml.manifest.GetAttribute("versionName", "http://schemas.android.com/apk/res/android")
if (-not $verName) { $verName = "dev" }
$ExplicitOutApk = $PSBoundParameters.ContainsKey('OutApk') -and [bool]$OutApk
$ExplicitKeystorePath = $PSBoundParameters.ContainsKey('KeystorePath') -and [bool]$KeystorePath
$DefaultReleaseApk = Join-Path $ProjectRoot ("轻词提词器-v" + $verName + ".apk")
if (-not $OutApk) {
    $OutApk = $DefaultReleaseApk
}

# 校验 ToolsRoot 合法性，防止误删任意目录
if (-not $ToolsRoot -or -not (Test-Path $ToolsRoot)) {
    throw "缺少工具目录，请通过 -ToolsRoot 或 LITEPROMPTER_TOOLS_ROOT 指定便携 JDK 与 Android Build-Tools 路径"
}
$ResolvedToolsRoot = (Resolve-Path $ToolsRoot).Path
# 使用纯 ASCII 临时构建目录，避免 Windows 下 aapt2 / d8 对中文路径不兼容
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
    throw "未找到可用的 Python 3 解释器（已自动跳过 WindowsApps 占位别名），可通过环境变量 LITEPROMPTER_PYTHON 指定路径"
}

$javac = (Get-ChildItem "$ResolvedToolsRoot\jdk" -Recurse -Filter "javac.exe" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$keytool = (Get-ChildItem "$ResolvedToolsRoot\jdk" -Recurse -Filter "keytool.exe" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$aapt2 = (Get-ChildItem "$ResolvedToolsRoot\build-tools" -Recurse -Filter "aapt2.exe" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$d8 = (Get-ChildItem "$ResolvedToolsRoot\build-tools" -Recurse -Filter "d8.bat" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$zipalign = (Get-ChildItem "$ResolvedToolsRoot\build-tools" -Recurse -Filter "zipalign.exe" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$apksigner = (Get-ChildItem "$ResolvedToolsRoot\build-tools" -Recurse -Filter "apksigner.bat" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
$androidJar = (Get-ChildItem "$ResolvedToolsRoot\platform" -Recurse -Filter "android.jar" -ErrorAction SilentlyContinue | Select-Object -First 1).FullName

foreach ($req in @($javac, $keytool, $aapt2, $d8, $zipalign, $apksigner, $androidJar)) {
    if (-not $req -or -not (Test-Path $req)) {
        throw "缺少必要构建工具（JDK / aapt2 / d8 / zipalign / apksigner / android.jar），请检查目录: $ResolvedToolsRoot"
    }
}

$javaHome = Split-Path -Parent (Split-Path -Parent $javac)
$env:JAVA_HOME = $javaHome
$env:PATH = "$(Split-Path -Parent $javac);$env:PATH"

if (-not $KeystorePath) {
    $KeystorePath = Join-Path $ResolvedToolsRoot "liteprompter-release-2020.jks"
}

if ($DevelopmentKey) {
    if (-not $ExplicitOutApk) {
        $OutApk = Join-Path $ResolvedToolsRoot "LitePrompter-dev-$verName.apk"
    } else {
        $resolvedOut = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutApk)
        $resolvedDef = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DefaultReleaseApk)
        if ($resolvedOut.Equals($resolvedDef, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "使用 -DevelopmentKey 时不能将测试签名包直接输出到正式发布包路径 ($DefaultReleaseApk)，请指定其他 -OutApk 路径"
        }
    }
    if (-not $ExplicitKeystorePath) {
        $KeystorePath = Join-Path $ResolvedToolsRoot "liteprompter-dev.jks"
    }
} elseif (-not (Test-Path -LiteralPath $KeystorePath -PathType Leaf)) {
    throw "发布密钥缺失。个人测试请显式使用 -DevelopmentKey。"
}
$dpapiPassFile = Join-Path $ResolvedToolsRoot "ks-pass.dpapi"
if (-not $DevelopmentKey -and -not $KeystorePass -and (Test-Path $dpapiPassFile)) {
    try {
        $enc = (Get-Content -Path $dpapiPassFile -Raw -Encoding UTF8).Trim()
        if ($enc) {
            $secFromDisk = ConvertTo-SecureString -String $enc
            $bstrDisk = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secFromDisk)
            try {
                $KeystorePass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrDisk)
            } finally {
                [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrDisk)
            }
        }
    } catch {
        Write-Warning "读取当前用户加密凭据失败，将回退到交互输入"
    }
}

if (-not $KeystorePass) {
    $sec = Read-Host -Prompt "请输入签名密钥库口令 (或提前设置环境变量 LITEPROMPTER_KS_PASS)" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        $KeystorePass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}
if (-not $KeystorePass -or $KeystorePass.Length -lt 6) {
    throw "签名密钥库口令不能为空且至少需要 6 位字符"
}

Write-Host "[1/6] 准备暂存构建目录、Web 静态资源与全分辨率图标（不污染源码树）..." -ForegroundColor Cyan
. (Join-Path $ProjectRoot 'build-common.ps1')
Invoke-LiteBuild $ResolvedToolsRoot $OutApk {
param($BuildDir)
$wwwDir = Join-Path $BuildDir "assets\www"
$genDir = Join-Path $BuildDir "gen"
$objDir = Join-Path $BuildDir "obj"
$dexDir = Join-Path $BuildDir "dex"
$resFlatDir = Join-Path $BuildDir "res_flat"
$stageRes = Join-Path $BuildDir "res"
$stageSrc = Join-Path $BuildDir "src"
$stageManifest = Join-Path $BuildDir "AndroidManifest.xml"
New-Item -ItemType Directory -Force -Path $wwwDir, "$wwwDir\css", "$wwwDir\js", "$wwwDir\assets", $genDir, $objDir, $dexDir, $resFlatDir | Out-Null

# 同步白名单 Web 资源到暂存区
$webFiles = @(
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'css\styles.css',
    'js\storage.js',
    'js\parser.js',
    'js\docx.js',
    'js\prompter.js',
    'js\app.js',
    'assets\icon.svg',
    'assets\icon-180.png',
    'assets\icon-192.png',
    'assets\icon-512.png'
)
foreach ($rel in $webFiles) {
    Copy-Item -Path (Join-Path $ProjectRoot $rel) -Destination (Join-Path $wwwDir $rel) -Force
}

Copy-Item -Path "$AndroidDir\res" -Destination $stageRes -Recurse -Force
Copy-Item -Path "$AndroidDir\src" -Destination $stageSrc -Recurse -Force
Copy-Item -Path $ManifestPath -Destination $stageManifest -Force

# 仅在暂存目录生成全分辨率 Android mipmap 图标（mdpi 48 / hdpi 72 / xhdpi 96 / xxhdpi 144 / xxxhdpi 192）
Add-Type -AssemblyName System.Drawing
$iconSrcPath = Join-Path $ProjectRoot "assets\icon-512.png"
$srcImg = [System.Drawing.Image]::FromFile($iconSrcPath)
try {
    $densities = @{
        "mipmap-mdpi"    = 48
        "mipmap-hdpi"    = 72
        "mipmap-xhdpi"   = 96
        "mipmap-xxhdpi"  = 144
        "mipmap-xxxhdpi" = 192
    }
    foreach ($kv in $densities.GetEnumerator()) {
        $dirPath = Join-Path $stageRes $kv.Key
        New-Item -ItemType Directory -Force -Path $dirPath | Out-Null
        $sz = $kv.Value
        $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.DrawImage($srcImg, 0, 0, $sz, $sz)
        $bmp.Save((Join-Path $dirPath "ic_launcher.png"), [System.Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose()
        $bmp.Dispose()
    }
} finally {
    $srcImg.Dispose()
}

Write-Host "[2/6] 使用 aapt2 编译并打包资源..." -ForegroundColor Cyan
$resZip = Join-Path $resFlatDir "compiled_res.zip"
& $aapt2 compile --dir $stageRes -o $resZip
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile 失败" }

$baseApk = Join-Path $BuildDir "base_res.apk"
& $aapt2 link `
    -I $androidJar `
    --manifest $stageManifest `
    --java $genDir `
    -o $baseApk `
    $resZip
if ($LASTEXITCODE -ne 0) { throw "aapt2 link 失败" }

Write-Host "[3/6] 使用 javac 编译 Java 源码..." -ForegroundColor Cyan
$javaFiles = @(Get-ChildItem -Path @($stageSrc, $genDir) -Recurse -Filter "*.java" | Select-Object -ExpandProperty FullName)
& $javac -encoding UTF-8 --release 11 -classpath $androidJar -d $objDir $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac 编译失败" }

Write-Host "[4/6] 使用 d8 转换 DEX 字节码 (min-api 23)..." -ForegroundColor Cyan
$classFiles = Get-ChildItem $objDir -Recurse -Filter "*.class" | Select-Object -ExpandProperty FullName
& $d8 --min-api 23 --lib $androidJar --output $dexDir $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 转换失败" }

Write-Host "[5/6] 规范化打包 APK（支持多 DEX）并执行 zipalign 4字节对齐..." -ForegroundColor Cyan
$unalignedApk = Join-Path $BuildDir "unaligned.apk"
$pyPack = Join-Path $BuildDir "pack_apk.py"
@'
import glob
import os
import sys
import zipfile

base_apk, dex_dir, www_dir, out_apk = sys.argv[1:5]
FIXED_TIME = (2024, 1, 1, 0, 0, 0)

with zipfile.ZipFile(base_apk, "r") as zin, zipfile.ZipFile(out_apk, "w") as zout:
    # 1. 保留 aapt2 生成的 AndroidManifest.xml、resources.arsc 及 res/，保持 resources.arsc 与 PNG 不压缩
    for info in zin.infolist():
        data = zin.read(info.filename)
        new_info = zipfile.ZipInfo(info.filename, date_time=FIXED_TIME)
        if info.filename == "resources.arsc" or info.filename.endswith(".png"):
            new_info.compress_type = zipfile.ZIP_STORED
        else:
            new_info.compress_type = zipfile.ZIP_DEFLATED
        zout.writestr(new_info, data)

    # 2. 注入全部 DEX（兼容未来多 dex：classes.dex, classes2.dex ...）
    dex_files = sorted(glob.glob(os.path.join(dex_dir, "*.dex")))
    if not dex_files:
        raise RuntimeError("未找到编译产出的 .dex 文件")
    for dex_path in dex_files:
        dex_name = os.path.basename(dex_path)
        with open(dex_path, "rb") as f:
            dex_info = zipfile.ZipInfo(dex_name, date_time=FIXED_TIME)
            dex_info.compress_type = zipfile.ZIP_DEFLATED
            zout.writestr(dex_info, f.read())

    # 3. 注入严格 POSIX 斜杠路径的 assets/www/
    for root, _, files in os.walk(www_dir):
        for fn in sorted(files):
            full_path = os.path.join(root, fn)
            rel = os.path.relpath(full_path, www_dir).replace("\\", "/")
            arcname = "assets/www/" + rel
            with open(full_path, "rb") as f:
                a_info = zipfile.ZipInfo(arcname, date_time=FIXED_TIME)
                a_info.compress_type = zipfile.ZIP_STORED if rel.endswith(".png") else zipfile.ZIP_DEFLATED
                zout.writestr(a_info, f.read())
'@ | Set-Content -Path $pyPack -Encoding UTF8

& $pythonExe -I $pyPack $baseApk $dexDir $wwwDir $unalignedApk
if ($LASTEXITCODE -ne 0) { throw "Python APK 打包失败" }

$alignedApk = Join-Path $BuildDir "aligned.apk"
& $zipalign -f -p 4 $unalignedApk $alignedApk
if ($LASTEXITCODE -ne 0) { throw "zipalign 失败" }

Write-Host "[6/6] 校验/生成本地签名密钥并执行 v1+v2+v3 签名..." -ForegroundColor Cyan
$prevPassEnv = $env:LITEPROMPTER_KS_PASS
$env:LITEPROMPTER_KS_PASS = $KeystorePass
try {
    if ($DevelopmentKey -and -not (Test-Path -LiteralPath $KeystorePath)) {
        & $keytool -genkeypair -v `
            -keystore $KeystorePath `
            -alias $KeyAlias `
            -keyalg RSA -keysize 2048 `
            -startdate "2020/01/01 00:00:00" `
            -validity 20000 `
            -storepass:env LITEPROMPTER_KS_PASS `
            -keypass:env LITEPROMPTER_KS_PASS `
            -dname "CN=LitePrompter, OU=Tablet, O=Local, L=Local, ST=Local, C=CN"
        if ($LASTEXITCODE -ne 0) { throw "keytool 生成签名失败" }

        # 使用语言无关标准 SID 收紧新生成私钥文件 ACL（当前用户、SYSTEM、Administrators）
        $curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        & icacls $KeystorePath /inheritance:r /grant:r "*${curSid}:F" "*S-1-5-18:F" "*S-1-5-32-544:F" | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "收紧签名私钥 ACL 失败（exit=$LASTEXITCODE），请手动核查文件权限: $KeystorePath"
        }
    }

    $signedStageApk = Join-Path $BuildDir "signed.apk"
    & $apksigner sign `
        --ks $KeystorePath `
        --ks-key-alias $KeyAlias `
        --ks-pass env:LITEPROMPTER_KS_PASS `
        --key-pass env:LITEPROMPTER_KS_PASS `
        --min-sdk-version 23 `
        --v1-signing-enabled true `
        --v2-signing-enabled true `
        --v3-signing-enabled true `
        --out $signedStageApk `
        $alignedApk
    if ($LASTEXITCODE -ne 0) { throw "apksigner 签名失败" }
} finally {
    if ($null -eq $prevPassEnv) {
        Remove-Item Env:LITEPROMPTER_KS_PASS -ErrorAction SilentlyContinue
    } else {
        $env:LITEPROMPTER_KS_PASS = $prevPassEnv
    }
}

& $zipalign -c -v 4 $signedStageApk | Select-Object -Last 3
if ($LASTEXITCODE -ne 0) { throw "zipalign 复检失败" }

$verification = & $apksigner verify --min-sdk-version 23 --verbose --print-certs $signedStageApk
if ($LASTEXITCODE -ne 0) { throw "APK 签名验证失败" }

$verification | Write-Output
if (-not $DevelopmentKey -and -not ($verification -match '^Signer #1 certificate SHA-256 digest: aaa8a9bfc204208d88b30abb6711fa967e3d110193c02d6d9300ba1caa4b1f49$')) {
    throw "APK 签名证书与发布证书不一致"
}
Publish-LitePackage $signedStageApk $OutApk
$sizeKB = [math]::Round((Get-Item $OutApk).Length / 1024, 1)
Write-Host ""
Write-Host "APK 构建成功: $OutApk ($sizeKB KB)" -ForegroundColor Green

}
