# 启动本地 TTS 服务（给 SurfCore 的语音用）
# key 从 DPAPI 加密文件解出来，只放进子进程环境变量，不落盘、不打印

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pkg  = Split-Path -Parent $here
$keyFile = if ($env:YUYOU_KEY_FILE) { $env:YUYOU_KEY_FILE } else { Join-Path $pkg 'deepseek-api-key.dpapi' }
if (Test-Path $keyFile) {
    $enc = Get-Content $keyFile -Raw
    $sec = ConvertTo-SecureString $enc
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    $env:DEEPSEEK_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    Write-Output "key loaded, engine=deepseek (stella / 海星)"
} else {
    Write-Output "no key file, engine=edge (Xiaoxiao / 晓晓)"
}

# 先清理旧的
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'tts-voxd\.cjs' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Start-Sleep -Milliseconds 500

Start-Process -FilePath $(if ($env:YUYOU_NODE) { $env:YUYOU_NODE } else { 'node' }) `
    -ArgumentList (Join-Path $here 'tts-voxd.cjs') `
    -WindowStyle Hidden

Start-Sleep -Seconds 3
try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8765/health' -TimeoutSec 6
    Write-Output ("health: engine=" + $r.engine + " hasKey=" + $r.hasKey)
} catch {
    Write-Output "health check failed: $($_.Exception.Message)"
}
