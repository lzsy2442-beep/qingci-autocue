# 同一输出文件仅允许一个构建进程写入。各次编译使用独立的暂存目录。
function Invoke-LiteBuild([string]$ToolsPath, [string]$OutputPath, [scriptblock]$Build) {
    $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($target.ToUpperInvariant()))) }
    finally { $sha.Dispose() }
    $mutex = [Threading.Mutex]::new($false, "LitePrompter-$key")
    $dir = $null
    $held = $false
    $stage = Join-Path $ToolsPath ("build-stage-" + [guid]::NewGuid().ToString("N"))
    try {
        try { $held = $mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { throw "另一个构建正在写入 $target" }
        $dir = New-Item -ItemType Directory -Path $stage
        & $Build $dir.FullName
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
        if ($dir -and (Test-Path -LiteralPath $stage)) {
            $item = Get-Item -LiteralPath $stage
            if ($item.FullName -eq $stage -and $item.Parent.FullName -eq $ToolsPath -and
                -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                Remove-Item -LiteralPath $item.FullName -Recurse -Force
            }
        }
    }
}

function Publish-LitePackage([string]$SourcePath, [string]$DestinationPath) {
    $destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DestinationPath)
    $tempPackage = $destination + "." + [guid]::NewGuid().ToString("N") + ".tmp"
    try {
        [IO.File]::Copy($SourcePath, $tempPackage)
        if ([IO.File]::Exists($destination)) {
            $previous = $tempPackage + ".previous"
            [IO.File]::Replace($tempPackage, $destination, $previous)
            Remove-Item -LiteralPath $previous -Force
        } else {
            [IO.File]::Move($tempPackage, $destination)
        }
    } finally {
        if (Test-Path -LiteralPath $tempPackage) { Remove-Item -LiteralPath $tempPackage -Force }
    }
}
