param(
  [string]$JavaDirectory = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot',
  [string]$AndroidJar = 'E:\Android\Sdk\platforms\android-35\android.jar'
)
$ErrorActionPreference = 'Stop'
$nativeRoot = Split-Path -Parent $PSScriptRoot
$sources = Join-Path $nativeRoot 'src\cn\yunjiuzhang\billing'
$output = Join-Path ([IO.Path]::GetTempPath()) ('yjz-w38-credential-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $output
$javac = Join-Path $JavaDirectory 'bin\javac.exe'
$java = Join-Path $JavaDirectory 'bin\java.exe'
& $javac --release 8 -encoding UTF-8 -d $output (Join-Path $sources 'OriginPolicy.java') (Join-Path $sources 'DeviceCredentialPolicy.java') (Join-Path $PSScriptRoot 'cn\yunjiuzhang\billing\DeviceCredentialPolicyTest.java')
if ($LASTEXITCODE -ne 0) { throw 'Device credential policy compilation failed.' }
& $java -cp $output 'cn.yunjiuzhang.billing.DeviceCredentialPolicyTest'
if ($LASTEXITCODE -ne 0) { throw 'Device credential policy tests failed.' }
$allSources = @(Get-ChildItem -LiteralPath $sources -Filter '*.java' -File | ForEach-Object { $_.FullName })
foreach ($enabled in @('true','false')) {
  $classes = Join-Path $output $enabled
  $null = New-Item -ItemType Directory -Path $classes
  $config = Join-Path $classes 'BuildConfig.java'
  Set-Content -LiteralPath $config -Encoding utf8 -Value ('package cn.yunjiuzhang.billing; public final class BuildConfig { public static final String SERVICE_ORIGIN="https://synthetic.invalid"; public static final boolean FIRST_DEVICE_ACCESS=true; public static final boolean MICROPHONE_CAPTURE=' + $enabled + '; public static final boolean INTEGRATED_TRIAL=false; public static final boolean NATIVE_HOLD=false; public static final String VERSION_NAME="offline-compile-only"; }')
  & $javac --release 8 -encoding UTF-8 -classpath $AndroidJar -d $classes @allSources $config
  if ($LASTEXITCODE -ne 0) { throw ('Android compilation failed, microphone=' + $enabled) }
  Write-Output ('Android35 compilation passed, microphone=' + $enabled)
}
Write-Output ('Classes retained at ' + $output)
