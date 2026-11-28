param(
    [Parameter(Mandatory = $true)][ValidateSet('Install', 'Window', 'Click', 'Close', 'Restart', 'Uninstall', 'InteractiveUninstall', 'KeepDataUninstall', 'CheckIsolation')][string]$Phase,
    [Parameter(Mandatory = $true)][string]$Output,
    [Parameter(Mandatory = $true)][string]$TestRoot,
    [ValidateSet('DreamFlutterClean','DreamFlutter')][string]$PackageId = 'DreamFlutterClean',
    [string]$DisplayName = $PackageId,
    [switch]$WithRunningCore,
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
$install = Join-Path $root ("installation/" + $PackageId)
$runner = Join-Path $install 'current/app/dreamflutter.exe'
$data = Join-Path $install 'data'
$receipt = Join-Path $outputRoot 'verification/install.json'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$testKey = Join-Path $uninstallKey $PackageId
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

function InstalledCore {
    $discovery = Join-Path $data 'core.json'
    if (!(Test-Path -LiteralPath $discovery)) { return }
    try {
        $entry = Get-Content -LiteralPath $discovery -Raw | ConvertFrom-Json
        $process = Get-Process -Id $entry.pid -ErrorAction Stop
        if ($process.Path -eq (Join-Path $install 'current/runtime/node.exe') -and
            (Get-Content -LiteralPath (Join-Path $data 'core.lock') -Raw).Trim() -eq [string]$process.Id) { return $process }
    } catch { return }
}

function Request-KeepData($WindowId) {
    $entry = Get-Content -LiteralPath (Join-Path $data 'core.json') -Raw | ConvertFrom-Json
    $ws = [Net.WebSockets.ClientWebSocket]::new()
    $cancel = [Threading.CancellationTokenSource]::new(20000)
    try {
        $ws.Options.SetRequestHeader('Authorization', "Bearer $($entry.token)")
        $ws.Options.Proxy = $null
        $ws.ConnectAsync([uri]"ws://127.0.0.1:$($entry.port)", $cancel.Token).GetAwaiter().GetResult() | Out-Null
        $json = @{ id=1; method='uninstall.start'; params=@{ keepData=$true; windowPid=$WindowId } } | ConvertTo-Json -Compress
        $message = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($json))
        $ws.SendAsync($message, 'Text', $true, $cancel.Token).GetAwaiter().GetResult() | Out-Null
        $buffer = [ArraySegment[byte]]::new([byte[]]::new(65536))
        do {
            $stream = [IO.MemoryStream]::new()
            try {
                do {
                    $chunk = $ws.ReceiveAsync($buffer, $cancel.Token).GetAwaiter().GetResult()
                    if ($chunk.MessageType -eq 'Close') { throw 'Core closed before acknowledging uninstall.' }
                    $stream.Write($buffer.Array, 0, $chunk.Count)
                } until ($chunk.EndOfMessage)
                $reply = [Text.Encoding]::UTF8.GetString($stream.ToArray()) | ConvertFrom-Json
            } finally { $stream.Dispose() }
        } until ($reply.id -eq 1)
        if (!$reply.result.started) { throw "Core declined the uninstall request ($($reply.error.code))." }
    } finally { $ws.Dispose(); $cancel.Dispose() }
}

function Confirm-Uninstall($Process, [int]$ButtonId) {
    $dialog = Wait-Check {
        $Process.Refresh()
        if ($Process.HasExited) { throw "Uninstaller exited before showing confirmation ($($Process.ExitCode))." }
        $hwnd = $Process.MainWindowHandle
        if ($hwnd -ne [IntPtr]::Zero -and [CleanWindows]::GetDlgItem($hwnd, 6) -ne [IntPtr]::Zero -and
            [CleanWindows]::GetDlgItem($hwnd, 7) -ne [IntPtr]::Zero) { $hwnd }
    } 15 'the Windows uninstall confirmation'
    if ($ButtonId) {
        $button = [CleanWindows]::GetDlgItem($dialog, $ButtonId)
        if (![CleanWindows]::PostMessageW($dialog, 0x0111, [IntPtr]$ButtonId, $button)) { throw 'Unable to answer uninstall confirmation.' }
    }
}

switch ($Phase) {
    'Install' {
        if (Test-Path -LiteralPath $root) { throw 'Install requires a fresh disposable directory.' }
        if ((Test-Path -LiteralPath $testKey) -or ($cleanLinks | Where-Object { Test-Path -LiteralPath $_ })) {
            throw 'This account already has a clean-platform installation or shortcut.'
        }
        $startupKey = Get-Item -LiteralPath $runKey -ErrorAction SilentlyContinue
        if ($PackageId -eq 'DreamFlutter' -and $startupKey -and $startupKey.GetValue('DreamFlutter')) {
            throw 'A personal DreamFlutter startup entry is already present.'
        }
        $setup = Join-Path $outputRoot 'Velopack/DreamFlutter-Installer.exe'
        $downloadHash = Hash-File $setup
        if (!$downloadHash) { throw 'The packaged installer is missing.' }
        New-Item -ItemType Directory -Path (Split-Path -Parent $install) -Force | Out-Null
        New-Item -ItemType Directory -Path (Split-Path -Parent $receipt) -Force | Out-Null
        $result = [ordered]@{ started = [DateTime]::UtcNow.ToString('o'); installerSha256 = $downloadHash; before = Snapshot; root = $root }
        Save-Receipt $result
        $profileEnv = ProtectedProfile
        $timer = [Diagnostics.Stopwatch]::StartNew()
        if ($WithRunningCore) { $profileEnv.DREAMFLUTTER_DATA = $data }
        $front = Start-Process -PassThru -FilePath $setup -WindowStyle Normal -Environment $profileEnv
        $handle = Wait-Check { $front.Refresh(); if ($front.MainWindowHandle -ne [IntPtr]::Zero) { $front.MainWindowHandle } } 30 'the real installer front'
        $edit = [CleanWindows]::GetDlgItem($handle, 101)
        $button = [CleanWindows]::GetDlgItem($handle, 103)
        if ($edit -eq [IntPtr]::Zero -or $button -eq [IntPtr]::Zero) { throw 'Installer controls were not available.' }
        $result.defaultPath = [CleanWindows]::ReadEdit($edit)
        if ($result.defaultPath -ne (Join-Path $profileEnv.LOCALAPPDATA $PackageId)) { throw 'Unexpected default installation path.' }
        [CleanWindows]::WriteEdit($edit, $install)
        if ([CleanWindows]::ReadEdit($edit) -ne $install) { throw 'Installer path was not accepted.' }
        Capture $handle $Screenshot
        [CleanWindows]::PostMessageW($handle, 0x0111, [IntPtr]103, $button) | Out-Null
        Wait-Check { Test-Path -LiteralPath $runner -PathType Leaf } 180 'installed application files' | Out-Null
        if ($WithRunningCore) { New-Item -ItemType Directory -Path (Join-Path $data 'pi') -Force | Out-Null }
        $window = Wait-Check { InstalledWindow } 120 'the installed application window'
        $result.firstWindowMs = $timer.ElapsedMilliseconds
        $result.runnerPid = $window.Id
        if ($WithRunningCore) { $result.corePid = (Wait-Check { InstalledCore } 60 'installed Core started by Flutter').Id }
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
    { $_ -in 'Uninstall', 'InteractiveUninstall', 'KeepDataUninstall' } {
        $reg = Get-ItemProperty -LiteralPath $testKey
        $result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json -AsHashtable
        if ($reg.InstallLocation -ne $install -or $reg.DisplayName -ne $DisplayName -or $result.root -ne $root) {
            throw 'Refusing to uninstall an unrelated application.'
        }
        $profileEnv = ProtectedProfile
        if ($reg.UninstallString -notmatch '^"([^"]+)" --interactive "([^"]+)"$' -or $Matches[2] -ne $install) {
            throw 'Unexpected registered interactive command.'
        }
        $uninstaller = $Matches[1]
        $helperParent = Join-Path $profileEnv.LOCALAPPDATA 'DreamFlutterUninstall'
        if ((Split-Path -Parent $uninstaller) -ne $helperParent -or
            (Hash-File $uninstaller) -ne (Hash-File (Join-Path $install 'current/app/dreamflutter_uninstall.exe')) -or
            $reg.QuietUninstallString -ne ('"' + $uninstaller + '" --quiet "' + $install + '"')) {
            throw 'The registered uninstaller must match the isolated installation.'
        }
        $result.entry = $Phase
        $window = InstalledWindow
        $core = InstalledCore
        if ($Phase -ne 'Uninstall' -and (!$window -or !$core)) { throw 'The real Flutter window and its installed Core must both be running.' }
        $result.hadWindow = [bool]$window
        $result.hadCore = [bool]$core
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $ordinaryArgs = '--interactive "' + $install + '"'
        $sentinel = 'uninstall-proof.txt'
        if ($Phase -eq 'InteractiveUninstall') {
            $cancelled = Start-Process $uninstaller $ordinaryArgs -PassThru -Environment $profileEnv
            Confirm-Uninstall $cancelled 0
            $duplicate = Start-Process $uninstaller $ordinaryArgs -PassThru -Environment $profileEnv
            if (!$duplicate.WaitForExit(12000) -or $duplicate.ExitCode -ne 0) { throw 'Second launch did not hand off to the existing confirmation.' }
            Confirm-Uninstall $cancelled 7
            if (!$cancelled.WaitForExit(8000) -or $cancelled.ExitCode -ne 0 -or
                !(Test-Path -LiteralPath $testKey) -or (InstalledCore).Id -ne $core.Id -or (InstalledWindow).Id -ne $window.Id) {
                throw 'Cancellation did not preserve the running installation.'
            }
            $result.duplicateWhileConfirming = $true
            $result.cancelledWithAppIntact = $true
            $uninstall = Start-Process $uninstaller $ordinaryArgs -PassThru -Environment $profileEnv
            Confirm-Uninstall $uninstall 6
            $timer.Restart()
            $duplicate = Start-Process $uninstaller $ordinaryArgs -PassThru -Environment $profileEnv
            if (!$duplicate.WaitForExit(12000) -or $duplicate.ExitCode -ne 0) { throw 'Second launch did not return while uninstalling.' }
            $result.duplicateWhileRemoving = $true
        } elseif ($Phase -eq 'Uninstall') {
            $uninstall = Start-Process $uninstaller ('--quiet "' + $install + '"') -PassThru -WindowStyle Hidden -Environment $profileEnv
        } else {
            $testFile = Join-Path $data $sentinel
            [IO.File]::WriteAllText($testFile, [Guid]::NewGuid().ToString())
            $result.keptFileSha256 = Hash-File $testFile
            Request-KeepData $window.Id
        }
        if ($uninstall -and (!$uninstall.WaitForExit(150000) -or $uninstall.ExitCode -ne 0)) {
            throw "Registered uninstaller failed or did not exit ($($uninstall.ExitCode))."
        }
        Wait-Check { !(Test-Path -LiteralPath $testKey) -and !(Test-Path -LiteralPath $runner) } 120 'removal of the test application' | Out-Null
        $result.uninstallMs = $timer.ElapsedMilliseconds
        Wait-Check { !(Test-Path -LiteralPath $uninstaller) } 35 'retirement of the external uninstall helper' | Out-Null
        $result.removedHelper = $true
        $result.removedRegistry = !(Test-Path -LiteralPath $testKey)
        $result.removedRunner = !(Test-Path -LiteralPath $runner)
        $result.removedData = !(Test-Path -LiteralPath $data)
        $result.removedKnownShortcuts = -not [bool]($cleanLinks | Where-Object { Test-Path -LiteralPath $_ })
        $result.uninstallHook = @(
            Get-ChildItem -LiteralPath $profileEnv.TEMP -Filter 'dreamflutter-uninstall-*' -Directory |
                ForEach-Object {
                    $log = Join-Path $_.FullName 'uninstall.jsonl'
                    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | ConvertFrom-Json }
                }
        )
        $result.existingInstallationUnchanged = $result.before -eq (Snapshot)
        $result.preflightCompleted = @($result.uninstallHook | Where-Object { $_.step -eq 'preflight' -and $_.status -eq 'ok' }).Count -eq 1
        $result.hookCompleted = @($result.uninstallHook | Where-Object { $_.step -eq 'hook' -and $_.status -eq 'ok' }).Count -eq 1
        $result.passed = $result.removedRegistry -and $result.removedRunner -and $result.removedData -and
            $result.removedKnownShortcuts -and $result.existingInstallationUnchanged -and $result.preflightCompleted -and $result.hookCompleted
        if ($window -and $core) {
            $result.bothExited = $window.HasExited -and $core.HasExited
            $result.passed = $result.passed -and $result.bothExited
        }
        if ($Phase -eq 'KeepDataUninstall') {
            $backups = @(Get-ChildItem -LiteralPath (Split-Path -Parent $install) -Filter "$PackageId.preserved-data*" -Directory)
            $result.preservedOnce = $backups.Count -eq 1 -and
                (Test-Path -LiteralPath (Join-Path $backups[0].FullName '.dreamflutter-preserved.json')) -and
                $result.keptFileSha256 -eq (Hash-File (Join-Path $backups[0].FullName $sentinel))
            $result.passed = $result.passed -and $result.preservedOnce
        }
        Save-Receipt $result
        [IO.File]::WriteAllText((Join-Path $outputRoot "verification/$Phase.json"), ($result | ConvertTo-Json -Depth 10))
        if (!$result.passed) { throw 'The uninstall receipt shows incomplete removal, preservation, or isolation.' }
        $result | Select-Object -Property @{n='entry';e={$_.entry}}, @{n='uninstallMs';e={$_.uninstallMs}}, @{n='passed';e={$_.passed}} | Format-List
    }
    'CheckIsolation' {
        $result = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json -AsHashtable
        if (!$result.passed -or !$result.removedRegistry -or $result.root -ne $root -or (Test-Path -LiteralPath $testKey)) {
            throw 'The isolated install lifecycle must finish before checking the original installation.'
        }
        $result.existingInstallationUnchanged = $result.before -eq (Snapshot)
        $result.passed = $result.removedRegistry -and $result.removedRunner -and $result.removedData -and $result.removedKnownShortcuts -and $result.existingInstallationUnchanged -and $result.preflightCompleted -and $result.hookCompleted
        Save-Receipt $result
        if (!$result.passed) { throw 'The Windows install lifecycle receipt shows an incomplete or conflicting result.' }
        $result | ConvertTo-Json -Depth 8
    }
}
