# 编译 IconHelper.java -> classes -> classes.dex（Windows / JDK21 + Android SDK build-tools 34）
# 用法： powershell -ExecutionPolicy Bypass -File build.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$sdk = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } elseif ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$androidJar = Join-Path $sdk 'platforms\android-34\android.jar'
$d8 = Join-Path $sdk 'build-tools\34.0.0\d8.bat'
if (-not (Test-Path $androidJar)) { throw "android.jar not found: $androidJar" }
if (-not (Test-Path $d8)) { throw "d8.bat not found: $d8" }

Push-Location $here
try {
  Remove-Item classes, dex -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force classes, dex | Out-Null
  & javac -source 8 -target 8 -Xlint:-options -bootclasspath $androidJar -d classes IconHelper.java
  if ($LASTEXITCODE -ne 0) { throw "javac failed" }
  & $d8 --lib $androidJar --min-api 26 --output dex classes\com\devicedesk\iconhelper\IconHelper.class
  if ($LASTEXITCODE -ne 0) { throw "d8 failed" }
  Get-ChildItem dex | Select-Object Name, Length | Format-Table -AutoSize
} finally {
  Pop-Location
}