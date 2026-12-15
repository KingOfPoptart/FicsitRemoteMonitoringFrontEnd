package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// repointScript finds Windows shortcuts (.lnk) in the Start menu (Startup included) and on the desktop that start this
// folder's server.py with Python, and makes them start the program directly with the same options. It prints each one
// it changed. A shortcut it can't save (e.g. one for all users, without admin rights) makes it fail.
const repointScript = `$ErrorActionPreference = 'Stop'
$root = $env:FICSIT_ROOT.TrimEnd('\'); $exe = $env:FICSIT_EXE; $py = Join-Path $root 'server.py'
$dirs = if ($env:FICSIT_SHORTCUT_DIRS) { $env:FICSIT_SHORTCUT_DIRS -split ';' } else {
  @([Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu'),
    [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory')) }
$sh = New-Object -ComObject WScript.Shell
foreach ($d in $dirs) {
  if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue) {
    $l = $sh.CreateShortcut($f.FullName)
    $a = $l.Arguments.TrimStart()
    $q = $a.StartsWith('"'); if ($q) { $a = $a.Substring(1) }
    $wd = "$($l.WorkingDirectory)".TrimEnd('\')
    if ($a.StartsWith($py, [StringComparison]::OrdinalIgnoreCase)) { $rest = $a.Substring($py.Length) }
    elseif ($a.StartsWith('server.py', [StringComparison]::OrdinalIgnoreCase) -and $wd -ieq $root) { $rest = $a.Substring(9) }
    else { continue }
    if ($q) { if (-not $rest.StartsWith('"')) { continue }; $rest = $rest.Substring(1) }
    if ($rest -and -not $rest.StartsWith(' ')) { continue }
    $l.TargetPath = $exe; $l.Arguments = $rest.Trim(); $l.WorkingDirectory = $root
    $l.Save()
    Write-Output $f.FullName
  }
}`

// repointShortcuts: see repointScript. Returns the shortcuts it changed.
func repointShortcuts(exe string) ([]string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", repointScript)
	cmd.Env = append(os.Environ(), "FICSIT_ROOT="+root, "FICSIT_EXE="+exe)
	hideWindow(cmd)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-done:
		case <-time.After(time.Minute):
			if cmd.Process != nil {
				cmd.Process.Kill()
			}
		}
	}()
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		return nil, fmt.Errorf("couldn't change the shortcuts that start server.py: %s", lastLine(text))
	}
	var changed []string
	for _, l := range strings.Split(text, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			changed = append(changed, l)
		}
	}
	return changed, nil
}
