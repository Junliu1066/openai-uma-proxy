[CmdletBinding()]
param(
    [string]$Archive = (Join-Path $PSScriptRoot '..\.build\build-source.tar.gz'),
    [switch]$Prepare,
    [switch]$TestOnly
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$cache = Join-Path $root '.build'
$patch = Join-Path $root 'cache-upstream.patch'
$windowsPatch = Join-Path $PSScriptRoot 'cache-windows.patch'
$expectedArchiveSha256 = 'c18eb7b10d6237fe264c0e880a91c192eb81c2e540db4ca5a627ab661d350d41'
$sourceCommit = '925a45feffcf925e6dc92bbea1c25421d8a07074'
$sourceUrl = "https://codeload.github.com/router-for-me/CLIProxyAPI/tar.gz/$sourceCommit"
$archive = [IO.Path]::GetFullPath($Archive)

function Fail([string]$Message) { throw $Message }
function Assert-ExitCode([string]$Operation) {
    if ($LASTEXITCODE -ne 0) { Fail "$Operation 失败（退出码 $LASTEXITCODE）。" }
}
function Verify-Archive([string]$Path) {
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne $expectedArchiveSha256) { Fail "来源归档 SHA-256 不匹配（实际 $hash）；未执行构建。" }
}

if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    if (-not $Prepare) { Fail "缺少固定来源归档：$archive；默认离线，不会下载。请显式使用 -Prepare。" }
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($null -eq $curl) { Fail '未找到 curl.exe；无法准备来源归档。' }
    New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($archive)) | Out-Null
    $download = Join-Path ([IO.Path]::GetTempPath()) ('uma-cli-proxy-download-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        & $curl.Source -q --fail --silent --show-error --location --connect-timeout 10 --max-time 180 $sourceUrl --output $download
        Assert-ExitCode '下载固定来源归档'
        Verify-Archive $download
        Move-Item -LiteralPath $download -Destination $archive -Force
    } finally {
        if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Force }
    }
}
Verify-Archive $archive
if (-not (Test-Path -LiteralPath $patch -PathType Leaf)) { Fail "缺少补丁：$patch。" }
$go = Get-Command go.exe -ErrorAction SilentlyContinue
if ($null -eq $go) { Fail '未找到 Go；请在本机预装匹配版本。' }
$git = Get-Command git.exe -ErrorAction SilentlyContinue
if ($null -eq $git) { Fail '未找到 git；无法安全应用固定补丁。' }
$tar = Get-Command tar.exe -ErrorAction SilentlyContinue
if ($null -eq $tar) { Fail '未找到 tar.exe；无法解包固定来源归档。' }

New-Item -ItemType Directory -Force -Path $cache | Out-Null
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$src = Join-Path $tempRoot ('uma-cli-proxy-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $src | Out-Null
try {
    & $tar.Source -xzf $archive -C $src --strip-components 1
    Assert-ExitCode '解包来源归档'
    Push-Location $src
    try {
        & $git.Source -c core.whitespace=cr-at-eol apply --check --whitespace=error $patch
        Assert-ExitCode '检查 Windows 补丁兼容性'
        & $git.Source -c core.whitespace=cr-at-eol apply --whitespace=error $patch
        Assert-ExitCode '应用 Windows 补丁'
        if (-not (Test-Path -LiteralPath $windowsPatch -PathType Leaf)) { Fail "缺少 Windows 兼容补丁：$windowsPatch。" }
        & $git.Source -c core.whitespace=cr-at-eol apply --check --whitespace=error $windowsPatch
        Assert-ExitCode '检查 Windows 兼容补丁'
        & $git.Source -c core.whitespace=cr-at-eol apply --whitespace=error $windowsPatch
        Assert-ExitCode '应用 Windows 兼容补丁'

        $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
        $goRoot = Join-Path $localAppData 'UMA\cli-proxy-api'
        $env:GOCACHE = Join-Path $goRoot 'go-cache'
        $env:GOMODCACHE = Join-Path $goRoot 'go-mod'
        $env:GOPATH = Join-Path $goRoot 'go'
        $env:GOOS = 'windows'; $env:GOARCH = 'amd64'; $env:CGO_ENABLED = '0'
        if ($Prepare) { $env:GOPROXY = if ($env:GOPROXY) { $env:GOPROXY } else { 'https://proxy.golang.org,direct' }; & $go.Source mod download; Assert-ExitCode 'Go 依赖下载' }
        else { $env:GOPROXY = 'off' }
        New-Item -ItemType Directory -Force -Path $env:GOCACHE, $env:GOMODCACHE, $env:GOPATH | Out-Null

        & $go.Source test -count=1 -run '^(TestSelectedWorkspace|TestLocalCacheFile|TestCodexExecutorCacheHelper_.*)$' ./internal/runtime/executor/helps ./internal/runtime/executor
        Assert-ExitCode 'Go focused 测试'
        if (-not $TestOnly) {
            $built = Join-Path $src 'cli-proxy-api.exe'
            & $go.Source build -trimpath '-ldflags=-s -w -X main.Version=8.1.16 -X main.Commit=925a45fef' -o $built ./cmd/server
            Assert-ExitCode 'Go Windows x64 构建'
            $out = Join-Path $cache 'cli-proxy-api.exe'; Copy-Item -LiteralPath $built -Destination $out -Force
            $digest = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($digest -notmatch '^[0-9a-f]{64}$') { Fail '构建产物摘要不是纯 hex。' }
            [IO.File]::WriteAllText((Join-Path $cache 'windows.sha256'), $digest + [Environment]::NewLine, (New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false))
        }
    } finally { Pop-Location }
} finally {
    $fullSrc = [IO.Path]::GetFullPath($src)
    if ((Test-Path -LiteralPath $fullSrc) -and $fullSrc.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and ([IO.Path]::GetFileName($fullSrc) -match '^uma-cli-proxy-[0-9a-f]{32}$')) { Remove-Item -LiteralPath $fullSrc -Recurse -Force }
}
