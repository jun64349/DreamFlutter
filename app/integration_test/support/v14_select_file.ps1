param(
    [Parameter(Mandatory = $true)][int] $RunnerProcessId,
    [Parameter(Mandatory = $true)][string] $FilePath,
    [string] $AdditionalFilePath
)

$ErrorActionPreference = 'Stop'
if (-not [System.IO.File]::Exists($FilePath)) {
    throw 'The test file is missing'
}
$selection = $FilePath
if ($AdditionalFilePath) {
    if (-not [System.IO.File]::Exists($AdditionalFilePath)) {
        throw 'The additional test file is missing'
    }
    $selection = '"{0}" "{1}"' -f $FilePath, $AdditionalFilePath
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TestPickerWindows
{
    private delegate bool EnumProc(IntPtr window, IntPtr param);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr param);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr dialog, int controlId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, string lParam,
        uint flags, uint milliseconds, out IntPtr result);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    private static bool IsOwnedBy(IntPtr window, int expectedProcessId)
    {
        uint ownerProcessId;
        GetWindowThreadProcessId(window, out ownerProcessId);
        return ownerProcessId == expectedProcessId;
    }

    public static IntPtr[] VisibleDialogs(int expectedProcessId)
    {
        var dialogs = new List<IntPtr>();
        EnumWindows((window, unused) => {
            if (!IsOwnedBy(window, expectedProcessId) || !IsWindowVisible(window)) return true;
            var name = new StringBuilder(256);
            GetClassName(window, name, name.Capacity);
            if (name.ToString() == "#32770") dialogs.Add(window);
            return true;
        }, IntPtr.Zero);
        return dialogs.ToArray();
    }

    public static bool SetText(IntPtr edit, int processId, string text)
    {
        if (!IsOwnedBy(edit, processId)) return false;
        IntPtr result;
        return SendMessageTimeout(edit, 0x000C, IntPtr.Zero, text, 2, 2000, out result) != IntPtr.Zero
            && result != IntPtr.Zero;
    }

    public static bool ClickButton(IntPtr dialog, int processId, int controlId)
    {
        if (!IsOwnedBy(dialog, processId)) return false;
        IntPtr button = GetDlgItem(dialog, controlId);
        return button != IntPtr.Zero && IsOwnedBy(button, processId) &&
            PostMessage(dialog, 0x0111, new IntPtr(controlId), button);
    }
}
'@

$runner = Get-Process -Id $RunnerProcessId
$appRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$expectedRunner = Join-Path $appRoot 'build\windows\x64\runner\Debug\dreamflutter.exe'
if ($runner.Path -ne $expectedRunner) {
    throw 'The supplied PID does not belong to this checkout''s debug test executable'
}
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$editCondition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)

function Find-ByAutomationId($parent, [string] $id, $controlType) {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $id)
    if ($null -ne $controlType) {
        $typeCondition = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $controlType)
        return $parent.FindFirst($descendants, [System.Windows.Automation.AndCondition]::new($condition, $typeCondition))
    }
    $parent.FindFirst($descendants, $condition)
}

function Find-DialogButton($dialog, [IntPtr] $window, [int] $id) {
    $button = [TestPickerWindows]::GetDlgItem($window, $id)
    if ($button -ne [IntPtr]::Zero) {
        return [System.Windows.Automation.AutomationElement]::FromHandle($button)
    }
    Find-ByAutomationId $dialog "$id" ([System.Windows.Automation.ControlType]::Button)
}

function Set-FileName($edit) {
    $pattern = $null
    if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref] $pattern)) {
        $pattern.SetValue($selection)
        return
    }
    if (-not [TestPickerWindows]::SetText([IntPtr] $edit.Current.NativeWindowHandle, $RunnerProcessId, $selection)) {
        throw "Could not enter the name into the native file picker (class $($edit.Current.ClassName))"
    }
}

function Invoke-DialogButton($button, [IntPtr] $dialogWindow, [int] $controlId) {
    $pattern = $null
    if ($null -ne $button -and $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref] $pattern)) {
        $pattern.Invoke()
        return
    }
    if (-not [TestPickerWindows]::ClickButton($dialogWindow, $RunnerProcessId, $controlId)) {
        throw "Could not invoke native file picker button $controlId"
    }
}

$picker = $null
$pickerWindow = [IntPtr]::Zero
$lastDialog = 'no native dialog owned by the runner'
$deadline = [System.Diagnostics.Stopwatch]::StartNew()
try {
    while ($deadline.Elapsed.TotalSeconds -lt 20) {
        foreach ($window in [TestPickerWindows]::VisibleDialogs($RunnerProcessId)) {
            $candidate = [System.Windows.Automation.AutomationElement]::FromHandle($window)
            $edit = $null
            $filename = Find-ByAutomationId $candidate 'FileNameControlHost'
            if ($null -ne $filename) {
                $edit = $filename.FindFirst($descendants, $editCondition)
                if ($null -eq $edit -and $filename.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit) {
                    $edit = $filename
                }
            } else {
                $edit = Find-ByAutomationId $candidate '1148'
            }
            $open = Find-DialogButton $candidate $window 1
            $lastDialog = "'$($candidate.Current.Name)', file name edit found: $($null -ne $edit), open button found: $($null -ne $open)"
            if ($null -eq $edit -or $null -eq $open) {
                continue
            }

            $picker = $candidate
            $pickerWindow = $window
            Write-Output "Native picker found for $RunnerProcessId (edit: $($edit.Current.ClassName), open: $($open.Current.ClassName))"
            Set-FileName $edit
            Invoke-DialogButton $open $window 1
            return
        }
        Start-Sleep -Milliseconds 80
    }
    throw "The native file picker could not be used for test runner PID ${RunnerProcessId}: $lastDialog"
} catch {
    if ($null -ne $picker) {
        try { Invoke-DialogButton (Find-DialogButton $picker $pickerWindow 2) $pickerWindow 2 }
        catch { Write-Warning 'Could not dismiss the test picker after failure' }
    }
    throw
}
