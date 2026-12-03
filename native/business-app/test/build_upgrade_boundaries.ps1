param()
$ErrorActionPreference = 'Stop'
$workspaceDirectory = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$builder = Join-Path $workspaceDirectory 'tools\build_business_apk.ps1'
$checked = 0

function Check([bool]$Condition, [string]$Label) {
  if (-not $Condition) { throw ('W32 upgrade check failed: ' + $Label) }
  $script:checked++
}
function Reject([scriptblock]$Body, [string]$ExpectedMessage) {
  $failure = $null
  try { $null = & $Body } catch { $failure = $_.Exception.Message }
  if (-not $failure -or $failure -notmatch $ExpectedMessage) {
    throw ('W32 rejection did not match the expected boundary: ' + $ExpectedMessage)
  }
  $script:checked++
}

# Dot-source validation only to test the exact production assertions with public
# synthetic metadata. No private contents, signing, mutation or tool substitution.
$default = . $builder -ValidateOnly
Check ($default.buildMode -eq 'W30_NEW_DEBUG' -and $default.versionCode -eq 1 -and
  $default.versionName -eq '0.1-business-local') 'Default remains W30 v1/new-debug mode'
Check ($default.origin -eq '' -and $default.authorization -eq 'NOT_IMPLEMENTED_CLOSED') 'Default remains offline/closed'
Check ($default.output.EndsWith('tmp\business-apk-w30')) 'Default output remains W30'
Reject { & $builder -VersionCode 2 -ValidateOnly } 'explicit W30 upgrade mode'
Reject { & $builder -UpgradeInstalledW30 -ValidateOnly } 'versionCode greater than 1'
Reject { & $builder -UpgradeInstalledW30 -VersionCode 1 -ValidateOnly } 'versionCode greater than 1'
Reject { & $builder -UpgradeInstalledW30 -VersionCode 2 -ServiceOrigin 'http://shop.example' -ValidateOnly } 'explicit HTTPS origin'
Reject { & $builder -UpgradeInstalledW30 -VersionCode 2 -ServiceOrigin 'file:///mobile' -ValidateOnly } 'explicit HTTPS origin'
Reject { & $builder -UpgradeInstalledW30 -VersionCode 2 -ServiceOrigin 'https://shop.example/mobile' -ValidateOnly } 'without path'
Reject { & $builder -UpgradeInstalledW30 -VersionCode 2 -OutputDirectory (Join-Path $workspaceDirectory 'tmp\business-apk-w30') -ValidateOnly } 'tmp\\business-apk-w32'
Reject { & $builder -OutputDirectory (Join-Path $workspaceDirectory 'tmp\business-apk-w32') -ValidateOnly } 'tmp\\business-apk-w30'

$upgrade = & $builder -UpgradeInstalledW30 -VersionCode 2 -ValidateOnly
Check ($upgrade.buildMode -eq 'W32_W30_SIGNED_UPGRADE' -and $upgrade.versionCode -eq 2 -and
  $upgrade.versionName -eq '0.2-business-upgrade-local') 'Explicit upgrade identity'
Check ($upgrade.origin -eq '' -and $upgrade.authorization -eq 'NOT_IMPLEMENTED_CLOSED') 'Upgrade remains offline/closed'
Check ($upgrade.output.EndsWith('tmp\business-apk-w32')) 'Upgrade output separated from original'
Check ($upgrade.originalW30.verified -eq $true) 'Actual original public APK verified'

$original = $upgrade.originalW30
$signature = $original.signatureVerification
$badging = $original.badging
$wrongCertificate = $signature.Replace($original.certificateSha256, ('a' * 64))
Assert-W30OriginalPublicIdentity $original.apkSha256 $signature $badging
Check $true 'Pinned actual public identity accepted'
Reject { Assert-W30OriginalPublicIdentity ('0' * 64) $signature $badging } 'original W30 public APK SHA256'
Reject { Assert-W30OriginalPublicIdentity $original.apkSha256 $wrongCertificate $badging } 'original W30 public APK certificate'
Reject { Assert-W30OriginalPublicIdentity $original.apkSha256 $signature ($badging.Replace("name='cn.yunjiuzhang.billing'", "name='example.other'")) } 'package/version identity'
Reject { Assert-W30OriginalPublicIdentity $original.apkSha256 $signature ($badging.Replace("versionCode='1'", "versionCode='2'")) } 'package/version identity'
Reject { Assert-W30OriginalPublicIdentity $original.apkSha256 $signature ($badging.Replace("versionName='0.1-business-local'", "versionName='other'")) } 'package/version identity'
Reject { Get-SingleSignerCertificate ($signature.Replace('Number of signers: 1','Number of signers: 2')) } 'exactly one verified signer'
Reject { Get-SingleSignerCertificate ($signature + "`nSigner #2 certificate SHA-256 digest: " + ('b' * 64)) } 'uniquely identified'

$candidateBadging = $badging.Replace("versionCode='1'", "versionCode='2'").Replace("versionName='0.1-business-local'", "versionName='0.2-business-upgrade-local'")
Assert-W30UpgradeCandidate $signature $candidateBadging 2 '0.2-business-upgrade-local'
Check $true 'Same signer/package plus increasing version accepted'
Reject { Assert-W30UpgradeCandidate $wrongCertificate $candidateBadging 2 '0.2-business-upgrade-local' } 'not signed by the original W30 signer'
Reject { Assert-W30UpgradeCandidate $signature $candidateBadging 1 '0.2-business-upgrade-local' } 'versionCode greater than 1'
Reject { Assert-W30UpgradeCandidate $signature $candidateBadging 3 '0.3-business-upgrade-local' } 'package/version identity'
Reject { Assert-W30UpgradeCandidate $signature ($candidateBadging.Replace("name='cn.yunjiuzhang.billing'", "name='example.other'")) 2 '0.2-business-upgrade-local' } 'package/version identity'

Write-Output ('W32 upgrade identity/parameter checks passed: ' + $checked)
