# One Magpie-authorized action in a verified Codex window. No clipboard or
# global keystrokes. The slash command must have its own native menu item.
$ErrorActionPreference = 'Stop'
if ($env:PIRTEN_GUARD_COMPACT -ne '1') { exit 10 }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$job = [Console]::ReadLine() | ConvertFrom-Json
$command = $job.text -ceq '/compact'
if (!$command -and !$job.text.StartsWith('【星驰 压缩后继续】')) { exit 11 }
$descendants = [System.Windows.Automation.TreeScope]::Descendants
$all = [System.Windows.Automation.Condition]::TrueCondition
$valuePattern = [System.Windows.Automation.ValuePattern]::Pattern
$invokePattern = [System.Windows.Automation.InvokePattern]::Pattern
$buttonType = [System.Windows.Automation.ControlType]::Button
$editType = [System.Windows.Automation.ControlType]::Edit

function Confirm-Action($stage) {
    [Console]::WriteLine("$stage $handle")
    [Console]::Out.Flush()
    return [Console]::ReadLine() -ceq 'ok'
}

function Get-Target([string]$expected) {
    if ((Get-Item -LiteralPath $job.file).Length -ne $job.bytes) { return }
    $elements = $window.FindAll($descendants, $all)
    $header = @($elements | Where-Object { $_.Current.ClassName -match '\btext-conversation-title\b' })
    if ($header.Count -ne 1 -or $header[0].Current.Name -cne $job.title) { return }
    $chats = @($elements | Where-Object { $_.Current.ClassName -match '\bthread-scroll-container\b' })
    if ($chats.Count -ne 1) { return }
    $inside = $chats[0].FindAll($descendants, $all)
    $edit = @($inside | Where-Object { $_.Current.ControlType -eq $editType -and $_.Current.ClassName -match '\bProseMirror\b' })
    $send = @($inside | Where-Object { $_.Current.ControlType -eq $buttonType -and
        $_.Current.ClassName -match '\bbg-composer-primary\b' -and $_.Current.Name -match '^(发送|Send|Send message)$' })
    if ($edit.Count -ne 1 -or $send.Count -ne 1 -or $send[0].Current.IsOffscreen -or
        $edit[0].Current.IsOffscreen -or !$edit[0].Current.IsEnabled) { return }
    $value = $edit[0].GetCurrentPattern($valuePattern)
    if ($value.Current.IsReadOnly -or $value.Current.Value -cne $expected) { return }
    if (!$expected -and $send[0].Current.IsEnabled) { return }
    $visible = @($inside | Where-Object { !$_.Current.IsOffscreen -and $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text })
    $status = ($visible | Select-Object -Last 8 | ForEach-Object { $_.Current.Name }) -join ' '
    if ($command) {
        if ($status -notmatch 'session_turn_limit_exceeded|当前会话模型已回复\s*\d+\s*轮[，,]\s*达到上限|this conversation has reached (?:the |its )?(?:limit of )?\d+ (?:assistant |model )?turns?') { return }
    } elseif ($status -notmatch '上下文已(?:自动)?压缩|context (?:automatically )?compacted') { return }
    return @{Editor=$edit[0]; Value=$value; Send=$send[0]; Elements=$elements; Inside=$inside}
}

function Get-CompactButton($elements, $menu) {
    $matches = @($elements | Where-Object {
        $current = $_.Current
        !$current.IsOffscreen -and $current.IsEnabled -and
        $current.ControlType.ProgrammaticName -match '^ControlType\.(Button|MenuItem|ListItem|DataItem)$' -and
        ($current.Name -match '^(压缩聊天|Compact chat|Compact this chat|压缩此聊天的上下文(?:（已使用 \d+%）)?|Compact context)$' -or
            ($menu -and $current.Name -match '^(?:/compact(?:\s|$)|(?:压缩|Compact)\s*(?:压缩此聊天的上下文|Compact (?:this chat|the context))|压缩$|Compact$)'))
    })
    if ($matches.Count -eq 1) { return $matches[0].GetCurrentPattern($invokePattern) }
}

function Invoke-VerifiedAction {
    $target = Get-Target ''
    if (!$target) { return 11 }
    $direct = $command -and (Get-CompactButton $target.Inside $false)
    if (!$direct -and !$target.Editor.Current.HasKeyboardFocus) { return 11 }
    if (!(Confirm-Action 'ready')) { return 11 }
    $target = Get-Target ''
    if (!$target) { return 11 }
    if ($direct) {
        if (!(Confirm-Action 'confirm')) { return 11 }
        $target = Get-Target ''
        if (!$target) { return 11 }
        $button = Get-CompactButton $target.Inside $false
        if (!$button) { return 11 }
        $button.Invoke()
        return 0
    }
    if (!$target.Editor.Current.HasKeyboardFocus -or $target.Value.Current.Value -cne '') { return 11 }
    $clicked = $false
    try {
        $target.Value.SetValue($job.text)
        for ($n = 0; $n -lt 8; $n++) {
            Start-Sleep -Milliseconds 150
            $target = Get-Target $job.text
            if (!$target) { return 17 }
            if ($command -and (Get-CompactButton $target.Elements $true)) { break }
            if (!$command -and $target.Send.Current.IsEnabled) { break }
        }
        if (!(Confirm-Action 'confirm')) { return 17 }
        $target = Get-Target $job.text
        if (!$target) { return 17 }
        if ($command) { $button = Get-CompactButton $target.Elements $true }
        elseif ($target.Send.Current.IsEnabled) { $button = $target.Send.GetCurrentPattern($invokePattern) }
        if (!$button -or $target.Value.Current.Value -cne $job.text) { return 17 }
        $button.Invoke()
        $clicked = $true
        return 0
    } finally {
        if (!$clicked) {
            $target = Get-Target $job.text
            if ($target -and $target.Value.Current.Value -ceq $job.text) { $target.Value.SetValue('') }
        }
    }
}

try {
    $windows = @(Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object {
        $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Path -match '\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\(ChatGPT|Codex)\.exe$'
    })
    if ($windows.Count -ne 1) { exit 10 }
    $handle = $windows[0].MainWindowHandle.ToInt64()
    if ($job.owner -and $job.owner -ne $handle) { exit 10 }
    $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle)
    exit (Invoke-VerifiedAction)
} catch { exit 10 }
