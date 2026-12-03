param(
  [string]$SdkDirectory = 'E:\Android\Sdk',
  [string]$JavaDirectory = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot',
  [AllowEmptyString()][string]$ServiceOrigin = '',
  [string]$OutputDirectory = '',
  [switch]$UpgradeInstalledW30,
  [switch]$FirstDeviceAccess,
  [ValidateRange(1,2147483647)][int]$VersionCode = 1,
  [switch]$ValidateOnly
)
$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
$sourceDirectory = Join-Path $projectDirectory 'native\business-app'
$outputRootName = if ($FirstDeviceAccess) { 'tmp\business-apk-w33' } elseif ($UpgradeInstalledW30) { 'tmp\business-apk-w32' } else { 'tmp\business-apk-w30' }
$allowedOutputRoot = [IO.Path]::GetFullPath((Join-Path $projectDirectory $outputRootName))
$utf8 = New-Object Text.UTF8Encoding($false)
$versionName = if ($FirstDeviceAccess) { '0.' + $VersionCode + '-first-device-test' } elseif ($UpgradeInstalledW30) { '0.' + $VersionCode + '-business-upgrade-local' } else { '0.1-business-local' }
$buildMode = if ($FirstDeviceAccess) { 'W33_FIRST_DEVICE_TEST' } elseif ($UpgradeInstalledW30) { 'W32_W30_SIGNED_UPGRADE' } else { 'W30_NEW_DEBUG' }
$authorizationMode = if ($FirstDeviceAccess) { 'FIRST_DEVICE_SERVER_CLAIM_REQUIRED' } else { 'NOT_IMPLEMENTED_CLOSED' }
$originalBuildDirectory = Join-Path $projectDirectory 'tmp\business-apk-w30\build-4bd8a899d5ec4447ace54f8467d97f47'
$originalApk = Join-Path $originalBuildDirectory 'yunjiuzhang-business-w30-internal.apk'
$originalApkRelative = 'tmp\business-apk-w30\build-4bd8a899d5ec4447ace54f8467d97f47\yunjiuzhang-business-w30-internal.apk'
$originalSigningDirectory = Join-Path $originalBuildDirectory 'private-signing'
$originalKeyStore = Join-Path $originalSigningDirectory 'business-internal-debug.p12'
$originalPasswordFile = Join-Path $originalSigningDirectory 'signing-password.txt'

function Assert-BusinessVersion([bool]$Upgrade, [int]$Code) {
  if (($Upgrade -and $Code -le 1) -or (-not $Upgrade -and $Code -ne 1)) {
    throw 'W30 default builds remain version 1. The explicit W30 upgrade mode requires a versionCode greater than 1.'
  }
}

function Get-SingleSignerCertificate([string]$SignatureReport) {
  if ($SignatureReport -notmatch '(?m)^Number of signers: 1\r?$') {
    throw 'The APK must have exactly one verified signer.'
  }
  $certificates = [regex]::Matches($SignatureReport, '(?m)^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})\r?$')
  if ($certificates.Count -ne 1) { throw 'The APK signer certificate could not be uniquely identified.' }
  return $certificates[0].Groups[1].Value.ToLowerInvariant()
}

function Assert-BusinessPackage([string]$Badging, [int]$Code, [string]$Name) {
  $expectedIdentity = "package: name='cn.yunjiuzhang.billing' versionCode='$Code' versionName='$Name'"
  if ($Badging -notmatch ('(?m)^' + [regex]::Escape($expectedIdentity) + '(?:\s|$)')) {
    throw 'The business APK package/version identity did not match the required identity.'
  }
}

function Assert-W30OriginalPublicIdentity([string]$ApkSha256, [string]$SignatureReport, [string]$Badging) {
  if ($ApkSha256 -cne '907618ce50a21d329e2b374025671de75f04d993c19113192969ef4a2791b701') {
    throw 'The original W30 public APK SHA256 does not match the pinned distributed artifact.'
  }
  $certificate = Get-SingleSignerCertificate $SignatureReport
  if ($certificate -cne 'cbdcb595e78d8741e99bcffc043b07fb51e2c02cd8c5fd34ed464c812510c4ea') {
    throw 'The original W30 public APK certificate does not match the pinned distributed artifact.'
  }
  Assert-BusinessPackage $Badging 1 '0.1-business-local'
}

function Assert-W30UpgradeCandidate([string]$SignatureReport, [string]$Badging, [int]$Code, [string]$Name) {
  Assert-BusinessVersion $true $Code
  if ((Get-SingleSignerCertificate $SignatureReport) -cne 'cbdcb595e78d8741e99bcffc043b07fb51e2c02cd8c5fd34ed464c812510c4ea') {
    throw 'The upgrade candidate is not signed by the original W30 signer.'
  }
  Assert-BusinessPackage $Badging $Code $Name
}

function Assert-NoBusinessReparsePath([string]$Path) {
  $pathCursor = [IO.Path]::GetFullPath($Path)
  while ($pathCursor) {
    if (Test-Path -LiteralPath $pathCursor) {
      $pathItem = Get-Item -LiteralPath $pathCursor -Force
      if (($pathItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Reparse points are not supported in business APK paths.'
      }
    }
    $pathCursor = Split-Path -Parent $pathCursor
  }
}

function Get-OriginalSigningMetadata {
  # Read metadata and ACLs only. The signing program alone reads private contents.
  $currentSidValue = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $directoryAcl = Get-Acl -LiteralPath $originalSigningDirectory
  if (-not $directoryAcl.AreAccessRulesProtected) { throw 'The original signing directory must retain its protected ACL.' }
  $allowedRules = @($directoryAcl.Access | Where-Object { $_.AccessControlType -eq 'Allow' })
  if ($allowedRules.Count -ne 2) { throw 'Unexpected original signing directory access rules.' }
  foreach ($rule in $allowedRules) {
    $sidValue = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    if ($sidValue -notin @($currentSidValue, 'S-1-5-18')) { throw 'Unexpected principal on the original signing directory.' }
  }
  return @(foreach ($path in @($originalSigningDirectory, $originalKeyStore, $originalPasswordFile)) {
    Assert-NoBusinessReparsePath $path
    $item = Get-Item -LiteralPath $path -Force
    $acl = Get-Acl -LiteralPath $path
    foreach ($rule in @($acl.Access | Where-Object { $_.AccessControlType -eq 'Allow' })) {
      $sidValue = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
      if ($sidValue -notin @($currentSidValue, 'S-1-5-18')) { throw 'Unexpected principal on original signing material.' }
    }
    $aclHasher = [Security.Cryptography.SHA256]::Create()
    try { $aclHash = [BitConverter]::ToString($aclHasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($acl.Sddl))).Replace('-','').ToLowerInvariant() }
    finally { $aclHasher.Dispose() }
    [pscustomobject]@{ path=$path.Substring($projectDirectory.Length + 1).Replace('\','/');
      length=if ($item.PSIsContainer) { $null } else { $item.Length };
      lastWriteUtc=$item.LastWriteTimeUtc.ToString('o'); attributes=$item.Attributes.ToString(); aclSha256=$aclHash }
  })
}

function Resolve-BusinessOrigin([string]$Value) {
  if ($Value -eq '') { return '' }
  if ($Value -match '[\s\x00-\x20\x7f\\]' -or
      $Value -notmatch '^(?i:https)://([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?/?$') {
    throw 'ServiceOrigin must be an explicit HTTPS origin with an ASCII DNS or canonical IPv4 host, without path, query or fragment.'
  }
  $originMatch = [regex]::Match($Value, '^(?i:https)://([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?/?$')
  $originHost = $originMatch.Groups[1].Value.ToLowerInvariant()
  if ($originHost.Length -gt 253 -or $originHost.EndsWith('.')) { throw 'Invalid business hostname.' }
  if ($originHost -match '^[0-9.]+$') {
    $octets = $originHost.Split('.')
    if ($octets.Count -ne 4) { throw 'A canonical four-part IPv4 address is required.' }
    foreach ($octet in $octets) {
      if ($octet -notmatch '^(0|[1-9][0-9]{0,2})$' -or [int]$octet -gt 255) {
        throw 'A canonical IPv4 address is required.'
      }
    }
  } else {
    foreach ($label in $originHost.Split('.')) {
      if ($label -notmatch '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$') { throw 'Invalid business DNS hostname.' }
    }
  }
  $originPort = 443
  if ($originMatch.Groups[2].Success) { $originPort = [int]$originMatch.Groups[2].Value }
  if ($originPort -lt 1 -or $originPort -gt 65535) { throw 'Business HTTPS port is out of range.' }
  $parsedOrigin = $null
  if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$parsedOrigin) -or
      $parsedOrigin.Scheme -ne 'https' -or $parsedOrigin.UserInfo -ne '' -or
      $parsedOrigin.Host.ToLowerInvariant() -ne $originHost -or $parsedOrigin.Port -ne $originPort) {
    throw 'The business origin is ambiguous.'
  }
  if ($originPort -eq 443) { return 'https://' + $originHost }
  return 'https://' + $originHost + ':' + $originPort
}

$normalizedOrigin = Resolve-BusinessOrigin $ServiceOrigin
Assert-BusinessVersion ([bool]$UpgradeInstalledW30) $VersionCode
if ($FirstDeviceAccess -and (-not $UpgradeInstalledW30 -or $VersionCode -lt 3 -or -not $normalizedOrigin)) {
  throw 'First-device mode requires an explicit HTTPS origin, the original signing identity and versionCode 3 or greater.'
}
if ($OutputDirectory -eq '') { $OutputDirectory = $allowedOutputRoot }
$resolvedOutput = [IO.Path]::GetFullPath($OutputDirectory)
if (-not ($resolvedOutput.Equals($allowedOutputRoot, [StringComparison]::OrdinalIgnoreCase) -or
    $resolvedOutput.StartsWith($allowedOutputRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase))) {
  throw ('Business APK output must remain within workspace ' + $outputRootName + '.')
}
# Refuse pre-existing reparse points anywhere in the output path; never delete/move old output.
Assert-NoBusinessReparsePath $resolvedOutput
$javaBin = Join-Path $JavaDirectory 'bin'
$buildTools = Join-Path $SdkDirectory 'build-tools\35.0.0'
$androidJar = Join-Path $SdkDirectory 'platforms\android-35\android.jar'
$requiredFiles = @($androidJar, (Join-Path $javaBin 'java.exe'), (Join-Path $javaBin 'javac.exe'),
  (Join-Path $javaBin 'jar.exe'), (Join-Path $javaBin 'keytool.exe'),
  (Join-Path $buildTools 'aapt2.exe'), (Join-Path $buildTools 'zipalign.exe'),
  (Join-Path $buildTools 'lib\d8.jar'), (Join-Path $buildTools 'lib\apksigner.jar'))
foreach ($requiredFile in $requiredFiles) {
  if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
    throw 'Configured Android 35/JDK toolchain is incomplete. No installation or downloads are performed.'
  }
}
$logFile = $null
$commandResults = New-Object Collections.Generic.List[object]
$pendingToolLogs = New-Object Collections.Generic.List[string]
function Invoke-BusinessTool([string]$Step, [string]$Binary, [string[]]$ToolArguments) {
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location -LiteralPath $projectDirectory
  try {
    $toolOutput = @(& $Binary @ToolArguments 2>&1)
    $toolCode = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $previousPreference
  }
  $commandResults.Add([pscustomobject]@{step=$Step; exitCode=$toolCode})
  $outputText = ($toolOutput | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine
  $entry = $Step + ' exit=' + $toolCode + [Environment]::NewLine + $outputText + [Environment]::NewLine
  if ($logFile) { [IO.File]::AppendAllText($logFile, $entry, $utf8) }
  else { $pendingToolLogs.Add($entry) }
  if ($toolCode -ne 0) { throw ('Business APK step failed: ' + $Step + '. No build/upgrade success is recorded.') }
  return $outputText
}

$originalW30 = $null
$signingMetadataBefore = $null
if ($UpgradeInstalledW30) {
  Assert-NoBusinessReparsePath $originalApk
  $originalSha256 = (Get-FileHash -LiteralPath $originalApk -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($originalSha256 -cne '907618ce50a21d329e2b374025671de75f04d993c19113192969ef4a2791b701') {
    throw 'The original W30 public APK SHA256 does not match the pinned distributed artifact.'
  }
  # Validate the public distributed APK before inspecting or reusing signing material.
  $originalSignature = Invoke-BusinessTool 'verify-original-w30-signature' (Join-Path $javaBin 'java.exe') @('-jar',
    (Join-Path $buildTools 'lib\apksigner.jar'),'verify','--verbose','--print-certs',$originalApk)
  $originalBadging = Invoke-BusinessTool 'original-w30-badging' (Join-Path $buildTools 'aapt2.exe') @('dump','badging',$originalApkRelative)
  Assert-W30OriginalPublicIdentity $originalSha256 $originalSignature $originalBadging
  $null = Invoke-BusinessTool 'verify-original-w30-alignment' (Join-Path $buildTools 'zipalign.exe') @('-c','4',$originalApkRelative)
  $signingMetadataBefore = @(Get-OriginalSigningMetadata)
  $originalW30 = [pscustomobject]@{
    apk=$originalApk; apkSha256=$originalSha256; package='cn.yunjiuzhang.billing'; versionCode=1;
    versionName='0.1-business-local'; certificateSha256=(Get-SingleSignerCertificate $originalSignature);
    signatureVerification=$originalSignature; badging=$originalBadging; verified=$true
  }
}
if ($ValidateOnly) {
  [pscustomobject]@{ mode='VALIDATION_ONLY_NO_BUILD'; buildMode=$buildMode; versionCode=$VersionCode;
    versionName=$versionName; origin=$normalizedOrigin; authorization=$authorizationMode;
    output=$resolvedOutput; originalW30=$originalW30 }
  return
}

$buildDirectory = Join-Path $resolvedOutput ('build-' + [guid]::NewGuid().ToString('N'))
$buildRelativePath = $buildDirectory.Substring($projectDirectory.Length + 1)
$classesDirectory = Join-Path $buildDirectory 'classes'
$testClassesDirectory = Join-Path $buildDirectory 'test-classes'
$dexDirectory = Join-Path $buildDirectory 'dex'
$generatedDirectory = Join-Path $buildDirectory 'generated\cn\yunjiuzhang\billing'
$signingDirectory = Join-Path $buildDirectory 'private-signing'
New-Item -ItemType Directory -Path $classesDirectory,$testClassesDirectory,$dexDirectory,$generatedDirectory -Force | Out-Null
if (-not $UpgradeInstalledW30) {
  New-Item -ItemType Directory -Path $signingDirectory -Force | Out-Null
  $signingAcl = New-Object Security.AccessControl.DirectorySecurity
  $signingAcl.SetAccessRuleProtection($true, $false)
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  foreach ($sid in @($currentSid, $systemSid)) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $signingAcl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $signingDirectory -AclObject $signingAcl
}
$logFile = Join-Path $buildDirectory 'build.log'
foreach ($entry in $pendingToolLogs) { [IO.File]::AppendAllText($logFile, $entry, $utf8) }

$deviceFlag = ([bool]$FirstDeviceAccess).ToString().ToLowerInvariant()
$buildConfig = @"
package cn.yunjiuzhang.billing;
public final class BuildConfig {
    private BuildConfig() { }
    public static final String SERVICE_ORIGIN = "$normalizedOrigin";
    public static final String VERSION_NAME = "$versionName";
    public static final boolean FIRST_DEVICE_ACCESS = $deviceFlag;
}
"@
$buildConfigFile = Join-Path $generatedDirectory 'BuildConfig.java'
[IO.File]::WriteAllText($buildConfigFile, $buildConfig, $utf8)
$javaSourceDirectory = Join-Path $sourceDirectory 'src\cn\yunjiuzhang\billing'
$javaSources = @(Get-ChildItem -LiteralPath $javaSourceDirectory -Filter '*.java' -File | ForEach-Object { $_.FullName })
$compileArguments = @('--release','8','-encoding','UTF-8','-classpath',$androidJar,'-d',$classesDirectory) + $javaSources + @($buildConfigFile)
$null = Invoke-BusinessTool 'javac-business' (Join-Path $javaBin 'javac.exe') $compileArguments
$testArguments = @('--release','8','-encoding','UTF-8','-d',$testClassesDirectory,
  (Join-Path $javaSourceDirectory 'OriginPolicy.java'), (Join-Path $javaSourceDirectory 'BusinessAccess.java'),
  (Join-Path $sourceDirectory 'test\cn\yunjiuzhang\billing\OriginPolicyTest.java'))
$null = Invoke-BusinessTool 'javac-origin-tests' (Join-Path $javaBin 'javac.exe') $testArguments
$testResult = Invoke-BusinessTool 'origin-access-tests' (Join-Path $javaBin 'java.exe') @('-cp',$testClassesDirectory,'cn.yunjiuzhang.billing.OriginPolicyTest')
if ($FirstDeviceAccess) {
  $deviceTests = @('--release','8','-encoding','UTF-8','-classpath',$testClassesDirectory,'-d',$testClassesDirectory,
    (Join-Path $javaSourceDirectory 'FirstDeviceProtocol.java'),
    (Join-Path $javaSourceDirectory 'AlbumPolicy.java'),
    (Join-Path $javaSourceDirectory 'AlbumSave.java'),
    (Join-Path $javaSourceDirectory 'AlbumHttpSource.java'),
    (Join-Path $sourceDirectory 'test\cn\yunjiuzhang\billing\FirstDeviceProtocolTest.java'),
    (Join-Path $sourceDirectory 'test\cn\yunjiuzhang\billing\AlbumSaveTest.java'))
  $null = Invoke-BusinessTool 'javac-first-device-tests' (Join-Path $javaBin 'javac.exe') $deviceTests
  $deviceTestResult = Invoke-BusinessTool 'first-device-tests' (Join-Path $javaBin 'java.exe') @('-cp',$testClassesDirectory,'cn.yunjiuzhang.billing.FirstDeviceProtocolTest')
  $albumTestResult = Invoke-BusinessTool 'album-save-tests' (Join-Path $javaBin 'java.exe') @('-cp',$testClassesDirectory,'cn.yunjiuzhang.billing.AlbumSaveTest')
  $testResult = ($testResult, $deviceTestResult, $albumTestResult -join [Environment]::NewLine)
}
$classJar = Join-Path $buildDirectory 'classes.jar'
$null = Invoke-BusinessTool 'jar-classes' (Join-Path $javaBin 'jar.exe') @('cf',$classJar,'-C',$classesDirectory,'.')
$null = Invoke-BusinessTool 'd8' (Join-Path $javaBin 'java.exe') @('-cp',(Join-Path $buildTools 'lib\d8.jar'),
  'com.android.tools.r8.D8','--lib',$androidJar,'--min-api','29','--output',$dexDirectory,$classJar)
$compiledResources = Join-Path $buildDirectory 'resources.zip'
# The installed Windows aapt2/zipalign do not accept this workspace's Chinese
# absolute path reliably. Keep their file arguments relative to the fixed cwd.
$null = Invoke-BusinessTool 'aapt2-compile' (Join-Path $buildTools 'aapt2.exe') @('compile','--dir',
  'native\business-app\res','-o',(Join-Path $buildRelativePath 'resources.zip'))
$unsigned = Join-Path $buildDirectory 'unsigned.apk'
$null = Invoke-BusinessTool 'aapt2-link' (Join-Path $buildTools 'aapt2.exe') @('link','-o',
  (Join-Path $buildRelativePath 'unsigned.apk'),'--manifest','native\business-app\AndroidManifest.xml',
  '-I',$androidJar,'--min-sdk-version','29','--target-sdk-version','35','--version-code',([string]$VersionCode),
  '--version-name',$versionName,'-R',(Join-Path $buildRelativePath 'resources.zip'))
$null = Invoke-BusinessTool 'add-dex' (Join-Path $javaBin 'jar.exe') @('uf',$unsigned,'-C',$dexDirectory,'classes.dex')
$aligned = Join-Path $buildDirectory 'aligned.apk'
$null = Invoke-BusinessTool 'zipalign-build' (Join-Path $buildTools 'zipalign.exe') @('-f','4',
  (Join-Path $buildRelativePath 'unsigned.apk'),(Join-Path $buildRelativePath 'aligned.apk'))
$apkFileName = if ($FirstDeviceAccess) { 'yunjiuzhang-business-w33-first-device-v' + $VersionCode + '-test.apk' } elseif ($UpgradeInstalledW30) { 'yunjiuzhang-business-w32-upgrade-v' + $VersionCode + '-internal.apk' } else { 'yunjiuzhang-business-w30-internal.apk' }
$apk = Join-Path $buildDirectory $apkFileName
if ($UpgradeInstalledW30) {
  # No Get-Content, password environment variable, key copy or ACL change in this path.
  # apksigner reads the protected password file once and internally reuses the
  # store password for this PKCS12 key. Repeating file: for --key-pass would
  # consume a nonexistent second line; never rewrite/copy the original file.
  $null = Invoke-BusinessTool 'sign-w30-upgrade-with-original-key' (Join-Path $javaBin 'java.exe') @('-jar',
    (Join-Path $buildTools 'lib\apksigner.jar'),'sign','--ks',$originalKeyStore,'--ks-key-alias','business-internal-debug',
    '--ks-pass',('file:' + $originalPasswordFile),'--out',$apk,$aligned)
} else {
  $keyStore = Join-Path $signingDirectory 'business-internal-debug.p12'
  $passwordFile = Join-Path $signingDirectory 'signing-password.txt'
  $passwordBytes = New-Object byte[] 32
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $random.GetBytes($passwordBytes) } finally { $random.Dispose() }
  $signingPassword = [Convert]::ToBase64String($passwordBytes)
  [IO.File]::WriteAllText($passwordFile, $signingPassword, $utf8)
  $previousW30Password = [Environment]::GetEnvironmentVariable('W30_BUSINESS_SIGN_PASSWORD','Process')
  try {
    [Environment]::SetEnvironmentVariable('W30_BUSINESS_SIGN_PASSWORD', $signingPassword, 'Process')
    $null = Invoke-BusinessTool 'new-business-debug-key' (Join-Path $javaBin 'keytool.exe') @('-genkeypair',
      '-keystore',$keyStore,'-storetype','PKCS12','-storepass:env','W30_BUSINESS_SIGN_PASSWORD',
      '-keypass:env','W30_BUSINESS_SIGN_PASSWORD','-alias','business-internal-debug','-keyalg','RSA',
      '-keysize','3072','-validity','365','-dname','CN=Business Internal Candidate W30,O=Local Development,C=CN','-noprompt')
    $null = Invoke-BusinessTool 'sign-new-business-apk' (Join-Path $javaBin 'java.exe') @('-jar',
      (Join-Path $buildTools 'lib\apksigner.jar'),'sign','--ks',$keyStore,'--ks-key-alias','business-internal-debug',
      '--ks-pass','env:W30_BUSINESS_SIGN_PASSWORD','--key-pass','env:W30_BUSINESS_SIGN_PASSWORD','--out',$apk,$aligned)
  } finally {
    [Environment]::SetEnvironmentVariable('W30_BUSINESS_SIGN_PASSWORD', $previousW30Password, 'Process')
    $signingPassword = $null
    [Array]::Clear($passwordBytes, 0, $passwordBytes.Length)
  }
}
$signatureResult = Invoke-BusinessTool 'verify-new-business-signature' (Join-Path $javaBin 'java.exe') @('-jar',
  (Join-Path $buildTools 'lib\apksigner.jar'),'verify','--verbose','--print-certs',$apk)
$apkRelativePath = Join-Path $buildRelativePath $apkFileName
$null = Invoke-BusinessTool 'verify-new-business-alignment' (Join-Path $buildTools 'zipalign.exe') @('-c','4',$apkRelativePath)
$badging = Invoke-BusinessTool 'new-business-badging' (Join-Path $buildTools 'aapt2.exe') @('dump','badging',$apkRelativePath)
$permissions = Invoke-BusinessTool 'new-business-permissions' (Join-Path $buildTools 'aapt2.exe') @('dump','permissions',$apkRelativePath)
Assert-BusinessPackage $badging $VersionCode $versionName
$candidateCertificate = Get-SingleSignerCertificate $signatureResult
$upgradeEligibility = $null
if ($UpgradeInstalledW30) {
  Assert-W30UpgradeCandidate $signatureResult $badging $VersionCode $versionName
  $signingMetadataAfter = @(Get-OriginalSigningMetadata)
  if (($signingMetadataBefore | ConvertTo-Json -Depth 5 -Compress) -cne ($signingMetadataAfter | ConvertTo-Json -Depth 5 -Compress) -or
      (Get-FileHash -LiteralPath $originalApk -Algorithm SHA256).Hash.ToLowerInvariant() -cne $originalW30.apkSha256) {
    throw 'Original W30 public APK or signing-material metadata/ACL changed. No upgrade success is recorded.'
  }
  $upgradeEligibility = [pscustomobject]@{
    status='PACKAGE_CERTIFICATE_VERSION_VERIFIED'; samePackage=$true; sameCertificate=$true;
    originalVersionCode=1; candidateVersionCode=$VersionCode; originalFilesUnchanged=$true;
    signingReadMode='APKSIGNER_DIRECT_FILE_PARAMETERS'; signingMetadataBefore=$signingMetadataBefore;
    signingMetadataAfter=$signingMetadataAfter; phoneUpgradeExecuted=$false; phoneUpgradeResult='NOT_TESTED'
  }
}
$permissionLines = @($permissions -split '\r?\n' | Where-Object { $_ -match '^uses-permission:' })
if ($permissionLines.Count -ne 1 -or $permissionLines[0] -notmatch "name='android.permission.INTERNET'") {
  throw 'The new business APK declared unexpected permissions.'
}
$sourceInputs = @((Get-ChildItem -LiteralPath $sourceDirectory -File -Recurse | Sort-Object FullName | ForEach-Object {
  [pscustomobject]@{ path=$_.FullName.Substring($projectDirectory.Length + 1).Replace('\','/'); sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
}))
$sourceInputs += [pscustomobject]@{path='tools/build_business_apk.ps1'; sha256=(Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash.ToLowerInvariant()}
$report = [pscustomobject]@{
  batch=if ($FirstDeviceAccess) { 'W33' } elseif ($UpgradeInstalledW30) { 'W32' } else { 'W30' };
  status=if ($FirstDeviceAccess) { 'INTERNAL_FIRST_DEVICE_BUILD_VERIFIED' } elseif ($UpgradeInstalledW30) { 'INTERNAL_UPGRADE_CANDIDATE_VERIFIED' } else { 'INTERNAL_PREPARATION_ONLY' };
  buildMode=$buildMode; package='cn.yunjiuzhang.billing'; versionCode=$VersionCode;
  versionName=$versionName; minSdk=29; targetSdk=35; configuredOrigin=$normalizedOrigin;
  authorization=$authorizationMode; networkRequestsExecuted=$false; phoneInstalled=$false;
  nativeBridgeImplemented=$false; nativeAlbumImplemented=[bool]$FirstDeviceAccess;
  businessWritesPossible=[bool]$FirstDeviceAccess; builtAt=(Get-Date).ToString('o');
  apk=$apk; apkSha256=(Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash.ToLowerInvariant();
  tests=$testResult; signatureVerification=$signatureResult; badging=$badging; permissions=$permissions;
  certificateSha256=$candidateCertificate; originalW30=$originalW30; upgradeEligibility=$upgradeEligibility;
  tools=$commandResults.ToArray(); sources=$sourceInputs
}
$reportFile = Join-Path $buildDirectory 'build-report.json'
[IO.File]::WriteAllText($reportFile, ($report | ConvertTo-Json -Depth 10), $utf8)
[pscustomobject]@{ status=$report.status; apk=$apk; sha256=$report.apkSha256; report=$reportFile; tests=$testResult; authorization=$report.authorization }
