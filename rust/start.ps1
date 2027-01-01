#!/usr/bin/env pwsh
#Requires -Version 5.1
<#
.SYNOPSIS
  Install dependencies and launch cdr-view (UI).

.DESCRIPTION
  Checks for the Rust toolchain, installs it via rustup if missing,
  builds the workspace, and opens the CorelDRAW inspector UI.

.PARAMETER Release
  Build and run the release profile.

.PARAMETER Sample
  Optional path to a .cdr file opened on startup.
  Default: samples\test.cdr when present.

.PARAMETER SkipBuild
  Skip cargo build if the binary already exists.

.PARAMETER NoSample
  Do not auto-open samples\test.cdr.

.EXAMPLE
  .\start.ps1

.EXAMPLE
  .\start.ps1 -Sample samples\test.cdr

.EXAMPLE
  .\start.ps1 -Release
#>

[CmdletBinding()]
param(
    [switch]$Release,
    [string]$Sample = "",
    [switch]$SkipBuild,
    [switch]$NoSample
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$Root = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Root)) {
    $Root = (Get-Location).Path
}
Set-Location -LiteralPath $Root
$RepoRoot = Split-Path -Parent $Root

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "    $Message" -ForegroundColor Green
}

function Write-WarnLine {
    param([string]$Message)
    Write-Host "    $Message" -ForegroundColor Yellow
}

function Test-Cmd {
    param([string]$Name)
    return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
}

function Ensure-Rust {
    if (Test-Cmd "cargo") {
        $ver = & rustc --version
        Write-Ok "Rust found: $ver"
        return
    }

    Write-Step "Rust not found - installing rustup (stable)"
    Write-WarnLine "Internet required. You may need to reopen the terminal afterwards."

    $rustupInit = Join-Path $env:TEMP "rustup-init.exe"
    $url = "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe"

    try {
        Invoke-WebRequest -Uri $url -OutFile $rustupInit -UseBasicParsing
    }
    catch {
        throw "Failed to download rustup-init.exe. Install Rust manually from https://rustup.rs/ . Details: $_"
    }

    & $rustupInit -y --default-toolchain stable --profile minimal
    if ($LASTEXITCODE -ne 0) {
        throw "rustup-init failed with exit code $LASTEXITCODE"
    }

    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE ".cargo" }
    $cargoBin = Join-Path $cargoHome "bin"
    if ($env:PATH -notlike "*${cargoBin}*") {
        $env:PATH = $cargoBin + ";" + $env:PATH
    }

    if (-not (Test-Cmd "cargo")) {
        throw "cargo is still not in PATH. Close this terminal, open a new one, then run start.ps1 again."
    }

    $ver = & rustc --version
    Write-Ok "Rust installed: $ver"
}

function Ensure-MsvcHint {
    if (-not (Test-Cmd "link")) {
        Write-WarnLine "MSVC linker (link.exe) not found in PATH."
        Write-WarnLine "If the build fails, install Visual Studio Build Tools with C++ workload:"
        Write-WarnLine "https://visualstudio.microsoft.com/visual-cpp-build-tools/"
    }
}

function Invoke-CargoBuild {
    param([switch]$ReleaseBuild)

    $profileName = if ($ReleaseBuild) { "release" } else { "dev" }
    $binName = "cdr-view.exe"
    $targetDir = if ($ReleaseBuild) {
        Join-Path $Root "target\release\$binName"
    }
    else {
        Join-Path $Root "target\debug\$binName"
    }

    if ($SkipBuild -and (Test-Path -LiteralPath $targetDir)) {
        Write-Ok "Skip build (-SkipBuild): $targetDir"
        return $targetDir
    }

    Write-Step "Building workspace ($profileName) - first run may take several minutes"
    $cargoArgs = @("build", "-p", "cdr-view")
    if ($ReleaseBuild) {
        $cargoArgs += "--release"
    }

    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) {
        throw "cargo build failed with exit code $LASTEXITCODE"
    }

    if (-not (Test-Path -LiteralPath $targetDir)) {
        throw "Binary not found: $targetDir"
    }

    Write-Ok "Built: $targetDir"
    return $targetDir
}

function Resolve-SamplePath {
    param(
        [string]$SamplePath,
        [switch]$DisableDefault
    )

    if ($DisableDefault -and [string]::IsNullOrWhiteSpace($SamplePath)) {
        return $null
    }

    if ([string]::IsNullOrWhiteSpace($SamplePath)) {
        $default = Join-Path $RepoRoot "samples\test.cdr"
        if (Test-Path -LiteralPath $default) {
            return (Resolve-Path -LiteralPath $default).Path
        }
        return $null
    }

    if (Test-Path -LiteralPath $SamplePath) {
        return (Resolve-Path -LiteralPath $SamplePath).Path
    }

    $candidate = Join-Path $RepoRoot $SamplePath
    if (Test-Path -LiteralPath $candidate) {
        return (Resolve-Path -LiteralPath $candidate).Path
    }

    throw "File not found: $SamplePath"
}

Write-Host "cdr-rs quick start" -ForegroundColor White
Write-Host "Root: $Root"

Write-Step "Checking dependencies"
Ensure-Rust
Ensure-MsvcHint

Write-Step "Checking cargo"
& cargo metadata --no-deps --format-version 1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "cargo metadata failed"
}
Write-Ok "Cargo OK"

$exe = Invoke-CargoBuild -ReleaseBuild:$Release
$samplePath = Resolve-SamplePath -SamplePath $Sample -DisableDefault:$NoSample

Write-Step "Launching UI (cdr-view)"
if ($samplePath) {
    Write-Ok "Opening: $samplePath"
    Start-Process -FilePath $exe -ArgumentList @($samplePath) -WorkingDirectory $Root
}
else {
    Write-Ok "No sample selected - use Open in the UI"
    Start-Process -FilePath $exe -WorkingDirectory $Root
}

Write-Host ""
Write-Host "Done. The UI should open in a separate window." -ForegroundColor Green
Write-Host "CLI: cargo run -p cdr -- info samples\test.cdr"
Write-Host "Lab: cargo run -p cdr-lab -- learn samples\"
Write-Host "UI : cargo run -p cdr-view -- samples\test.cdr"
