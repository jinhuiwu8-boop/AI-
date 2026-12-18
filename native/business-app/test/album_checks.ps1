param(
  [string]$JavaDirectory = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot',
  [string]$AndroidJar = 'E:\Android\Sdk\platforms\android-35\android.jar'
)
$ErrorActionPreference = 'Stop'
$nativeRoot = Split-Path -Parent $PSScriptRoot
$sources = Join-Path $nativeRoot 'src\cn\yunjiuzhang\billing'
$tests = Join-Path $PSScriptRoot 'cn\yunjiuzhang\billing'
$output = Join-Path ([IO.Path]::GetTempPath()) ('yjz-w34-album-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $output
$javac = Join-Path $JavaDirectory 'bin\javac.exe'
$java = Join-Path $JavaDirectory 'bin\java.exe'
$pure = @('OriginPolicy','BusinessAccess','FirstDeviceProtocol','AlbumPolicy','AlbumSave','AlbumHttpSource') | ForEach-Object { Join-Path $sources ($_ + '.java') }
$testSources = @('OriginPolicyTest','FirstDeviceProtocolTest','AlbumSaveTest') | ForEach-Object { Join-Path $tests ($_ + '.java') }
& $javac --release 8 -encoding UTF-8 -d $output @pure @testSources
if ($LASTEXITCODE -ne 0) { throw 'Java offline compilation failed.' }
foreach ($name in @('OriginPolicyTest','FirstDeviceProtocolTest','AlbumSaveTest')) {
  & $java -cp $output ('cn.yunjiuzhang.billing.' + $name)
  if ($LASTEXITCODE -ne 0) { throw ('Failed: ' + $name) }
}
# Compile every Android source using a synthetic BuildConfig, without building or signing an APK.
$buildConfig = Join-Path $output 'BuildConfig.java'
Set-Content -LiteralPath $buildConfig -Encoding UTF8 -Value 'package cn.yunjiuzhang.billing; public final class BuildConfig { public static final String SERVICE_ORIGIN="https://synthetic.invalid"; public static final boolean FIRST_DEVICE_ACCESS=true; public static final boolean MICROPHONE_CAPTURE=false; public static final boolean INTEGRATED_TRIAL=false; public static final boolean NATIVE_HOLD=false; public static final String VERSION_NAME="offline-compile-only"; }'
$allSources = @(Get-ChildItem -LiteralPath $sources -Filter '*.java' -File | ForEach-Object { $_.FullName })
& $javac --release 8 -encoding UTF-8 -classpath $AndroidJar -d $output @allSources $buildConfig
if ($LASTEXITCODE -ne 0) { throw 'Android source compilation failed.' }
Write-Output ('Android35 source compilation passed; classes retained at ' + $output)
