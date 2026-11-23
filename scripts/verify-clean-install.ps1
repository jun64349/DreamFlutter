param(
    [Parameter(Mandatory = $true)][ValidateSet('Install', 'Window', 'Click', 'Close', 'Restart', 'Uninstall', 'CheckIsolation')][string]$Phase,
    [Parameter(Mandatory = $true)][string]$Output,
    [Parameter(Mandatory = $true)][string]$TestRoot,
    [string]$DisplayName = 'DreamFlutterClean',
    [string]$Label,
    [string]$Screenshot,
    [int]$X = -1,
    [int]$Y = -1
)

$ErrorActionPreference = 'Stop'
$outputRoot = [IO.Path]::GetFullPath($Output)
$root = [IO.Path]::GetFullPath($TestRoot)
if ((Split-Path -Leaf $root) -notmatch '^df-clean-install-[a-f0-9]{8}$') {
    throw 'Use a new, disposable df-clean-install-<8 hex digits> directory.'
}
$install = Join-Path $root 'installation/DreamFlutterClean'
$runner = Join-Path $install 'current/app/dreamflutter.exe'
$data = Join-Path $install 'data'
$receipt = Join-Path $outputRoot 'verification/install.json'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$testKey = Join-Path $uninstallKey 'DreamFlutterClean'
$menu = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$oldPointer = Join-Path $env:APPDATA 'DreamFlutter/installation.json'
$oldLinks = @((Join-Path $menu 'DreamFlutter.lnk'), (Join-Path $desktop 'DreamFlutter.lnk'))
$cleanLinks = @((Join-Path $menu "$DisplayName.lnk"), (Join-Path $desktop "$DisplayName.lnk"))
$profile = Join-Path $root 'profile'

function Hash-File([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
}

function Snapshot {
    $oldKey = Get-Item -LiteralPath (Join-Path $uninstallKey 'DreamFlutter') -ErrorAction SilentlyContinue
    $oldInstall = if ($oldKey) { $oldKey.GetValue('InstallLocation') }
    $oldValues = [ordered]@{}
    if ($oldKey) {
        foreach ($name in ($oldKey.GetValueNames() | Sort-Object)) { $oldValues[$name] = $oldKey.GetValue($name) }
    }
    $autorun = Get-Item -LiteralPath $runKey -ErrorAction SilentlyContinue
    $result = [ordered]@{
        uninstall = $oldValues
        autorun = if ($autorun) { $autorun.GetValue('DreamFlutter') }
        links = @($oldLinks | ForEach-Object { @{ sha256 = Hash-File $_ } })
        legacyPointer = Hash-File $oldPointer
        installedRunner = if ($oldInstall) { Hash-File (Join-Path $oldInstall 'current/app/dreamflutter.exe') }
    }
    $serialized = $result | ConvertTo-Json -Depth 5 -Compress
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { [Convert]::ToBase64String($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($serialized))) }
    finally { $hasher.Dispose() }
}

function ProtectedProfile {
    $variables = @{}
    foreach ($name in 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'TMPDIR') {
        $path = Join-Path $profile $name
        New-Item -ItemType Directory -Force -Path $path | Out-Null
        $variables[$name] = $path
    }
    Get-ChildItem Env: |
        Where-Object { $_.Name -match '^(DREAMFLUTTER_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NODE_USE_ENV_PROXY$|OPENAI_|DEEPSEEK_|ANTHROPIC_)|_(API_KEY|AUTH_TOKEN)$' } |
        ForEach-Object { $variables[$_.Name] = $null }
    return $variables
}

function Wait-Check([scriptblock]$Probe, [int]$Seconds, [string]$Description) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $result = & $Probe
        if ($result) { return $result }
        Start-Sleep -Milliseconds 250
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "Timed out waiting for $Description"
}

function InstalledWindow {
    Get-Process -Name dreamflutter -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $runner -and $_.MainWindowHandle -ne [IntPtr]::Zero } |
        Select-Object -First 1
}

function Save-Receipt($Result) {
    [IO.File]::WriteAllText($receipt, ($Result | ConvertTo-Json -Depth 10))
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CleanWindows {
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern IntPtr SendMessageW(IntPtr window, uint message, IntPtr wParam, string text);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern IntPtr SendMessageW(IntPtr window, uint message, IntPtr wParam, StringBuilder buffer);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint mode);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, IntPtr extra);
    public struct Bounds { public int Left, Top, Right, Bottom; }
    public struct Point { public int X, Y; }
    public static string ReadEdit(IntPtr edit) {
        var buffer = new StringBuilder(1024);
        SendMessageW(edit, 0x000D, (IntPtr)buffer.Capacity, buffer);
        return buffer.ToString();
    }
    public static void WriteEdit(IntPtr edit, string text) {
        SendMessageW(edit, 0x000C, IntPtr.Zero, text);
    }
    public static void ClickPoint(IntPtr window, int x, int y) {
        Bounds bounds;
        if (!GetWindowRect(window, out bounds) ||
            x < 0 || y < 0 || x >= bounds.Right - bounds.Left || y >= bounds.Bottom - bounds.Top) {
            throw new InvalidOperationException("Point is outside the isolated Flutter window");
        }
        SetForegroundWindow(window);
        System.Threading.Thread.Sleep(200);
        var point = new Point { X = bounds.Left + x, Y = bounds.Top + y };
        if (GetAncestor(WindowFromPoint(point), 2) != window)
            throw new InvalidOperationException("The isolated window does not own the selected screen point");
        Point cursor;
        GetCursorPos(out cursor);
        if (!SetCursorPos(point.X, point.Y)) throw new InvalidOperationException("Cannot point at the isolated window");
        try {
            System.Threading.Thread.Sleep(100);
            if (GetAncestor(WindowFromPoint(point), 2) != window)
                throw new InvalidOperationException("The isolated window lost the selected point");
            mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
            System.Threading.Thread.Sleep(60);
            mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
        } finally {
            SetCursorPos(cursor.X, cursor.Y);
        }
    }
}
'@
[CleanWindows]::SetProcessDPIAware() | Out-Null

function Capture([IntPtr]$Handle, [string]$Path) {
    if (!$Path) { return }
    $bounds = New-Object CleanWindows+Bounds
    if (![CleanWindows]::GetWindowRect($Handle, [ref]$bounds)) { throw 'Cannot read window bounds.' }
    $bitmap = [Drawing.Bitmap]::new($bounds.Right - $bounds.Left, $bounds.Bottom - $bounds.Top)
    $graphic = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $dc = $graphic.GetHdc()
        try { $printed = [CleanWindows]::PrintWindow($Handle, $dc, 2) }
        finally { $graphic.ReleaseHdc($dc) }
        if (!$printed) {
            [CleanWindows]::SetForegroundWindow($Handle) | Out-Null
            Start-Sleep -Milliseconds 200
            $graphic.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)
        }
        $bitmap.Save([IO.Path]::GetFullPath($Path), [Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphic.Dispose()
        $bitmap.Dispose()
    }
}

switch ($Phase) {
    'Install' {
        if (Test-Path -LiteralPath $root) { throw 'Install requires a fresh disposable directory.' }
        if ((Test-Path -LiteralPath $testKey) -or ($cleanLinks | Where-Object { Test-Path -LiteralPath $_ })) {
            throw 'This account already has a clean-platform installation or shortcut.'
        }
        $setup = Join-Path $outputRoot 'Velopack/DreamFlutter-Installer.exe'
        $downloadHash = Hash-File $setup
        if (!$downloadHash) { throw 'The packaged installer is missing.' }
        New-Item -ItemType Directory -Path (Split-Path -Parent $install) -Force | Out-Null
        $result = [ordered]@{ started = [DateTime]::UtcNow.ToString('o'); installerSha256 = $downloadHash; before = Snapshot; root = $root }
        Save-Receipt $result
        $profileEnv = ProtectedProfile
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $front = Start-Process -PassThru -FilePath $setup -WindowStyle Normal -Environment $profileEnv
        $handle = Wait-Check { $front.Refresh(); if ($front.MainWindowHandle -ne [IntPtr]::Zero) { $front.MainWindowHandle } } 30 'the real installer front'
        $edit = [CleanWindows]::GetDlgItem($handle, 101)
        $button = [CleanWindows]::GetDlgItem($handle, 103)
        if ($edit -eq [IntPtr]::Zero -or $button -eq [IntPtr]::Zero) { throw 'Installer controls were not available.' }
        $result.defaultPath = [CleanWindows]::ReadEdit($edit)
        if ($result.defaultPath -ne (Join-Path $profileEnv.LOCALAPPDATA 'DreamFlutterClean')) { throw 'Unexpected default installation path.' }
        [CleanWindows]::WriteEdit($edit, $install)
        if ([CleanWindows]::ReadEdit($edit) -ne $install) { throw 'Installer path was not accepted.' }
        Capture $handle $Screenshot
        [CleanWindows]::PostMessageW($handle, 0x0111, [IntPtr]103, $button) | Out-Null
        Wait-Check { Test-Path -LiteralPath $runner -PathType Leaf } 180 'installed application files' | Out-Null
        $window = Wait-Check { InstalledWindow } 120 'the installed application window'
        $result.firstWindowMs = $timer.ElapsedMilliseconds
        $result.runnerPid = $window.Id
        $front.WaitForExit(20000) | Out-Null
        $front.Refresh()
        $result.frontExit = if ($front.HasExited) { $front.ExitCode }
        $reg = Get-ItemProperty -LiteralPath $testKey
        if ($reg.InstallLocation -ne $install -or $reg.DisplayName -ne $DisplayName) {
            throw 'Installer used an unexpected application identity or directory.'
        }
        $result.installDisplayName = $reg.DisplayName
        $result.registeredVersion = $reg.DisplayVersion
        $result.dataPath = $data
        Save-Receipt $result
        $result | ConvertTo-Json -Depth 8
    }
    { $_ -in 'Window', 'Click', 'Close' } {
        $window = Wait-Check { InstalledWindow } 25 'the isolated application window'
        $handle = $window.MainWindowHandle
        if ($Phase -eq 'Close') {
            [CleanWindows]::PostMessageW($handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
            return
        }
        $automation = [Windows.Automation.AutomationElement]::FromHandle($handle)
        if ($Phase -eq 'Click') {
            if ($X -ge 0 -and $Y -ge 0) {
                [CleanWindows]::ClickPoint($handle, $X, $Y)
            } else {
                $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Label)
                $button = Wait-Check { $automation.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition) } 15 "application control $Label"
                $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
            }
            Start-Sleep -Milliseconds 900
        }
        if ($Phase -eq 'Window') {
            $automation.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { if ($_.Current.Name) { $_.Current.Name } }
        }
        Capture $handle $Screenshot
    }
    'Restart' {
        if (InstalledWindow) { throw 'Stop the test application before restarting.' }
        $profileEnv = ProtectedProfile
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Start-Process -FilePath (Join-Path $install "$DisplayName.exe") -WorkingDirectory $install -WindowStyle Normal -Environment $profileEnv
        $window = Wait-Check { InstalledWindow } 90 'the restarted application window'
        $result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json -AsHashtable
        $result.secondWindowMs = $timer.ElapsedMilliseconds
        Save-Receipt $result
        Capture $window.MainWindowHandle $Screenshot
    }
    'Uninstall' {
        $reg = Get-ItemProperty -LiteralPath $testKey
        if ($reg.InstallLocation -ne $install -or $reg.DisplayName -ne $DisplayName) {
            throw 'Refusing to uninstall an unrelated application.'
        }
        if (InstalledWindow) { throw 'Exit the test application before uninstalling.' }
        $uninstaller = Join-Path $install 'Update.exe'
        if ($reg.QuietUninstallString -ne ('"' + $uninstaller + '" --uninstall --silent')) {
            throw 'Unexpected registered uninstall command.'
        }
        $profileEnv = ProtectedProfile
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '--uninstall', '--silent' -PassThru -WindowStyle Hidden -Environment $profileEnv
        if (!$uninstall.WaitForExit(100000) -or $uninstall.ExitCode -ne 0) { throw 'The real uninstaller did not exit successfully.' }
        Wait-Check { !(Test-Path -LiteralPath $testKey) } 60 'removal of the isolated registry entry' | Out-Null
        $result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json -AsHashtable
        $result.uninstallMs = $timer.ElapsedMilliseconds
        $result.removedRegistry = !(Test-Path -LiteralPath $testKey)
        $result.removedRunner = !(Test-Path -LiteralPath $runner)
        $result.removedData = !(Test-Path -LiteralPath $data)
        $result.removedKnownShortcuts = -not [bool]($cleanLinks | Where-Object { Test-Path -LiteralPath $_ })
        $result.uninstallHook = @(
            Get-ChildItem -LiteralPath $profileEnv.TEMP -Filter 'dreamflutter-uninstall-*' -Directory |
                ForEach-Object { Get-Content -LiteralPath (Join-Path $_.FullName 'uninstall.jsonl') | ConvertFrom-Json }
        )
        $result.existingInstallationUnchanged = $result.before -eq (Snapshot)
        $result.hookCompleted = [bool]($result.uninstallHook | Where-Object { $_.step -eq 'hook' -and $_.status -eq 'ok' })
        $result.passed = $result.removedRegistry -and $result.removedRunner -and $result.removedData -and $result.removedKnownShortcuts -and $result.existingInstallationUnchanged -and $result.hookCompleted
        Save-Receipt $result
        if (!$result.passed) { throw 'The Windows install lifecycle receipt shows an incomplete or conflicting result.' }
        $result | ConvertTo-Json -Depth 8
    }
    'CheckIsolation' {
        $result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json -AsHashtable
        if (!$result.removedRegistry -or $result.root -ne $root -or (Test-Path -LiteralPath $testKey)) {
            throw 'The isolated install lifecycle must finish before checking the original installation.'
        }
        $result.existingInstallationUnchanged = $result.before -eq (Snapshot)
        $result.passed = $result.removedRegistry -and $result.removedRunner -and $result.removedData -and $result.removedKnownShortcuts -and $result.existingInstallationUnchanged -and $result.hookCompleted
        Save-Receipt $result
        if (!$result.passed) { throw 'The Windows install lifecycle receipt shows an incomplete or conflicting result.' }
        $result | ConvertTo-Json -Depth 8
    }
}
