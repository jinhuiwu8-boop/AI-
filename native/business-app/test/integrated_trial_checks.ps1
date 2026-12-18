param(
  [string]$JavaDirectory = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot',
  [string]$AndroidJar = 'E:\Android\Sdk\platforms\android-35\android.jar'
)
$ErrorActionPreference = 'Stop'
$nativeRoot = Split-Path -Parent $PSScriptRoot
$sources = Join-Path $nativeRoot 'src\cn\yunjiuzhang\billing'
$tests = Join-Path $PSScriptRoot 'cn\yunjiuzhang\billing'
$output = Join-Path ([IO.Path]::GetTempPath()) ('yjz-w39-integrated-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $output
$javac = Join-Path $JavaDirectory 'bin\javac.exe'
$java = Join-Path $JavaDirectory 'bin\java.exe'
$pure = @('OriginPolicy','BusinessAccess','FirstDeviceProtocol','AlbumPolicy','AlbumSave','AlbumHttpSource','MicrophonePolicy','DeviceCredentialPolicy','HoldSession','HoldRecorder') | ForEach-Object { Join-Path $sources ($_+'.java') }
$names = @('OriginPolicyTest','FirstDeviceProtocolTest','AlbumSaveTest','MicrophonePolicyTest','DeviceCredentialPolicyTest','IntegratedBusinessAccessTest','HoldSessionTest')
$pure += Join-Path $sources 'PhotoSession.java'
$names += 'PhotoSessionTest'
$testSources = $names | ForEach-Object { Join-Path $tests ($_+'.java') }
& $javac --release 8 -encoding UTF-8 -d $output @pure @testSources
if($LASTEXITCODE -ne 0){throw 'Integrated source tests compilation failed'}
foreach($name in $names){
  & $java -cp $output ('cn.yunjiuzhang.billing.'+$name)
  if($LASTEXITCODE -ne 0){throw ('Failed: '+$name)}
}
$allSources = @(Get-ChildItem -LiteralPath $sources -Filter '*.java' -File | ForEach-Object { $_.FullName })
foreach($enabled in @('true','false')){
  $classes = Join-Path $output $enabled
  $null = New-Item -ItemType Directory -Path $classes
  $config = Join-Path $classes 'BuildConfig.java'
  Set-Content -LiteralPath $config -Encoding utf8 -Value ('package cn.yunjiuzhang.billing; public final class BuildConfig { public static final String SERVICE_ORIGIN="https://synthetic.invalid"; public static final boolean FIRST_DEVICE_ACCESS=true; public static final boolean MICROPHONE_CAPTURE=true; public static final boolean INTEGRATED_TRIAL='+$enabled+'; public static final boolean NATIVE_HOLD=INTEGRATED_TRIAL; public static final String VERSION_NAME="offline-compile-only"; }')
  & $javac --release 8 -encoding UTF-8 -classpath $AndroidJar -d $classes @allSources $config
  if($LASTEXITCODE -ne 0){throw ('Android35 compilation failed, integrated='+$enabled)}
  Write-Output ('Android35 compilation passed, integrated='+$enabled)
}
Write-Output ('Classes retained at '+$output)
