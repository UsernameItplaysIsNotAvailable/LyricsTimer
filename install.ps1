& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    if ($env:OS -ne 'Windows_NT' -or $PSVersionTable.PSVersion -lt [version]'5.1') {
        throw 'LyricsTimer requires PowerShell 5.1 or later on Windows.'
    }
    $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this command in a regular PowerShell window under the account you use for Spotify.'
    }

    $processor = $env:PROCESSOR_ARCHITEW6432
    if (!$processor) { $processor = $env:PROCESSOR_ARCHITECTURE }
    $spicetifyArch = @{ AMD64 = 'x64'; ARM64 = 'arm64'; x86 = 'x32' }[$processor]
    $nodeArch = @{ AMD64 = 'x64'; ARM64 = 'arm64'; x86 = 'x86' }[$processor]
    if (!$spicetifyArch) { throw "Unsupported Windows architecture: $processor" }

    $tempRoot = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
    $work = Join-Path $tempRoot ('LyricsTimer-' + [guid]::NewGuid().ToString('N'))
    New-Item -Path $work -ItemType Directory | Out-Null
    try {
        Write-Host 'Downloading LyricsTimer from GitHub...'
        $sourceZip = Join-Path $work 'LyricsTimer.zip'
        $sourceDir = Join-Path $work 'source'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/UsernameItplaysIsNotAvailable/LyricsTimer/archive/refs/heads/main.zip' -OutFile $sourceZip
        Expand-Archive -LiteralPath $sourceZip -DestinationPath $sourceDir
        $installer = Join-Path $sourceDir 'LyricsTimer-main\install.mjs'
        if (!(Test-Path -LiteralPath $installer -PathType Leaf)) {
            throw 'The downloaded LyricsTimer archive is missing install.mjs.'
        }

        $spicetify = (Get-Command spicetify.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (!$spicetify) {
            $spicetifyDir = Join-Path $env:LOCALAPPDATA 'spicetify'
            $spicetify = Join-Path $spicetifyDir 'spicetify.exe'
            if (!(Test-Path -LiteralPath $spicetify -PathType Leaf)) {
                Write-Host 'Installing Spicetify...'
                $release = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/spicetify/cli/releases/latest'
                $version = $release.tag_name.TrimStart('v')
                $asset = $release.assets | Where-Object name -eq "spicetify-$version-windows-$spicetifyArch.zip" | Select-Object -First 1
                if (!$asset) { throw 'The latest Spicetify release has no Windows archive for this architecture.' }
                $spicetifyZip = Join-Path $work 'spicetify.zip'
                Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $spicetifyZip
                Expand-Archive -LiteralPath $spicetifyZip -DestinationPath $spicetifyDir -Force
                if (!(Test-Path -LiteralPath $spicetify -PathType Leaf)) {
                    throw 'The downloaded Spicetify archive is missing spicetify.exe.'
                }
            }
            $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
            if (($userPath -split ';') -notcontains $spicetifyDir) {
                $updatedPath = (@($userPath, $spicetifyDir) | Where-Object { $_ }) -join ';'
                [Environment]::SetEnvironmentVariable('Path', $updatedPath, 'User')
            }
            $env:Path = "$spicetifyDir;$env:Path"
        }

        # A path query initializes a new Spicetify config and lets it detect the client.
        & $spicetify path -a lyrics-plus | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw 'Spicetify could not find Spotify or Lyrics Plus. Open Spotify desktop, sign in, close Spotify, then retry.'
        }
        $spotifyPath = & $spicetify config spotify_path
        $prefsPath = & $spicetify config prefs_path
        if ($spotifyPath -like '*SpotifyAB.SpotifyMusic*' -or $prefsPath -like '*SpotifyAB.SpotifyMusic*') {
            throw 'LyricsTimer needs the Spotify desktop client from spotify.com/download/windows/.'
        }

        $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        $nodeVersion = if ($node) { & $node --version }
        if ([string]$nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 20) {
            $runtime = Join-Path $env:LOCALAPPDATA 'LyricsPlusTimer\runtime'
            $node = Join-Path $runtime 'node.exe'
            if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
                Write-Host 'Installing the Node.js runtime for the LyricsTimer file helper...'
                $releases = Invoke-RestMethod -UseBasicParsing -Uri 'https://nodejs.org/dist/index.json'
                $lts = $releases | Where-Object { $_.lts -and $_.files -contains "win-$nodeArch-zip" } | Select-Object -First 1
                if (!$lts -or [version]$lts.version.Substring(1) -lt [version]'20.0') {
                    throw 'No compatible Node.js LTS download was found. Install Node.js 20 or later and run this command again.'
                }
                $nodeBuild = "node-$($lts.version)-win-$nodeArch"
                $nodeZip = Join-Path $work 'node.zip'
                Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$($lts.version)/$nodeBuild.zip" -OutFile $nodeZip
                Expand-Archive -LiteralPath $nodeZip -DestinationPath $work
                New-Item -Path $runtime -ItemType Directory -Force | Out-Null
                Copy-Item -LiteralPath (Join-Path $work "$nodeBuild\node.exe") -Destination $node -Force
            }
        }

        & $node $installer --check
        if ($LASTEXITCODE -ne 0) { throw 'This copy of Lyrics Plus did not pass the LyricsTimer compatibility check.' }

        # Stock Spotify and an updated client can both contain unpatched .spa files.
        if (Get-ChildItem -LiteralPath (Join-Path $spotifyPath 'Apps') -Filter '*.spa' -File | Select-Object -First 1) {
            & $spicetify backup apply -n
            if ($LASTEXITCODE -ne 0) { throw 'Spicetify could not back up and apply changes to Spotify.' }
        }

        & $node $installer
        if ($LASTEXITCODE -ne 0) { throw 'LyricsTimer installation failed.' }
        Write-Host 'Open Spotify and choose Lyrics Plus in the sidebar.'
    } finally {
        if ((Split-Path -Parent $work).TrimEnd('\') -eq $tempRoot.TrimEnd('\')) {
            Remove-Item -LiteralPath $work -Recurse -Force
        }
    }
}
