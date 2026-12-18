param(
  [string]$DesktopJar = 'tmp/w45-voice/a05/onnxruntime-1.22.0.jar',
  [string]$Assets = 'tmp/w45-voice/a05/assets/ocr',
  [string]$Output = 'tmp/w45-voice/a05'
)

$ErrorActionPreference = 'Stop'
$expected = '41bb3b51b6a2e489cd39f538d5a1c74e4333845ab1ccad63e752b6f19ebeee45'
$jar = (Resolve-Path -LiteralPath $DesktopJar).Path
if ((Get-FileHash -LiteralPath $jar -Algorithm SHA256).Hash -ne $expected) {
  throw 'Desktop ONNX Runtime JAR checksum mismatch'
}
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../../..')).Path
$ocrRoot = Join-Path $projectRoot 'native/business-app/ocr'
$classDir = (New-Item -ItemType Directory -Force -Path (Join-Path $Output 'classes')).FullName
$fixtures = Join-Path $Output 'fixtures'
$sources = @(
  (Join-Path $ocrRoot 'src/cn/yunjiuzhang/billing/PhotoTextBoxes.java'),
  (Join-Path $ocrRoot 'src/cn/yunjiuzhang/billing/PhotoOcr.java'),
  (Join-Path $ocrRoot 'test/PhotoOcrDesktopTest.java')
)
& javac --release 8 -Xlint:-options -encoding UTF-8 -cp $jar -d $classDir @sources
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& java '-Djava.awt.headless=true' '-Xmx128m' -cp "$classDir;$jar" cn.yunjiuzhang.billing.PhotoOcrDesktopTest $Assets $fixtures
exit $LASTEXITCODE
