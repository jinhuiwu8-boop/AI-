param()
$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$builder = Join-Path $projectDirectory 'tools\build_business_apk.ps1'
$checked = 0
$accepted = @(
  @('', ''),
  @('HTTPS://Shop.Example:443/', 'https://shop.example'),
  @('https://shop.example:8443', 'https://shop.example:8443'),
  @('https://192.0.2.1:65535/', 'https://192.0.2.1:65535')
)
foreach ($pair in $accepted) {
  $result = & $builder -ServiceOrigin $pair[0] -ValidateOnly
  if ($result.origin -ne $pair[1] -or $result.authorization -ne 'NOT_IMPLEMENTED_CLOSED') {
    throw 'A valid build-time origin did not normalize safely.'
  }
  $checked++
}
$rejected = @('http://shop.example', '//shop.example', 'https:shop.example',
  'https://shop.example/mobile', 'https://shop.example//', 'https://shop.example?x=1',
  'https://shop.example#home', 'https://shop.example?', 'https://shop.example#',
  'https://user@shop.example', 'https://shop.example:0', 'https://shop.example:65536',
  'https://shop.example:0443', ' https://shop.example', 'https://shop.example ',
  'https://shop.example\', 'https://shop%2eexample', 'https://商店.example',
  'https://shop.example.', 'https://-bad.example', 'https://bad-.example', 'https://bad..example',
  'https://127.01.0.1', 'https://127.1', 'https://2130706433', 'https://256.0.0.1', 'https://[::1]')
foreach ($value in $rejected) {
  $didReject = $false
  try { $null = & $builder -ServiceOrigin $value -ValidateOnly }
  catch { $didReject = $true }
  if (-not $didReject) { throw ('Unsafe build-time origin was accepted: ' + $value) }
  $checked++
}
$outsideOutput = Join-Path $projectDirectory 'tmp\business-apk-outside-w30'
$didRejectOutput = $false
try { $null = & $builder -OutputDirectory $outsideOutput -ValidateOnly }
catch { $didRejectOutput = $true }
if (-not $didRejectOutput) { throw 'Output was allowed outside the dedicated W30 directory.' }
$checked++
Write-Output ('W30 build parameter checks passed: ' + $checked)
