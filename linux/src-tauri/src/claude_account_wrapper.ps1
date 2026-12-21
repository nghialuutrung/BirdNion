$global:BirdNionClaudeRoot = $PSScriptRoot
function global:claude {
    $binary = Get-Command claude.exe, claude.ps1 -CommandType Application, ExternalScript -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $binary) { throw 'Claude Code is not on PATH (claude.exe or the npm claude.ps1 shim).' }
    $previous = $env:CLAUDE_CONFIG_DIR
    try {
        $env:CLAUDE_CONFIG_DIR = $null
        $activeFile = Join-Path $global:BirdNionClaudeRoot 'active'
        if (Test-Path -LiteralPath $activeFile) {
            $id = Get-Content -LiteralPath $activeFile -Raw -ErrorAction Stop
            if ($id -cne 'system') {
                if ($id -cnotmatch '\A[0-9a-f]{32}\z') { throw 'Invalid BirdNion Claude account.' }
                $profile = Get-Item -LiteralPath (Join-Path $global:BirdNionClaudeRoot "accounts/$id") -ErrorAction Stop
                if (-not $profile.PSIsContainer -or ($profile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw 'Invalid BirdNion Claude profile directory.'
                }
                $env:CLAUDE_CONFIG_DIR = $profile.FullName
            }
        }
        $print = $resume = $explicit = $false
        foreach ($arg in $args) {
            if ($arg -ceq '--') { break }
            if ($arg -cin '-p', '--print') { $print = $true }
            if ($arg -cin '-r', '-c', '--resume', '--continue' -or $arg -clike '--resume=*') { $resume = $true }
            if ($arg -ceq '--allow-account-switch') { $explicit = $true }
        }
        $flag = Join-Path $global:BirdNionClaudeRoot 'allow-resume'
        if ($print -and $resume -and -not $explicit -and (Test-Path -LiteralPath $flag) -and
            (Get-Content -LiteralPath $flag -Raw -ErrorAction Stop) -ceq '1') {
            $args = @('--allow-account-switch') + $args
        }
        & $binary @args
    } finally {
        $env:CLAUDE_CONFIG_DIR = $previous
    }
}
