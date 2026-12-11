# Creates (or removes, with -Remove) a Startup shortcut so Rewrite Buddy
# launches when you sign in.
param([switch]$Remove)

$startup  = [Environment]::GetFolderPath('Startup')
$linkPath = Join-Path $startup 'Rewrite Buddy.lnk'

if ($Remove) {
    if (Test-Path $linkPath) { Remove-Item $linkPath; "Removed: $linkPath" }
    else { "Nothing to remove." }
    return
}

$script  = Join-Path $PSScriptRoot 'rewrite_buddy.py'
if (-not (Test-Path $script)) { throw "rewrite_buddy.py not found next to this script." }

$pythonw = (Get-Command pythonw -ErrorAction SilentlyContinue).Source
if (-not $pythonw) { throw "pythonw.exe not found on PATH. Install Python, or edit this script." }

$shell = New-Object -ComObject WScript.Shell
$link  = $shell.CreateShortcut($linkPath)
$link.TargetPath       = $pythonw
$link.Arguments        = "`"$script`""
$link.WorkingDirectory = $PSScriptRoot
$link.IconLocation     = Join-Path (Split-Path $PSScriptRoot -Parent) 'icons\icon128.png'
$link.Description      = 'Rewrite Buddy - system-wide AI rewriting'
$link.Save()

"Added: $linkPath"
"Rewrite Buddy will now start when you sign in."
"Undo with:  .\add_to_startup.ps1 -Remove"
