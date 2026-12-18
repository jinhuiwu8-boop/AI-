param()
$ErrorActionPreference='Stop'
$workspace=Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$builder=Join-Path $workspace 'tools/build_business_apk.ps1'
$checked=0
function Check([bool]$value,[string]$label){if(-not $value){throw ('Integrated build check failed: '+$label)};$script:checked++}
function Reject([scriptblock]$body,[string]$message){
  $failure=$null;try{$null=& $body}catch{$failure=$_.Exception.Message}
  Check ($failure -and $failure -match $message) ('Expected rejection: '+$message)
}
$base=@{IntegratedTrial=$true;FirstDeviceAccess=$true;TrialMicrophone=$true;UpgradeInstalledW30=$true;VersionCode=7;ServiceOrigin='https://w33-test.jingfeiyunjiuzhang.cn';ValidateOnly=$true}
foreach($change in @(@{FirstDeviceAccess=$false},@{TrialMicrophone=$false},@{VersionCode=6},@{ServiceOrigin='https://other.invalid'},@{ServiceOrigin=''})){
  $args39=$base.Clone();foreach($key in $change.Keys){$args39[$key]=$change[$key]}
  Reject { & $builder @args39 } 'IntegratedTrial requires'
}
$noUpgrade=$base.Clone();$noUpgrade.UpgradeInstalledW30=$false
Reject { & $builder @noUpgrade } 'explicit W30 upgrade mode'
$wrongOutput=$base.Clone();$wrongOutput.OutputDirectory=Join-Path $workspace 'tmp/business-apk-w33'
Reject { & $builder @wrongOutput } 'tmp\\business-apk-w39'
$default=& $builder -ValidateOnly
Check ($default.buildMode -eq 'W30_NEW_DEBUG' -and $default.versionCode -eq 1) 'W30 default mode/version retained'
Check ($default.integratedTrialImplemented -eq $false -and $default.nativeMicrophoneImplemented -eq $false) 'New flags off by default'
Check ($default.output.EndsWith('tmp\business-apk-w30')) 'Original default output unchanged'
$old=& $builder -FirstDeviceAccess -UpgradeInstalledW30 -VersionCode 5 -ServiceOrigin 'https://w33-test.jingfeiyunjiuzhang.cn' -ValidateOnly
Check ($old.buildMode -eq 'W33_FIRST_DEVICE_TEST' -and $old.versionName -eq '0.5-first-device-test') 'Legacy v5 identity retained'
Check ($old.integratedTrialImplemented -eq $false -and $old.nativeMicrophoneImplemented -eq $false) 'Legacy v5 POST scope and microphone flag remain off'
Check ($old.output.EndsWith('tmp\business-apk-w33')) 'Legacy W33 output retained'
$integrated=& $builder @base
Check ($integrated.buildMode -eq 'W39_INTEGRATED_TRIAL' -and $integrated.versionCode -eq 7 -and $integrated.versionName -eq '0.7-integrated-trial') 'Explicit unified identity'
Check ($integrated.integratedTrialImplemented -and $integrated.nativeMicrophoneImplemented) 'Integrated and microphone flags explicit'
Check ($integrated.output.EndsWith('tmp\business-apk-w39')) 'Integrated output isolated'
Check ($integrated.originalW30.verified -and $integrated.authorization -eq 'FIRST_DEVICE_SERVER_CLAIM_REQUIRED') 'Original public signer checked and claim still required'
Check (-not $integrated.nativeHoldImplemented -and -not $old.nativeHoldImplemented -and -not $default.nativeHoldImplemented) 'Older modes have no hold channel'
$v8 = $base.Clone()
$v8.VersionCode = 8
$hold = & $builder @v8
Check ($hold.nativeHoldImplemented -and $hold.integratedTrialImplemented -and $hold.nativeMicrophoneImplemented) 'W45 hold requires the integrated microphone'
Check ($hold.output.EndsWith('tmp\w45-voice\a04') -and $hold.versionName -eq '0.8-integrated-trial') 'v8 output is separate from v7'
$v8.IntegratedTrial = $false
$legacy8 = & $builder @v8
Check (-not $legacy8.nativeHoldImplemented) 'Explicit legacy microphone excludes hold even on version 8'
Write-Output ('W39/W45 integrated build parameter checks passed: '+$checked)
