#!/usr/bin/env pwsh
# Inspired by https://deno.land/x/install@v0.1.4/install.ps1
# TODO(everyone): Keep this script simple and easily auditable.

# Examples:
# iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
# $levainVersion="1.1.6"; iwr "https://github.com/jmoalves/levain/releases/download/v$levainVersion/install.ps1" -UseBasicParsing | iex
# $levainBundle="true"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
# $levainHome="C:\dev-env"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
# $levainUrlBase="https://mirror.example.org/github-proxy/jmoalves/levain"; iwr "$levainUrlBase/releases/latest/download/install.ps1" -UseBasicParsing | iex
# $levainRepo="https://git.example.org/team/levain-pkgs.git"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing | iex
# $levainProxy="http://proxy.example.org:8080"; iwr https://github.com/jmoalves/levain/releases/latest/download/install.ps1 -UseBasicParsing -Proxy $levainProxy -ProxyUseDefaultCredentials | iex

### Parameters (all optional)
# $levainHome - Custom installation directory (defaults to existing levain.config.json, $env:levainHome, or $HOME\levain)
# $levainVersion - Pin a specific Levain release version (e.g. "1.1.6" or "v1.1.6")
# $levainHeadless - Non-interactive install ("true"/"1"/"yes")
# $levainBundle - "true" to install deno.exe + levain.bundle.js instead of levain.exe ("false" switches back to compiled; when unset, preserves an existing bundle installation)
# $levainUrlBase - Mirror / proxy base URL for Levain release archives
# $levainRepo - Recipe repository URL to add (defaults to jmoalves/levain-pkgs only on fresh installs without existing configured repos)
# $levainRepository - GitHub owner/repo slug (defaults to $env:LEVAIN_REPOSITORY, $env:REPOSITORY, or "jmoalves/levain")
# $levainProxy - HTTP proxy URL used for downloading Levain archives (e.g. "http://proxy.example.org:8080")
# $levainProxyUseDefaultCredentials - Default true when $levainProxy is set; set to "false" to disable

& {
  $ErrorActionPreference = 'Stop'

  function Get-OptionalInput([string]$Name) {
    $val = Get-Variable -Name $Name -ValueOnly -ErrorAction SilentlyContinue
    if ($null -eq $val) { return $null }
    if ($val -is [string]) {
      $trimmed = $val.Trim()
      if (-not $trimmed) { return $null }
      return $trimmed
    }
    return $val
  }

  $explicitLevainHome = Get-OptionalInput 'levainHome'
  if ($explicitLevainHome -is [string] -and $explicitLevainHome -notmatch '^[A-Za-z]:[\\/]?$') {
    # Strip trailing slash so paths with spaces (e.g. from tab completion) never escape quotes in Win32 argv parsing
    $explicitLevainHome = $explicitLevainHome.TrimEnd('\', '/')
  }
  $explicitLevainRepo = Get-OptionalInput 'levainRepo'
  $rawVersion = Get-OptionalInput 'levainVersion'
  $rawHeadless = Get-OptionalInput 'levainHeadless'
  $rawBundle = Get-OptionalInput 'levainBundle'
  $effectiveProxy = Get-OptionalInput 'levainProxy'
  $rawProxyUseDefaultCredentials = Get-OptionalInput 'levainProxyUseDefaultCredentials'

  $effectiveVersion = $null
  if ($null -ne $rawVersion) {
    $effectiveVersion = ([string]$rawVersion).Trim() -replace '^[vV]', ''
    if ($effectiveVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
      throw "Invalid `$levainVersion value '$rawVersion'. Expected major.minor.patch (for example '1.1.6')."
    }
  }

  $effectiveRepository = Get-OptionalInput 'levainRepository'
  if (-not $effectiveRepository) {
    $effectiveRepository = if ($env:LEVAIN_REPOSITORY -and $env:LEVAIN_REPOSITORY.Trim()) {
      $env:LEVAIN_REPOSITORY.Trim()
    } elseif ($env:REPOSITORY -and $env:REPOSITORY.Trim()) {
      $env:REPOSITORY.Trim()
    } else {
      "jmoalves/levain"
    }
  }
  $repoParts = ([string]$effectiveRepository).Split('/')
  if (
    ([string]$effectiveRepository) -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' -or
    $repoParts.Count -ne 2 -or
    $repoParts[0] -eq '.' -or $repoParts[0] -eq '..' -or
    $repoParts[1] -eq '.' -or $repoParts[1] -eq '..'
  ) {
    throw "Invalid Levain repository slug '$effectiveRepository'. Expected 'owner/repo'."
  }

  $effectiveUrlBase = Get-OptionalInput 'levainUrlBase'
  if (-not $effectiveUrlBase) {
    $effectiveUrlBase = "https://github.com/$effectiveRepository"
  }
  $effectiveUrlBase = ([string]$effectiveUrlBase).TrimEnd('/')
  $warnPlainHttp = ($effectiveUrlBase -match '^http://') -and ($effectiveUrlBase -notmatch '^http://(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(/|$)')

  # Resolve user home matching Levain HomePaths.homedir() precedence
  $userHome = if ($env:HOME -and $env:HOME.Trim()) {
    $env:HOME.Trim()
  } elseif ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
    $env:USERPROFILE.Trim()
  } elseif ($env:HOMEDRIVE -and $env:HOMEPATH) {
    Join-Path $env:HOMEDRIVE $env:HOMEPATH
  } else {
    $HOME
  }

  # Inspect existing configuration so upgrades preserve levainHome, repos, and bundle variant
  $primaryConfigFile = Join-Path $userHome "levain.config.json"
  $legacyCandidateHome = if ($explicitLevainHome) {
    $explicitLevainHome
  } elseif ($env:levainHome -and $env:levainHome.Trim()) {
    $env:levainHome.Trim()
  } else {
    Join-Path $userHome "levain"
  }
  $legacyConfigFile = Join-Path (Join-Path $legacyCandidateHome ".levain") "config.json"

  $existingConfigFile = if (Test-Path -LiteralPath $primaryConfigFile -PathType Leaf) {
    $primaryConfigFile
  } elseif (Test-Path -LiteralPath $legacyConfigFile -PathType Leaf) {
    $legacyConfigFile
  } else {
    $null
  }

  $existingConfig = $null
  if ($existingConfigFile) {
    try {
      $rawConfigText = Get-Content -LiteralPath $existingConfigFile -Raw -Encoding UTF8
      if ($rawConfigText -and $rawConfigText.Trim()) {
        $existingConfig = $rawConfigText | ConvertFrom-Json
      }
    } catch {
      throw "Could not parse existing Levain configuration at ${existingConfigFile}: $($_.Exception.Message). Fix or remove the file before upgrading."
    }
  }

  $existingLevainHome = $null
  $existingRepos = @()
  if ($null -ne $existingConfig) {
    $homeProp = $existingConfig.PSObject.Properties['levainHome']
    if ($null -ne $homeProp -and $homeProp.Value -is [string] -and $homeProp.Value.Trim()) {
      $existingLevainHome = $homeProp.Value.Trim()
    }
    $reposProp = $existingConfig.PSObject.Properties['repos']
    if ($null -ne $reposProp -and $null -ne $reposProp.Value) {
      $existingRepos = @($reposProp.Value | Where-Object { $_ -is [string] -and $_.Trim() })
    }
  }

  $preservedHome = $false
  if ($explicitLevainHome) {
    $displayHome = $explicitLevainHome
  } elseif ($existingLevainHome) {
    $displayHome = $existingLevainHome
    $preservedHome = $true
  } elseif ($env:levainHome -and $env:levainHome.Trim()) {
    $displayHome = $env:levainHome.Trim()
  } else {
    $displayHome = Join-Path $userHome "levain"
  }

  $preservedRepos = $false
  if ($explicitLevainRepo) {
    $addRepoArg = $explicitLevainRepo
  } elseif ($existingRepos.Count -gt 0) {
    $addRepoArg = $null
    $preservedRepos = $true
  } else {
    $addRepoArg = "https://github.com/$effectiveRepository-pkgs.git"
  }

  $preservedBundle = $false
  if ($null -ne $rawBundle) {
    if (($rawBundle -is [bool] -and $rawBundle) -or ($rawBundle -is [int] -and $rawBundle -eq 1) -or ($rawBundle -is [string] -and $rawBundle -match '^(true|1|yes)$')) {
      $isBundle = $true
    } elseif (($rawBundle -is [bool] -and -not $rawBundle) -or ($rawBundle -is [int] -and $rawBundle -eq 0) -or ($rawBundle -is [string] -and $rawBundle -match '^(false|0|no)$')) {
      $isBundle = $false
    } else {
      throw "Invalid `$levainBundle value '$rawBundle'. Use 'true' or 'false' (or leave unset to preserve an existing bundle installation)."
    }
  } else {
    $existingLevainDir = Join-Path $displayHome "levain"
    $hasExistingBundle = (Test-Path -LiteralPath (Join-Path $existingLevainDir "build\levain.bundle.js") -PathType Leaf) -and
      (-not (Test-Path -LiteralPath (Join-Path $existingLevainDir "build\levain.exe") -PathType Leaf))
    $isBundle = $hasExistingBundle
    $preservedBundle = $hasExistingBundle
  }

  # GitHub requires TLS 1.2
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $TempLevain = Join-Path $Env:Temp "levain-install-$(New-Guid)"

  #######################################################
  # Preparation
  #

  $LevainAssetName = if ($isBundle) {
    "levain-bundle-windows-x86_64.zip"
  } else {
    "levain-windows-x86_64.zip"
  }

  $LevainUri = if ($effectiveVersion) {
    "${effectiveUrlBase}/releases/download/v${effectiveVersion}/${LevainAssetName}"
  } else {
    "${effectiveUrlBase}/releases/latest/download/${LevainAssetName}"
  }
  $LevainUriSHA256 = "$LevainUri.sha256"

  $TempLevainZip = "$TempLevain\$LevainAssetName"
  $TempLevainSHA256 = "$TempLevain\$LevainAssetName.sha256"
  $TempLevainDir = "$TempLevain\levain"

  if (!(Test-Path -LiteralPath $TempLevain)) {
    New-Item $TempLevain -ItemType Directory | Out-Null
  }

  $installExitCode = 0
  $isHeadless = ($rawHeadless -eq $true) -or ($rawHeadless -is [string] -and $rawHeadless -match '^(true|1|yes)$')
  try {
    if (Test-Path -LiteralPath $TempLevainZip) {
      Remove-Item -LiteralPath $TempLevainZip -Force
    }

    if (-not $isHeadless) {
      Clear-Host
    }

    $variantLabel = if ($isBundle) { " (bundle)" } else { "" }
    if ($effectiveVersion) {
      Write-Output "=== Installing Levain $effectiveVersion$variantLabel at $displayHome"
    } else {
      Write-Output "=== Installing latest Levain release$variantLabel at $displayHome"
    }
    if ($warnPlainHttp) {
      Write-Warning "Downloading Levain over unencrypted HTTP ($effectiveUrlBase). Prefer HTTPS so checksum and archive cannot be tampered with in transit."
    }
    if ($preservedHome) {
      Write-Output "Preserving existing levainHome from $existingConfigFile ($displayHome)"
    }
    if ($preservedRepos) {
      Write-Output "Preserving existing repositories from ${existingConfigFile}: $($existingRepos -join ', ')"
    }
    if ($preservedBundle) {
      Write-Output "Preserving existing bundle installation (set `$levainBundle=`"false`" to switch back to levain.exe)"
    }

    #######################################################
    # Download
    #

    Write-Output ""
    Write-Output ""
    Write-Output ""
    Write-Output ""

    $iwrParams = @{ UseBasicParsing = $true }
    if ($effectiveProxy) {
      $iwrParams.Proxy = $effectiveProxy
      $useDefaultCreds = -not (($rawProxyUseDefaultCredentials -eq $false) -or ($rawProxyUseDefaultCredentials -is [string] -and $rawProxyUseDefaultCredentials -match '^(false|0|no)$'))
      if ($useDefaultCreds) {
        $iwrParams.ProxyUseDefaultCredentials = $true
      }
    }

    Write-Output "Downloading Levain SHA256 from $LevainUriSHA256"
    Invoke-WebRequest $LevainUriSHA256 -OutFile $TempLevainSHA256 @iwrParams

    Write-Output "Downloading Levain from $LevainUri"
    Invoke-WebRequest $LevainUri -OutFile $TempLevainZip @iwrParams

    $rawShaLine = [string](Get-Content -LiteralPath $TempLevainSHA256 -TotalCount 1)
    $expectedHash = (($rawShaLine -replace '^\uFEFF', '').Trim() -split '\s+')[0].ToUpperInvariant()
    if ($expectedHash -notmatch '^[0-9A-F]{64}$') {
      Write-Output ""
      throw "DOWNLOAD FAILED - Invalid SHA-256 checksum format from $LevainUriSHA256"
    }
    $actualHash = (Get-FileHash -LiteralPath $TempLevainZip -Algorithm SHA256).Hash.ToUpperInvariant().Trim()

    if ($actualHash -ne $expectedHash) {
      Write-Output ""
      throw "DOWNLOAD FAILED - Wrong checksum for $LevainUri (expected $expectedHash, got $actualHash). Check your network, proxy (`$levainProxy), or mirror (`$levainUrlBase)."
    }

    #######################################################
    # Extract
    #

    if (Test-Path -LiteralPath $TempLevainDir) {
      Remove-Item -LiteralPath $TempLevainDir -Recurse -Force
    }

    Write-Output ""
    Write-Output "Extracting Levain from $TempLevainZip to $TempLevainDir"
    if (Get-Command Expand-Archive -ErrorAction SilentlyContinue) {
      Expand-Archive -LiteralPath $TempLevainZip -DestinationPath $TempLevainDir -Force
    } else {
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($TempLevainZip, $TempLevainDir)
    }

    #######################################################
    # Levain install
    #

    Write-Output ""
    Write-Output ""
    $levainInstallArgs = @()
    if ($addRepoArg) {
      $levainInstallArgs += @("--addRepo", "$addRepoArg")
    }
    if ($explicitLevainHome) {
      $levainInstallArgs += @("--levainHome", "$explicitLevainHome")
    }
    $levainInstallArgs += "--skip-levain-updates"
    if ($isHeadless) {
      $levainInstallArgs += "--skip-auto-clean"
    }
    $levainInstallArgs += @("install", "--force", "levain")

    $extractedBuildDir = Join-Path $TempLevainDir "build"
    $extractedExe = Join-Path $extractedBuildDir "levain.exe"
    $extractedDeno = Join-Path $extractedBuildDir "deno.exe"
    $extractedBundle = Join-Path $extractedBuildDir "levain.bundle.js"
    $extractedPs1 = Join-Path $TempLevainDir "levain.ps1"

    # Prefer direct binary invocation for v1 releases to avoid cmd.exe metacharacter interpretation
    if ((Test-Path -LiteralPath $extractedPs1 -PathType Leaf) -and (Test-Path -LiteralPath $extractedExe -PathType Leaf)) {
      $prevNoUpdate = $env:DENO_NO_UPDATE_CHECK
      $prevNoColor = $env:NO_COLOR
      $prevDenoDir = $env:DENO_DIR
      try {
        $env:DENO_NO_UPDATE_CHECK = "true"
        $env:NO_COLOR = "true"
        $env:DENO_DIR = $extractedBuildDir
        & $extractedExe @levainInstallArgs
        $installExitCode = $LASTEXITCODE
      } finally {
        if ($null -eq $prevNoUpdate) { Remove-Item Env:DENO_NO_UPDATE_CHECK -ErrorAction SilentlyContinue } else { $env:DENO_NO_UPDATE_CHECK = $prevNoUpdate }
        if ($null -eq $prevNoColor) { Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue } else { $env:NO_COLOR = $prevNoColor }
        if ($null -eq $prevDenoDir) { Remove-Item Env:DENO_DIR -ErrorAction SilentlyContinue } else { $env:DENO_DIR = $prevDenoDir }
      }
    } elseif ((Test-Path -LiteralPath $extractedPs1 -PathType Leaf) -and (Test-Path -LiteralPath $extractedDeno -PathType Leaf) -and (Test-Path -LiteralPath $extractedBundle -PathType Leaf)) {
      $prevNoUpdate = $env:DENO_NO_UPDATE_CHECK
      $prevNoColor = $env:NO_COLOR
      try {
        $env:DENO_NO_UPDATE_CHECK = "true"
        $env:NO_COLOR = "true"
        & $extractedDeno run --no-check --cached-only --allow-all $extractedBundle @levainInstallArgs
        $installExitCode = $LASTEXITCODE
      } finally {
        if ($null -eq $prevNoUpdate) { Remove-Item Env:DENO_NO_UPDATE_CHECK -ErrorAction SilentlyContinue } else { $env:DENO_NO_UPDATE_CHECK = $prevNoUpdate }
        if ($null -eq $prevNoColor) { Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue } else { $env:NO_COLOR = $prevNoColor }
      }
    } else {
      foreach ($argValue in @($addRepoArg, $explicitLevainHome)) {
        if ($argValue -and ($argValue -match '[\r\n\0"%&|<>^]')) {
          throw "Unsafe character for cmd.exe launcher in installer argument: $argValue"
        }
      }
      & "$TempLevainDir\levain.cmd" @levainInstallArgs
      $installExitCode = $LASTEXITCODE
    }
  } finally {
    #######################################################
    # Cleanup
    #

    if (Test-Path -LiteralPath $TempLevain) {
      Write-Output ""
      Write-Output ""
      Write-Output "Removing $TempLevain"
      try {
        Remove-Item -LiteralPath $TempLevain -Recurse -Force
      } catch {
        Write-Warning "Could not fully remove temporary directory ${TempLevain} (safe to delete manually): $($_.Exception.Message)"
      }
    }
  }

  if ($installExitCode -ne 0) {
    $bundleHint = if (-not $isBundle) {
      ' If endpoint security or Windows Defender blocked levain.exe, retry with $levainBundle="true".'
    } else {
      ""
    }
    throw "Levain installation failed with exit code ${installExitCode}.${bundleHint}"
  }

  Write-Output ""
  Write-Output "=== Levain installed at $displayHome. Open a new terminal and run 'levain --help'."
  if (-not $isHeadless) {
    try {
      $execPolicy = (Get-ExecutionPolicy).ToString()
      if ($execPolicy -eq "Restricted") {
        Write-Output "Note: PowerShell ExecutionPolicy is 'Restricted'. Run 'Set-ExecutionPolicy RemoteSigned -Scope CurrentUser' once to use 'levain' directly in PowerShell (or run 'levain.cmd')."
      } elseif ($execPolicy -eq "AllSigned") {
        Write-Output "Note: PowerShell ExecutionPolicy is 'AllSigned'. Invoke 'levain.cmd' in PowerShell or use cmd.exe / Git Bash."
      }
    } catch {
      # Ignore if Get-ExecutionPolicy is unavailable on non-Windows PowerShell hosts
    }
  }
}
