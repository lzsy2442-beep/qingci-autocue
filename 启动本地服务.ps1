# 轻词提词器 - 安全白名单本地预览服务
param(
    [int]$Port = 8088,
    [switch]$Lan
)

$ErrorActionPreference = 'Stop'
$RootDir = [System.IO.Path]::GetFullPath((Split-Path -Parent $MyInvocation.MyCommand.Path))
$RootPrefix = $RootDir.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
Set-Location $RootDir

# 严格文件白名单（仅暴露应用运行必需静态资源，防止目录或本地私有文件泄露）
$AllowedFiles = @(
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'css/styles.css',
    'js/storage.js',
    'js/parser.js',
    'js/docx.js',
    'js/prompter.js',
    'js/app.js',
    'assets/icon.svg',
    'assets/icon-180.png',
    'assets/icon-192.png',
    'assets/icon-512.png'
)

$MimeMap = @{
    '.html'        = 'text/html; charset=utf-8'
    '.css'         = 'text/css; charset=utf-8'
    '.js'          = 'application/javascript; charset=utf-8'
    '.json'        = 'application/json; charset=utf-8'
    '.webmanifest' = 'application/manifest+json; charset=utf-8'
    '.svg'         = 'image/svg+xml'
    '.png'         = 'image/png'
}

$CspHeader = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

function Find-RealPython {
    $candidates = @()
    foreach ($cmdName in @('python', 'python3', 'py')) {
        $cmds = Get-Command $cmdName -All -ErrorAction SilentlyContinue
        foreach ($c in $cmds) {
            if ($c.Source -and ($c.Source -notlike '*\Microsoft\WindowsApps\*')) {
                $candidates += $c.Source
            }
        }
    }
    foreach ($exe in ($candidates | Select-Object -Unique)) {
        try {
            $verArgs = if ([System.IO.Path]::GetFileNameWithoutExtension($exe) -ieq 'py') { @('-3', '--version') } else { @('--version') }
            $null = & $exe @verArgs 2>$null
            if ($LASTEXITCODE -eq 0) {
                return @{ Exe = $exe; IsPyLauncher = ([System.IO.Path]::GetFileNameWithoutExtension($exe) -ieq 'py') }
            }
        } catch {}
    }
    return $null
}

$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
        $_.IPAddress -notlike '127.*' -and
        $_.IPAddress -notlike '169.254.*' -and
        $_.PrefixOrigin -ne 'WellKnown'
    } |
    Select-Object -ExpandProperty IPAddress -Unique

$pyInfo = Find-RealPython
$bindHost = if ($Lan) { '0.0.0.0' } else { '127.0.0.1' }

if ($pyInfo) {
    Write-Host ""
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host "  轻词提词器 LitePrompter - 安全白名单静态服务 (Python)" -ForegroundColor Cyan
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host "  本机安全访问:  http://127.0.0.1:$Port  (支持离线 PWA / 常亮 / 剪贴板)" -ForegroundColor Green
    if ($Lan) {
        if ($lanIps) {
            foreach ($ip in $lanIps) {
                Write-Host "  局域网预览:    http://${ip}:$Port  (明文 HTTP，仅限可信内网；离线缓存与常亮受限)" -ForegroundColor Yellow
            }
        }
    } else {
        Write-Host "  当前默认仅监听本机 127.0.0.1（更安全，避免暴露给公共 Wi-Fi）。" -ForegroundColor DarkGray
        Write-Host "  - Android 平板 USB 推荐: adb reverse tcp:$Port tcp:$Port 后访问 http://127.0.0.1:$Port"
        Write-Host "  - 如需局域网明文 HTTP 预览，请传参运行: .\启动本地服务.ps1 -Lan"
    }
    Write-Host "  按 Ctrl+C 可停止本地服务。"
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host ""

    $pyScript = @'
import http.server
import os
import socketserver
import sys
import threading
import urllib.parse

ROOT = os.path.realpath(sys.argv[1])
PORT = int(sys.argv[2])
BIND_HOST = sys.argv[3]
ALLOWED = {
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
    "assets/icon-512.png",
}
MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}
CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

class BoundedThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    _sem = threading.BoundedSemaphore(32)

    def process_request(self, request, client_address):
        if not self._sem.acquire(blocking=False):
            try:
                request.close()
            except Exception:
                pass
            return
        t = threading.Thread(target=self._run_bounded, args=(request, client_address), daemon=True)
        t.start()

    def _run_bounded(self, request, client_address):
        try:
            self.process_request_thread(request, client_address)
        finally:
            self._sem.release()

class AllowlistHandler(http.server.BaseHTTPRequestHandler):
    timeout = 10

    def _serve(self, head_only=False):
        parsed = urllib.parse.urlsplit(self.path)
        rel = urllib.parse.unquote(parsed.path).lstrip("/")
        if rel == "":
            rel = "index.html"
        if "\\" in rel or ".." in rel.split("/"):
            self.send_error(403, "Forbidden")
            return
        if rel not in ALLOWED:
            self.send_error(404, "Not Found")
            return
        full = os.path.realpath(os.path.join(ROOT, rel))
        if os.path.commonpath([ROOT, full]) != ROOT or not os.path.isfile(full):
            self.send_error(403, "Forbidden")
            return
        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_GET(self):
        self._serve(head_only=False)

    def do_HEAD(self):
        self._serve(head_only=True)

with BoundedThreadingServer((BIND_HOST, PORT), AllowlistHandler) as httpd:
    httpd.serve_forever()
'@

    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($pyScript))
    $loader = "import base64; exec(base64.b64decode('$b64').decode('utf-8'))"
    $pyArgs = if ($pyInfo.IsPyLauncher) { @('-3', '-c', $loader, $RootDir, "$Port", $bindHost) } else { @('-c', $loader, $RootDir, "$Port", $bindHost) }
    & $pyInfo.Exe @pyArgs
} else {
    Write-Host ""
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host "  轻词提词器 LitePrompter - 本机内置服务 (PowerShell)" -ForegroundColor Cyan
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host "  本机安全访问:  http://localhost:$Port" -ForegroundColor Green
    Write-Host "  [说明] 未检测到 Python，当前 PowerShell 后备模式仅监听本机 localhost。" -ForegroundColor DarkYellow
    Write-Host "  按 Ctrl+C 可停止本地服务。"
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host ""

    $listener = New-Object System.Net.HttpListener
    $listener.Prefixes.Add("http://localhost:$Port/")
    $listener.Start()
    try {
        while ($listener.IsListening) {
            $ctx = $listener.GetContext()
            try {
                $method = $ctx.Request.HttpMethod.ToUpperInvariant()
                if ($method -ne 'GET' -and $method -ne 'HEAD') {
                    $ctx.Response.StatusCode = 405
                    continue
                }

                $rawPath = [System.Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')
                if ([string]::IsNullOrWhiteSpace($rawPath)) { $rawPath = 'index.html' }

                if ($rawPath.Contains('\') -or ($AllowedFiles -notcontains $rawPath)) {
                    $ctx.Response.StatusCode = if ($rawPath.Contains('..') -or $rawPath.Contains('\')) { 403 } else { 404 }
                    continue
                }

                $candidate = [System.IO.Path]::GetFullPath((Join-Path $RootDir ($rawPath -replace '/', '\')))
                if (-not $candidate.StartsWith($RootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $candidate -PathType Leaf)) {
                    $ctx.Response.StatusCode = 403
                    continue
                }

                $ext = [System.IO.Path]::GetExtension($candidate).ToLowerInvariant()
                $ctx.Response.ContentType = if ($MimeMap.ContainsKey($ext)) { $MimeMap[$ext] } else { 'application/octet-stream' }
                $ctx.Response.Headers.Add('Cache-Control', 'no-cache')
                $ctx.Response.Headers.Add('X-Content-Type-Options', 'nosniff')
                $ctx.Response.Headers.Add('X-Frame-Options', 'DENY')
                $ctx.Response.Headers.Add('Referrer-Policy', 'no-referrer')
                $ctx.Response.Headers.Add('Content-Security-Policy', $CspHeader)
                $bytes = [System.IO.File]::ReadAllBytes($candidate)
                $ctx.Response.ContentLength64 = $bytes.Length
                if ($method -eq 'GET') {
                    $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
                }
            } catch {
                # 忽略单个客户端连接中断或读取失败，避免停止整个服务循环
            } finally {
                try { $ctx.Response.Close() } catch {}
            }
        }
    } finally {
        $listener.Stop()
    }
}
