# Build the kiosk APK with the local Android SDK (no Gradle).
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Sdk = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { 'D:\tmp\android-sdk' }
$BuildTools = Join-Path $Sdk 'build-tools\34.0.0'
$AndroidJar = Join-Path $Sdk 'platforms\android-34\android.jar'
$Out = Join-Path $Root 'build'
$JavaHome = 'C:\Program Files\Microsoft\jdk-21.0.12.8-hotspot'

if (-not (Test-Path $AndroidJar)) { throw "Missing $AndroidJar" }
if (-not (Test-Path (Join-Path $BuildTools 'aapt2.exe'))) { throw "Missing build-tools 34.0.0" }

if (Test-Path $Out) { Remove-Item $Out -Recurse -Force }
New-Item -ItemType Directory -Path $Out | Out-Null
New-Item -ItemType Directory -Path (Join-Path $Out 'classes') | Out-Null
New-Item -ItemType Directory -Path (Join-Path $Out 'flat') | Out-Null

$env:JAVA_HOME = $JavaHome
$env:PATH = "$JavaHome\bin;$BuildTools;" + $env:PATH

& aapt2 compile --dir (Join-Path $Root 'src\main\res') -o (Join-Path $Out 'flat')
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

$flats = Get-ChildItem (Join-Path $Out 'flat') -Filter *.flat | ForEach-Object { $_.FullName }
$unsigned = Join-Path $Out 'kiosk-unsigned.apk'
& aapt2 link -o $unsigned -I $AndroidJar --manifest (Join-Path $Root 'src\main\AndroidManifest.xml') --min-sdk-version 24 --target-sdk-version 34 --auto-add-overlay $flats
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

$sources = Get-ChildItem (Join-Path $Root 'src\main\java') -Recurse -Filter *.java | ForEach-Object { $_.FullName }
& javac --release 8 -classpath $AndroidJar -d (Join-Path $Out 'classes') $sources
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

$r8 = Join-Path $Sdk 'r8-8.5.35.jar'
if (-not (Test-Path $r8)) { throw "Missing $r8" }
$classFiles = Get-ChildItem (Join-Path $Out 'classes') -Recurse -Filter *.class | ForEach-Object { $_.FullName }
& java -cp $r8 com.android.tools.r8.D8 --lib $AndroidJar --min-api 24 --output (Join-Path $Out 'classes') $classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

$unaligned = Join-Path $Out 'kiosk-unaligned.apk'
Copy-Item $unsigned $unaligned -Force
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($unaligned, 'Update')
try {
    $entry = $zip.CreateEntry('classes.dex', [System.IO.Compression.CompressionLevel]::NoCompression)
    $stream = $entry.Open()
    try {
        $dex = [System.IO.File]::ReadAllBytes((Join-Path $Out 'classes\classes.dex'))
        $stream.Write($dex, 0, $dex.Length)
    } finally { $stream.Dispose() }
} finally { $zip.Dispose() }

$aligned = Join-Path $Out 'kiosk-aligned.apk'
& zipalign -p -f 4 $unaligned $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

$keystore = Join-Path $Root 'debug.keystore'
if (-not (Test-Path $keystore)) {
    & keytool -genkeypair -keystore $keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname 'CN=Android Debug,O=Android,C=US'
    if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

$apk = Join-Path $Out 'boardfarm-kiosk.apk'
Copy-Item $aligned $apk -Force
& apksigner sign --ks $keystore --ks-pass pass:android --key-pass pass:android --ks-key-alias androiddebugkey $apk
if ($LASTEXITCODE -ne 0) { throw 'apksigner failed' }
Write-Host "APK $apk"
