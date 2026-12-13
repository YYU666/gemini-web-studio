# Windows PowerShell 5.1, STA. One private JSON-lines pipe per MCP call.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Native {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flag);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr h, IntPtr a, string cls, string name);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")]
    public static extern IntPtr SetText(IntPtr h, int msg, IntPtr a, string text);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")]
    static extern IntPtr ReadText(IntPtr h, int msg, IntPtr a, StringBuilder b);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,int msg,int a,int b);
    public static string FileName(IntPtr h) {
        var b = new StringBuilder(32768);
        ReadText(h,13,(IntPtr)b.Capacity,b);
        return b.ToString();
    }
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr h);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint type);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
    [StructLayout(LayoutKind.Sequential)]
    struct GuiInfo {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW")]
    static extern IntPtr SendBounded(IntPtr h, uint msg, IntPtr ch, IntPtr flags, uint mode, uint ms, out IntPtr result);
    // Only send literal characters to the original focused HWND. No global
    // keystrokes, Enter key, clipboard or whole-editor Value replacement.
    public static bool InsertText(IntPtr window, uint pid, string text, Func<bool> editorFocused) {
        GuiInfo info = new GuiInfo();
        info.size = Marshal.SizeOf(info);
        IntPtr target = IntPtr.Zero;
        foreach (char ch in text) {
            uint owner;
            IntPtr result;
            if (!editorFocused() || GetForegroundWindow() != window || !GetGUIThreadInfo(0, ref info)
                || info.active != window || info.focus == IntPtr.Zero
                || GetAncestor(info.focus, 2) != window
                || GetWindowThreadProcessId(info.focus, out owner) == 0 || owner != pid
                || (target != IntPtr.Zero && target != info.focus)) return false;
            target = info.focus;
            if (SendBounded(target, 0x102, (IntPtr)(int)ch, (IntPtr)1, 2, 250, out result) == IntPtr.Zero)
                return false;
        }
        return true;
    }
    // Never inspect pre-existing clipboard data. Verify the writer while holding the lock.
    public static string ReadCopy(uint before, uint expectedPid) {
        if (before == GetClipboardSequenceNumber() || !OpenClipboard(IntPtr.Zero)) return null;
        try {
            uint pid;
            if (before == GetClipboardSequenceNumber() ||
                GetWindowThreadProcessId(GetClipboardOwner(), out pid) == 0 || pid != expectedPid)
                return null;
            IntPtr data = GetClipboardData(13); // CF_UNICODETEXT
            if (data == IntPtr.Zero) return null;
            IntPtr text = GlobalLock(data);
            if (text == IntPtr.Zero) return null;
            try { return Marshal.PtrToStringUni(text); }
            finally { GlobalUnlock(data); }
        } finally { CloseClipboard(); }
    }
}
'@

$desc = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
function Find-Property($root, $property, $value, $scope = $desc) {
    $test = [System.Windows.Automation.PropertyCondition]::new($property, $value)
    $root.FindAll($scope, $test)
}
function Find-Type($root, $type) {
    Find-Property $root ([System.Windows.Automation.AutomationElement]::ControlTypeProperty) ([System.Windows.Automation.ControlType]::$type)
}
function Find-Class($root, $name, $scope = $desc) {
    Find-Property $root ([System.Windows.Automation.AutomationElement]::ClassNameProperty) $name $scope
}
function Find-Label($root, $labels) {
    foreach ($label in $labels) {
        Find-Property $root ([System.Windows.Automation.AutomationElement]::NameProperty) $label
    }
}
function Parent($node) { [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($node) }
function Require-One($nodes, $code) {
    if (!$nodes -or @($nodes).Count -ne 1) { throw $code }
    @($nodes)[0]
}
function Assert-Usable($node) {
    if (!$node.Current.IsEnabled -or $node.Current.IsOffscreen) { throw 'CONTROL_UNAVAILABLE' }
}
function Invoke-Control($node) {
    Assert-Usable $node
    $node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Expand-Control($node, $open = $true) {
    Assert-Usable $node
    $pattern = $node.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($open) { $pattern.Expand() } else { $pattern.Collapse() }
    Start-Sleep -Milliseconds 400
}
function Find-Composer {
    $edits = @(Find-Type $app Edit | Where-Object {
        !$_.Current.IsPassword -and $_.Current.Name -in '請輸入 Gemini 提示詞','请输入 Gemini 提示词','输入 Gemini 提示','Enter a prompt for Gemini','Enter a prompt here','Gemini prompt'
    })
    $script:edit = Require-One $edits 'INPUT_NOT_FOUND'
    $parent = Parent $edit
    for ($i = 0; $i -lt 6; $i++) {
        if ($parent.Current.ClassName -cmatch '^text-input-field( |$)') {
            $script:composer = $parent
            $script:value = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            return
        }
        $parent = Parent $parent
    }
    throw 'INPUT_NOT_FOUND'
}
function Find-ModelButton {
    Require-One (Find-Type $composer Button | Where-Object {
        $_.Current.ClassName -match '\binput-area-switch\b'
    }) 'MODEL_PICKER_NOT_FOUND'
}
function Current-Model {
    $name = (Find-ModelButton).Current.Name
    if ($name -match '^開啟模式挑選器，目前為「([^」]+)」模式$' -or
        $name -match '^打开模式选择器，当前为[“「]([^”」]+)[”」]模式$' -or
        $name -match '^Open mode picker, current mode (?:is )?(.+)$') { return $Matches[1] }
    throw 'MODEL_UNRECOGNIZED'
}
function Verify-Window {
    $p = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if (!$p -or $p.Path -ne $exe -or $p.MainWindowHandle -ne $handle -or
        $window.Current.ProcessId -ne $processId -or $app.Current.ClassName -ne 'chat-app') { throw 'TARGET_CHANGED' }
    if (!$window.Current.IsEnabled) { throw 'WINDOW_BLOCKED' }
}
function Connect-Window($request) {
    $root = Join-Path $env:LOCALAPPDATA 'Google\Gemini'
    $paths = @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^app-\d+\.\d+\.\d+(\.\d+)?$' -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
        Sort-Object { [version]$_.Name.Substring(4) } -Descending |
        ForEach-Object { Join-Path $_.FullName 'Gemini.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    $running = @(Get-Process Gemini -ErrorAction SilentlyContinue | Where-Object { $_.Path -in $paths })
    $windows = @($running | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($windows.Count -gt 1) { throw 'AMBIGUOUS_TARGET' }
    $script:exe = $paths[0]
    if ($running.Count) { $script:exe = $running[0].Path }
    if ($windows.Count) { $script:exe = $windows[0].Path }
    if ($request.executable) {
        if ($request.executable -notin $paths -or ($running.Count -and $request.executable -ne $exe)) { throw 'TARGET_MISMATCH' }
        $script:exe = $request.executable
    }
    $info = @{running=[bool]$running.Count; connected=$false; focused=$false; launched=$false; status='NOT_RUNNING'}
    if (!$exe) { $info.status = 'NOT_INSTALLED'; return $info }
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )CN=Google LLC(,|$)') { throw 'TARGET_UNTRUSTED' }
    $script:recover = [bool]$request.recover
    if ($recover -and !$request.readOnly) { throw 'INVALID_MODE' }
    if (!$request.readOnly -or $recover) {
        $script:mutex = [Threading.Mutex]::new($false, 'Local\GeminiWebStudio.Desktop')
        try { $script:locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $script:locked = $true }
        if (!$locked) { throw 'CHAT_BUSY' }
    }
    if (!$request.readOnly) {
        if (!$running.Count) {
            Start-Process -FilePath $exe
            $info.launched = $true
        }
        for ($i = 0; !$windows.Count -and $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 250
            $windows = @(Get-Process Gemini -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
        }
    }
    if (!$windows.Count) {
        if ($info.running -or $info.launched) { $info.status = 'WINDOW_UNAVAILABLE' }
        return $info
    }
    $p = Require-One $windows 'AMBIGUOUS_TARGET'
    $script:processId = $p.Id
    $script:handle = $p.MainWindowHandle
    $script:windowKey = "$processId/$handle/$($p.StartTime.ToFileTimeUtc())"
    $script:window = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($window.Current.ClassName -ne 'Chrome_WidgetWin_1' -or $window.Current.ProcessId -ne $processId) { throw 'TARGET_MISMATCH' }
    $info.running = $true
    $info.processId = $processId
    if (!$request.readOnly) {
        if ([Native]::IsIconic($handle)) { [void][Native]::ShowWindowAsync($handle,9) }
        else { [void][Native]::ShowWindowAsync($handle,5) }
        [void][Native]::SetForegroundWindow($handle)
        Start-Sleep -Milliseconds 300
        if ([Native]::GetForegroundWindow() -ne $handle -and $window.Current.IsEnabled) {
            [void](New-Object -ComObject WScript.Shell).AppActivate([int]$processId)
            Start-Sleep -Milliseconds 200
        }
    }
    $info.focused = [Native]::GetForegroundWindow() -eq $handle
    $info.status = 'DESKTOP_NOT_READY'
    for ($i = 0; $i -lt 40; $i++) {
        $apps = @(Find-Class $window 'chat-app')
        if ($apps.Count -gt 1) { throw 'AMBIGUOUS_TARGET' }
        if ($apps.Count) {
            $script:app = $apps[0]
            try {
                Find-Composer
                $info.currentModel = Current-Model
                if (!$request.readOnly -and !$info.focused -and $window.Current.IsEnabled -and (Blank-Input)) {
                    $edit.SetFocus()
                    Start-Sleep -Milliseconds 250
                    $info.focused = [Native]::GetForegroundWindow() -eq $handle
                }
                $info.connected = $true
                $info.status = 'READY'
                $info.shareScreenAvailable = [bool](Find-Label $composer @('分享螢幕畫面','分享屏幕','共享屏幕','Share screen'))
                return $info
            } catch {
                if ($request.readOnly -or $i -eq 39) {
                    if ($_.Exception.Message -cmatch '^[A-Z_]{3,50}$') { $info.status = $_.Exception.Message }
                    break
                }
            }
        }
        if ($request.readOnly) { break }
        Start-Sleep -Milliseconds 250
    }
    return $info
}

$sendLabels = @('傳送訊息','發送訊息','发送消息','傳送','发送','Send message','Send')
$stopLabels = @('停止回覆','停止生成','停止回應','停止回答','停止回复','停止產生','停止响应','停止','Stop','Stop response','Stop generating','Stop generating response')
function Check-Empty {
    if (Find-Label $composer $stopLabels) { throw 'CHAT_BUSY' }
    if ($composer.Current.ClassName -match 'with-file-preview' -or (Find-Type $composer Menu) -or
        (Find-Label $composer $sendLabels) -or !(Blank-Input)) { throw 'UNSENT_DRAFT' }
}
function Blank-Input {
    $s = $value.Current.Value
    if ([string]::IsNullOrEmpty($s) -or $s -ceq "`n") { return $true }
    # Quill exposes the placeholder as a separate Text node plus a line break.
    $placeholder = $s.TrimEnd([char]10,[char]13)
    return ($placeholder -cin '問問 Gemini','询问 Gemini','问问 Gemini','Ask Gemini' -and
        $s.Length -gt $placeholder.Length -and [bool](Find-Label $edit $placeholder))
}
function New-Button {
    Require-One (Find-Label $app @('新對話','新对话','发起新对话','New chat') | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Hyperlink -and $_.Current.ClassName -match '\bgem-nav-list-item\b'
    }) 'NEW_CHAT_NOT_FOUND'
}
function Fresh-Chat([switch]$Identity) {
    $link = New-Button
    if ($link.Current.ClassName -notmatch '\bis-active\b') { return $false }
    if (Find-Type $app Group | Where-Object { $_.Current.ClassName -match '(^| )(query-content|response-container)( |$)' }) { return $false }
    $greetings = @(Find-Type (Parent $composer) Group | Where-Object { $_.Current.ClassName -match '\bgem-segmented-button-row\b' })
    if ($greetings.Count -ne 1 -or (Find-Label $app $copyLabels)) { return $false }
    if ($Identity) {
        Assert-Usable $greetings[0]
        return (Control-Key $link) + '/' + (Control-Key $greetings[0])
    }
    return $true
}
function Select-Model($requested) {
    if (!$requested) { return }
    if ($requested -notmatch '^(?:Gemini )?(?:4 )?(Carbon|Neon|Hydrogen)(?: (High|Medium|Low|高|中等|低))?$') { throw 'MODEL_NOT_FOUND' }
    $family = $Matches[1]
    $level = $Matches[2]
    $picker = Find-ModelButton
    Expand-Control $picker
    try {
        $radio = Require-One (Find-Type $window RadioButton | Where-Object {
            $_.Current.Name -match ('(?:^| )4 ' + $family + '$')
        }) 'MODEL_NOT_FOUND'
        if ($radio.Current.ClassName -notmatch '\bng-star-inserted\b') { throw 'MODEL_NOT_FOUND' }
        if (!$radio.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) {
            Invoke-Control $radio
            Start-Sleep -Milliseconds 600
        }
    } finally {
        if ((Find-Type $window RadioButton)) { Expand-Control $picker $false }
    }
    $current = Current-Model
    if ($current -notmatch ('^(?:Gemini )?(?:4 )?' + $family + '(?: |$)')) { throw 'MODEL_MISMATCH' }
    if ($level) {
        $levels = @{ High='(高|High)'; Medium='(中等|Medium)'; Low='(低|Low)' }
        $pattern = $levels[$level]
        if (!$pattern) { $pattern = $level }
        if ($current -notmatch (' ' + $pattern + '$')) { throw 'MODEL_LEVEL_MISMATCH' }
    }
}
function Control-Key($node) {
    $key = $node.GetRuntimeId() -join '.'
    if (!$key) { throw 'SKILL_CONTEXT_CHANGED' }
    return $key
}
function Skill-Context {
    Verify-Window
    $live = Require-One (Find-Class $window 'chat-app') 'SKILL_CONTEXT_CHANGED'
    if ((Control-Key $live) -cne (Control-Key $app)) { throw 'SKILL_CONTEXT_CHANGED' }
    Find-Composer
    Assert-Usable $edit
    Assert-Usable $composer
    $chat = Fresh-Chat -Identity
    if (!$chat) { throw 'TURN_CHANGED' }
    if (Find-Label $composer $stopLabels) { throw 'CHAT_BUSY' }
    return @((Control-Key $live),$chat,(Control-Key (Parent $composer)),
        (Control-Key $composer),(Control-Key $edit)) -join '/'
}
function Assert-SkillContext {
    if (!$skillContext -or (Skill-Context) -cne $skillContext) { throw 'SKILL_CONTEXT_CHANGED' }
    if ((Current-Model) -cne $model) { throw 'MODEL_MISMATCH' }
}
function Skill-Groups {
    Find-Label $composer @('技能','Skills') | Where-Object {
        $_.Current.ClassName -match '\bat-mentions-v2-group\b' -and !$_.Current.IsOffscreen
    }
}
function Selected-Chip {
    if ((Find-Type $composer Menu) -or (Skill-Groups)) { return }
    $labels = @(Find-Label $edit $skill)
    if ($labels.Count -gt 1) { throw 'SKILL_AMBIGUOUS' }
    if (!$labels.Count) { return }
    $label = $labels[0]
    if (!$skill.Equals($label.Current.Name) -or $label.Current.IsOffscreen -or !$label.Current.IsEnabled) { return }
    # A menu option or a matching text run is not a selected Quill mention.
    $node = $label
    $mention = $false
    for ($i = 0; $node -and $i -lt 8; $i++) {
        if ((Control-Key $node) -ceq (Control-Key $edit)) {
            if ($mention) { return Control-Key $label }
            return
        }
        if ($node.Current.IsOffscreen -or !$node.Current.IsEnabled -or
            $node.Current.ControlType -in [System.Windows.Automation.ControlType]::MenuItem,
                [System.Windows.Automation.ControlType]::Menu,[System.Windows.Automation.ControlType]::ListItem -or
            $node.Current.ClassName -match '\bat-mentions-v2-|\b(menu|option)\b') { return }
        if ($node.Current.ClassName -match '\b(mention|chip)\b') { $mention = $true }
        $node = Parent $node
    }
}
function Assert-Mounted($content) {
    Assert-SkillContext
    if (!$chipKey -or (Selected-Chip) -cne $chipKey -or !$value.Current.Value.Equals($content)) {
        throw 'SKILL_MISMATCH'
    }
}
function Select-Skill {
    $script:chipKey = $script:mountedValue = $null
    $prefix = $skill.Substring(0,$skill.Length - 1)
    Assert-SkillContext
    $edit.SetFocus()
    Assert-SkillContext
    Check-Empty
    if (Find-Label $edit $skill) { throw 'SKILL_AMBIGUOUS' }
    $value.SetValue('#' + $prefix)
    Start-Sleep -Milliseconds 350
    Assert-SkillContext
    if (!$value.Current.Value.Equals('#' + $prefix)) { throw 'INPUT_CHANGED' }
    $filter = '@' + $prefix
    $value.SetValue($filter)
    $selected = $false
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 200
        Assert-SkillContext
        if ($selected) {
            $key = Selected-Chip
            if (!$key) { continue }
            $actual = $value.Current.Value
            $token = [string][char]65279 + $skill + [char]65279
            if (!$actual.TrimEnd([char]32,[char]10,[char]13).Equals($token)) { throw 'SKILL_MISMATCH' }
            $script:mountedValue = $actual
            $script:chipKey = $key
            Assert-Mounted $mountedValue
            return
        }
        if (!$value.Current.Value.Equals($filter)) { throw 'INPUT_CHANGED' }
        $groups = @(Skill-Groups)
        if ($groups.Count -gt 1) { throw 'SKILL_AMBIGUOUS' }
        if (!$groups.Count) { continue }
        $options = @(Find-Type $groups[0] MenuItem | Where-Object {
            $_.Current.ClassName -match '\bat-mentions-v2-item\b' -and
            $_.Current.Name -cmatch ('^' + [regex]::Escape($skill) + '(?:, |，|$)')
        })
        if ($options.Count -gt 1) { throw 'SKILL_AMBIGUOUS' }
        if (!$options.Count) { continue }
        Assert-SkillContext
        if (!$value.Current.Value.Equals($filter)) { throw 'INPUT_CHANGED' }
        Invoke-Control $options[0]
        $selected = $true
    }
    if (!$selected) { throw 'SKILL_NOT_FOUND' }
    throw 'SKILL_UNCONFIRMED'
}
function Prepare-Chat($request) {
    Verify-Window
    Check-Empty
    if ($request.newChat) {
        Invoke-Control (New-Button)
        Start-Sleep -Milliseconds 750
        for ($i = 0; $i -lt 20; $i++) {
            try {
                Find-Composer
                if (Fresh-Chat) { break }
            } catch {
                # The old editor may disappear before the new one is published.
                if ($_.Exception.Message -ne 'INPUT_NOT_FOUND') { throw }
            }
            Start-Sleep -Milliseconds 250
        }
        if ($i -ge 20 -or !(Fresh-Chat)) { throw 'NEW_CHAT_UNCONFIRMED' }
        Check-Empty
    }
    $script:skill = [string]$request.skill
    if ($skill) { $script:skillContext = Skill-Context }
    Select-Model $request.model
    $script:model = Current-Model
    if ($skill) { Select-Skill } else { Check-Empty }
    return @{fresh=$request.newChat; currentModel=$model; modelVerified=$true; skill=$skill; skillVerified=[bool]$skill}
}
function File-Tiles {
    Find-Type $composer Group | Where-Object { $_.Current.ClassName -match '\bgem-attachment-tile\b' }
}
function Check-Files {
    $tiles = @(File-Tiles)
    if ($tiles.Count -ne $files.Count -or (Find-Type $composer ProgressBar)) { return $false }
    if (!$files.Count -and $composer.Current.ClassName -match 'with-file-preview') { return $false }
    foreach ($file in $files) {
        $stem = [IO.Path]::GetFileNameWithoutExtension($file)
        $ext = [IO.Path]::GetExtension($file).TrimStart('.')
        $match = @($tiles | Where-Object {
            $texts = @((Find-Type $_ Text) | ForEach-Object { $_.Current.Name })
            ($texts -ccontains $file -or ($texts -ccontains $stem -and $texts -contains $ext)) -and
                $_.Current.ClassName -notmatch 'error|failed|loading'
        })
        if ($match.Count -ne 1) { return $false }
    }
    return $true
}
function Attach-File($path) {
    Verify-Window
    if (!(Fresh-Chat) -or !(Check-Files)) { throw 'INPUT_CHANGED' }
    if ($skill) { Assert-Mounted $mountedValue } elseif (!(Blank-Input)) { throw 'INPUT_CHANGED' }
    if ((Find-Class $window '#32770' $children) -or !(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'ATTACHMENT_NOT_READY' }
    $tools = Require-One (Find-Label $composer @('上傳與工具','上传和工具','Uploads and tools','Upload and tools')) 'UPLOAD_CONTROL_NOT_FOUND'
    Expand-Control $tools
    $upload = Require-One (Find-Type $window MenuItem | Where-Object {
        $_.Current.Name -match '^(上傳檔案|上传文件|Upload files)(\. |。|$)'
    }) 'UPLOAD_CONTROL_NOT_FOUND'
    Invoke-Control $upload
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 200
        $dialog = Find-Class $window '#32770' $children
        if ($dialog) { break }
    }
    $dialog = Require-One $dialog 'PICKER_NOT_FOUND'
    $h = [IntPtr]$dialog.Current.NativeWindowHandle
    if (!$h -or (Get-Process -Id $dialog.Current.ProcessId).Path -ne $exe -or
        [Native]::GetAncestor($h,3) -ne $handle) { throw 'PICKER_MISMATCH' }
    # Operate only on the owned common dialog's filename edit and Open button.
    $box = [Native]::GetDlgItem($h,1148)
    if (!$box) { throw 'PICKER_MISMATCH' }
    $combo = [Native]::FindWindowEx($box,0,'ComboBox',$null)
    if (!$combo) { throw 'PICKER_MISMATCH' }
    $field = [Native]::FindWindowEx($combo,0,'Edit',$null)
    $open = [Native]::GetDlgItem($h,1)
    if (!$field -or !$open -or [Native]::FileName($field)) { throw 'PICKER_MISMATCH' }
    if (![Native]::SetText($field,12,0,$path) -or ![Native]::FileName($field).Equals($path) -or
        ![Native]::PostMessage($open,245,0,0)) { throw 'PICKER_MISMATCH' }
    $file = [IO.Path]::GetFileName($path)
    $script:files += $file
    for ($i = 0; $i -lt 90; $i++) {
        Start-Sleep -Milliseconds 250
        if (!(Find-Class $window '#32770' $children) -and (Check-Files)) { return @{ready=$true; file=$file} }
    }
    throw 'ATTACHMENT_NOT_READY'
}

function Verify-Composition {
    Verify-Window
    if (!(Fresh-Chat)) { throw 'TURN_CHANGED' }
    if ((Current-Model) -cne $model) { throw 'MODEL_MISMATCH' }
    if (!(Check-Files)) { throw 'ATTACHMENT_NOT_READY' }
    if (!$expected -or !$value.Current.Value.Equals($expected) -or (Find-Type $composer Menu)) { throw 'INPUT_INCOMPLETE' }
    if (Find-Label $composer $stopLabels) { throw 'CHAT_BUSY' }
    if ($skill) { Assert-Mounted $expected }
}
function Insert-Prompt($text) {
    # Collapse the selection at the document start so the existing chip stays intact.
    if ($text -match '[\x00-\x08\x0b-\x1f]') { throw 'INPUT_INCOMPLETE' }
    $range = $edit.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange
    $start = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start
    $range.MoveEndpointByRange([System.Windows.Automation.Text.TextPatternRangeEndpoint]::End,$range,$start)
    $range.Select()
    Assert-Mounted $mountedValue
    $focused = [Func[bool]]{ $edit.Current.HasKeyboardFocus }
    if (![Native]::InsertText($handle,$processId,$text,$focused)) { throw 'INPUT_CHANGED' }
}
function Compose-Message($text) {
    Verify-Window
    if (!(Fresh-Chat) -or !(Check-Files)) { throw 'INPUT_CHANGED' }
    $script:promptText = $text.Replace("`r`n", "`n")
    $script:expected = $promptText
    if ($skill) {
        Assert-Mounted $mountedValue
        $edit.SetFocus()
        Assert-Mounted $mountedValue
        $script:expected = $promptText + ' ' + $mountedValue
        Insert-Prompt ($promptText + ' ')
    } else {
        if (!(Blank-Input)) { throw 'INPUT_CHANGED' }
        $edit.SetFocus()
        if (!(Blank-Input)) { throw 'INPUT_CHANGED' }
        $value.SetValue($promptText)
    }
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 250
        if ($skill) {
            Assert-SkillContext
            if ((Selected-Chip) -cne $chipKey) { throw 'SKILL_MISMATCH' }
        }
        if ($value.Current.Value.Equals($expected) -and !(Find-Type $composer Menu) -and
            (Find-Label $composer $sendLabels)) { break }
    }
    Verify-Composition
    return @{verified=$true; files=$files.Count; model=$model; skill=$skill; skillVerified=[bool]$skill}
}
function Submit-Message {
    if ($invoked) { throw 'ALREADY_SUBMITTED' }
    $send = Require-One (Find-Label $composer $sendLabels | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and !$_.Current.IsOffscreen
    }) 'SEND_NOT_FOUND'
    Verify-Composition
    Assert-Usable $send
    $pattern = $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ($send.Current.Name -notin $sendLabels -or $send.Current.ClassName -match '\bstop-button\b') { throw 'SEND_NOT_FOUND' }
    if ($skill) { Assert-Mounted $expected }
    $script:invoked = $true
    $pattern.Invoke()
    return @{invoked=$true}
}
$copyLabels = @('複製回覆','複製回應','複製回答','复制回答','复制回复','复制响应','複製答案','复制答案','Copy response','Copy answer')
function Observe-Turn {
    if (!$invoked -and !$recover) { throw 'SUBMISSION_UNCONFIRMED' }
    Verify-Window
    if ($recover -and (!$expectedId) -and (!(Blank-Input) -or $composer.Current.ClassName -match 'with-file-preview')) {
        throw 'UNSENT_DRAFT'
    }
    $state = & (Join-Path $PSScriptRoot 'windows-turn.ps1')
    $script:copyButton = $state.button
    $script:fragments = $state.fragments
    $state.Remove('fragments')
    $state.Remove('button')
    return $state
}
function Copy-Response($request) {
    $state = Observe-Turn
    if (!$state.finished -or $request.turnId -cne $state.turnId -or $request.turn -cne $state.turn -or $request.signature -cne $state.signature) { throw 'TURN_CHANGED' }
    # A response can end below the viewport. Only invoke the verified footer by identity.
    $pattern = $copyButton.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if (!$copyButton.Current.IsEnabled -or $copyButton.Current.Name -notin ($copyLabels + @('複製','复制','Copy'))) { throw 'MARKDOWN_UNAVAILABLE' }
    $before = [Native]::GetClipboardSequenceNumber()
    $pattern.Invoke()
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 100
        $text = [Native]::ReadCopy($before,$processId)
        if ($text) {
            $after = Observe-Turn
            if (!$after.finished -or $after.turnId -cne $state.turnId -or $after.turn -cne $state.turn -or $after.signature -cne $state.signature) { throw 'TURN_CHANGED' }
            $state.fragments = $fragments
            $state.markdown = $text
            $sha = [Security.Cryptography.SHA256]::Create()
            try {
                $bytes = [Text.Encoding]::UTF8.GetBytes($text.Replace("`r`n", "`n"))
                $state.sourceSha256 = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
            } finally { $sha.Dispose() }
            return $state
        }
    }
    throw 'MARKDOWN_UNAVAILABLE'
}

$files = @()
$locked = $false
$invoked = $false
try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        try {
            $request = ConvertFrom-Json -InputObject $line
            if ($request.action -ne 'connect' -and !$locked) { throw 'CHAT_BUSY' }
            if ($recover -and $request.action -notin 'observe','copy') { throw 'READ_ONLY' }
            $expectedId = $request.turnId
            $reply = switch ($request.action) {
                'connect' { Connect-Window $request }
                'prepare' { Prepare-Chat $request }
                'attach' { Attach-File $request.file }
                'compose' { Compose-Message $request.prompt }
                'submit' { Submit-Message }
                'observe' { Observe-Turn }
                'copy' { Copy-Response $request }
                default { throw 'UNKNOWN_ACTION' }
            }
            [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 5))
        } catch {
            $code = $_.Exception.Message
            if ($code -cnotmatch '^[A-Z_]{3,50}$') { $code = 'UIA_CONTROL_ERROR' }
            [Console]::WriteLine((ConvertTo-Json -InputObject @{error=$code; invoked=$invoked} -Compress))
            break
        }
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
