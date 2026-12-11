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
# A shortcut's icon must be an .ico, .exe or .dll -- Windows silently ignores
# a .png and falls back to the generic pythonw icon.
$ico = Join-Path $PSScriptRoot 'rewrite_buddy.ico'
$exe = Join-Path $PSScriptRoot 'dist\RewriteBuddy.exe'
if     (Test-Path $ico) { $link.IconLocation = $ico }
elseif (Test-Path $exe) { $link.IconLocation = "$exe,0" }
$link.Description      = 'Rewrite Buddy - system-wide AI rewriting'
$link.Save()

"Added: $linkPath"
"Rewrite Buddy will now start when you sign in."
"Undo with:  .\add_to_startup.ps1 -Remove"
