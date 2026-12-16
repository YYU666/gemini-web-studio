# Windows PowerShell 5.1, STA. Persistent warm JSON-lines pipe for desktop UIA.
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
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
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
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string format);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr data);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
    public static bool FocusWindow(IntPtr h) {
        if (h == IntPtr.Zero) return false;
        if (IsIconic(h)) ShowWindowAsync(h, 9);
        else ShowWindowAsync(h, 5);
        if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
        uint cur = GetCurrentThreadId();
        uint unused;
        IntPtr fg = GetForegroundWindow();
        uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out unused) : 0;
        uint targetThread = GetWindowThreadProcessId(h, out unused);
        bool attachedFg = false, attachedTarget = false;
        try {
            if (fgThread != 0 && fgThread != cur) attachedFg = AttachThreadInput(cur, fgThread, true);
            if (targetThread != 0 && targetThread != cur && targetThread != fgThread) attachedTarget = AttachThreadInput(cur, targetThread, true);
            BringWindowToTop(h);
            SetForegroundWindow(h);
        } finally {
            if (attachedTarget) AttachThreadInput(cur, targetThread, false);
            if (attachedFg) AttachThreadInput(cur, fgThread, false);
        }
        if (GetForegroundWindow() == h) return true;
        // Release Alt key to satisfy Windows foreground lock without opening menus.
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        BringWindowToTop(h);
        SetForegroundWindow(h);
        return GetForegroundWindow() == h;
    }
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
    public static string HtmlFragment;
    // CF_HTML offsets are byte offsets. Stop after EndFragment, before any
    // SourceURL, and decode only the fragment, never the surrounding document.
    static int Field(IntPtr data, int size, ref int pos, string prefix) {
        foreach (char c in prefix)
            if (pos >= size || Marshal.ReadByte(data,pos++) != c) throw new FormatException();
        int value = 0, digits = 0;
        while (pos < size && digits < 10) {
            int b = Marshal.ReadByte(data,pos);
            if (b == 13 || b == 10) break;
            if (prefix == "Version:" && b == 46) { pos++; continue; }
            if (b < 48 || b > 57) throw new FormatException();
            value = checked(value * 10 + b - 48);
            digits++; pos++;
        }
        if (pos < size && Marshal.ReadByte(data,pos) == 13) pos++;
        if (digits == 0 || pos >= size || Marshal.ReadByte(data,pos++) != 10) throw new FormatException();
        return value;
    }
    static string Fragment() {
        IntPtr data = GetClipboardData(RegisterClipboardFormat("HTML Format"));
        if (data == IntPtr.Zero) return null;
        ulong size = GlobalSize(data).ToUInt64();
        if (size < 64 || size > 8000000) return null;
        IntPtr p = GlobalLock(data);
        if (p == IntPtr.Zero) return null;
        try { return DecodeFragment(p,(int)size); }
        finally { GlobalUnlock(data); }
    }
    public static string DecodeFragment(IntPtr p, int size) {
        if (p == IntPtr.Zero || size < 64 || size > 8000000) return null;
        try {
            int i = 0, limit = Math.Min(size, 256);
            Field(p,limit,ref i,"Version:");
            int start = Field(p,limit,ref i,"StartHTML:");
            int end = Field(p,limit,ref i,"EndHTML:");
            int first = Field(p,limit,ref i,"StartFragment:");
            int last = Field(p,limit,ref i,"EndFragment:");
            if (i > start || first < start || last <= first || last > end || end > size) return null;
            byte[] bytes = new byte[last-first];
            Marshal.Copy(IntPtr.Add(p,first),bytes,0,bytes.Length);
            return new UTF8Encoding(false,true).GetString(bytes);
        } catch (FormatException) { return null; }
          catch (OverflowException) { return null; }
          catch (DecoderFallbackException) { return null; }
    }
    // Never inspect pre-existing clipboard data. Verify the writer while holding the lock.
    public static string ReadCopy(uint before, uint expectedPid) {
        HtmlFragment = null;
        if (before == GetClipboardSequenceNumber() || !OpenClipboard(IntPtr.Zero)) return null;
        try {
            uint pid;
            uint sequence = GetClipboardSequenceNumber();
            if (before == sequence ||
                GetWindowThreadProcessId(GetClipboardOwner(), out pid) == 0 || pid != expectedPid)
                return null;
            IntPtr data = GetClipboardData(13); // CF_UNICODETEXT
            if (data == IntPtr.Zero) return null;
            IntPtr text = GlobalLock(data);
            if (text == IntPtr.Zero) return null;
            string markdown;
            try { markdown = Marshal.PtrToStringUni(text); }
            finally { GlobalUnlock(data); }
            // Once either representation was read, never retry against a
            // later same-process copy if the original clipboard event changed.
            if (sequence != GetClipboardSequenceNumber() ||
                GetWindowThreadProcessId(GetClipboardOwner(), out pid) == 0 || pid != expectedPid) throw new InvalidOperationException();
            string fragment = Fragment();
            if (sequence != GetClipboardSequenceNumber() ||
                GetWindowThreadProcessId(GetClipboardOwner(), out pid) == 0 || pid != expectedPid) throw new InvalidOperationException();
            HtmlFragment = fragment;
            return markdown;
        } finally { CloseClipboard(); }
    }
}
'@

$desc = [System.Windows.Automation.TreeScope]::Descendants
$children = [System.Windows.Automation.TreeScope]::Children
$rawWalker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$verifiedSignatures = @{}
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
    $state = $pattern.Current.ExpandCollapseState
    if ($open) {
        $script:ownedMenuOpen = $true
        if ($state -ne [System.Windows.Automation.ExpandCollapseState]::Expanded) { $pattern.Expand() }
    } else {
        if ($state -ne [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $pattern.Collapse() }
        $script:ownedMenuOpen = $false
    }
    Start-Sleep -Milliseconds 150
}
function Ensure-Foreground([switch]$AllowEditFocus) {
    if ([Native]::GetForegroundWindow() -eq $handle) { return $true }
    if (!$window.Current.IsEnabled) { return $false }
    if ([Native]::FocusWindow($handle)) { return $true }
    $wp = $null
    if ($window.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) {
        if ($wp.Current.WindowVisualState -eq [System.Windows.Automation.WindowVisualState]::Minimized) {
            try { $wp.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Normal) } catch {}
        }
    }
    Start-Sleep -Milliseconds 120
    if ([Native]::FocusWindow($handle)) { return $true }
    try { [void](New-Object -ComObject WScript.Shell).AppActivate([int]$processId) } catch {}
    Start-Sleep -Milliseconds 150
    if ([Native]::GetForegroundWindow() -eq $handle) { return $true }
    if ($AllowEditFocus -and $edit -and (Blank-Input)) {
        try { $edit.SetFocus() } catch {}
        Start-Sleep -Milliseconds 150
    }
    return ([Native]::GetForegroundWindow() -eq $handle)
}
function Verify-Signature($path) {
    $fi = Get-Item -LiteralPath $path -ErrorAction Stop
    $key = "$path|$($fi.LastWriteTimeUtc.Ticks)|$($fi.Length)"
    if ($verifiedSignatures[$key]) { return }
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )CN=Google LLC(,|$)') { throw 'TARGET_UNTRUSTED' }
    $verifiedSignatures[$key] = $true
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
    $info = @{running=[bool]$running.Count; connected=$false; focused=$false; backgroundReady=$false; launched=$false; warm=$true; status='NOT_RUNNING'}
    if (!$exe) { $info.status = 'NOT_INSTALLED'; return $info }
    Verify-Signature $exe
    $script:recover = [bool]$request.recover
    $script:backgroundMode = [bool]$request.background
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
            Start-Sleep -Milliseconds 200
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
        if ($backgroundMode) {
            # Restore minimized window without stealing foreground focus.
            if ([Native]::IsIconic($handle)) {
                [void][Native]::ShowWindowAsync($handle, 4)
                Start-Sleep -Milliseconds 200
            }
        } else {
            [void](Ensure-Foreground)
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
                if (!$request.readOnly -and !$backgroundMode -and !$info.focused -and $window.Current.IsEnabled) {
                    $info.focused = Ensure-Foreground -AllowEditFocus
                }
                $info.backgroundReady = [bool]($window.Current.IsEnabled -and !$edit.Current.IsOffscreen -and ![Native]::IsIconic($handle))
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
        Start-Sleep -Milliseconds 150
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
    # Fast path: already on requested model (and level if requested) — zero UI toggle needed.
    $current = Current-Model
    $levels = @{ High='(高|High)'; Medium='(中等|Medium)'; Low='(低|Low)' }
    if ($current -match ('^(?:Gemini )?(?:4 )?' + $family + '(?: |$)')) {
        if (!$level) { return }
        $pat = if ($levels[$level]) { $levels[$level] } else { $level }
        if ($current -match (' ' + $pat + '$')) { return }
    }
    $picker = Find-ModelButton
    Expand-Control $picker
    try {
        $radios = @()
        for ($i = 0; $i -lt 25; $i++) {
            $radios = @(Find-Type $window RadioButton)
            if ($radios.Count) { break }
            Start-Sleep -Milliseconds 100
        }
        $radio = Require-One ($radios | Where-Object {
            $_.Current.Name -match ('(?:^| )4 ' + $family + '$')
        }) 'MODEL_NOT_FOUND'
        if ($radio.Current.ClassName -notmatch '\bng-star-inserted\b') { throw 'MODEL_NOT_FOUND' }
        if (!$radio.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) {
            Invoke-Control $radio
            for ($i = 0; $i -lt 25; $i++) {
                Start-Sleep -Milliseconds 100
                if ((Current-Model) -match ('^(?:Gemini )?(?:4 )?' + $family + '(?: |$)')) { break }
            }
        }
    } finally {
        if ((Find-Type $window RadioButton)) {
            try { Expand-Control $picker $false } catch {
                [void][Native]::PostMessage($handle, 0x0100, 0x1B, 0)
            }
        }
    }
    $current = Current-Model
    if ($current -notmatch ('^(?:Gemini )?(?:4 )?' + $family + '(?: |$)')) { throw 'MODEL_MISMATCH' }
    if ($level) {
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
function Has-BomEmbed($label) {
    $bom = [string][char]65279
    $token = $bom + $skill + $bom
    if (!$value -or !$value.Current.Value -or !$value.Current.Value.Contains($token)) { return $false }
    if ($label -isnot [System.Windows.Automation.AutomationElement]) { return $false }
    foreach ($walker in @([System.Windows.Automation.TreeWalker]::RawViewWalker, [System.Windows.Automation.TreeWalker]::ControlViewWalker)) {
        try {
            $prev = $walker.GetPreviousSibling($label)
            $next = $walker.GetNextSibling($label)
            if ($prev -and $next -and
                $prev.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and
                $next.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and
                $prev.Current.Name -ceq $bom -and $next.Current.Name -ceq $bom) {
                return $true
            }
        } catch {}
    }
    return $false
}
function Selected-Chip {
    if ((Find-Type $composer Menu) -or (Skill-Groups)) { return }
    $labels = @(Find-Label $edit $skill)
    if ($labels.Count -gt 1) { throw 'SKILL_AMBIGUOUS' }
    if (!$labels.Count) { return }
    $label = $labels[0]
    if (!$skill.Equals($label.Current.Name) -or $label.Current.IsOffscreen -or !$label.Current.IsEnabled) { return }
    # A menu option or a plain typed text run is not a selected Quill mention.
    $node = $label
    $mention = $false
    for ($i = 0; $node -and $i -lt 8; $i++) {
        if ((Control-Key $node) -ceq (Control-Key $edit)) {
            if ($mention -or (Has-BomEmbed $label)) { return Control-Key $label }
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
function Move-CaretToEnd {
    if ($edit -isnot [System.Windows.Automation.AutomationElement]) { return }
    try {
        $tp = $null
        if ($edit.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            $range = $tp.DocumentRange
            $end = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End
            $range.MoveEndpointByRange([System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start, $range, $end)
            $range.Select()
        }
    } catch {}
}
function Wait-Value($expectedVal, $maxSteps = 25) {
    for ($i = 0; $i -lt $maxSteps; $i++) {
        if ($value.Current.Value.Equals($expectedVal)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $value.Current.Value.Equals($expectedVal)
}
function Select-Skill {
    $script:chipKey = $script:mountedValue = $null
    $prefix = $skill.Substring(0,$skill.Length - 1)
    Assert-SkillContext
    if (!$backgroundMode) { $edit.SetFocus() }
    Assert-SkillContext
    Check-Empty
    if (Find-Label $edit $skill) { throw 'SKILL_AMBIGUOUS' }
    $script:ownedDraftDirty = $true
    $value.SetValue('#' + $prefix)
    if (!(Wait-Value ('#' + $prefix) 25)) { throw 'INPUT_CHANGED' }
    Assert-SkillContext
    $filter = '@' + $prefix
    $value.SetValue($filter)
    if (!(Wait-Value $filter 25)) { throw 'INPUT_CHANGED' }
    Move-CaretToEnd
    $selected = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 150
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
        if (!(Fresh-Chat)) {
            Invoke-Control (New-Button)
            Start-Sleep -Milliseconds 250
        }
        for ($i = 0; $i -lt 30; $i++) {
            try {
                Find-Composer
                if (Fresh-Chat) { break }
            } catch {
                # The old editor may disappear before the new one is published.
                if ($_.Exception.Message -ne 'INPUT_NOT_FOUND') { throw }
            }
            Start-Sleep -Milliseconds 150
        }
        if ($i -ge 30 -or !(Fresh-Chat)) { throw 'NEW_CHAT_UNCONFIRMED' }
        Check-Empty
    }
    $script:preExistingTileKeys = @(File-Tiles | ForEach-Object { Control-Key $_ })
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
function Test-AttachmentLabel($label, $file) {
    if ([string]::IsNullOrWhiteSpace($label) -or [string]::IsNullOrWhiteSpace($file)) { return $false }
    $trimmed = $label.Trim()
    $stem = [IO.Path]::GetFileNameWithoutExtension($file)
    if ($trimmed -ceq $file -or ($stem -and $trimmed -ceq $stem)) { return $true }
    # Gemini Desktop 1.27+ strips extensions and middle-truncates long stems with "..." or "…".
    if ($trimmed -cmatch '^(.{3,})(?:\.\.\.|…)(.{3,})$') {
        $prefix = $Matches[1]
        $suffix = $Matches[2]
        foreach ($target in @($file, $stem)) {
            if ($target -and ($prefix.Length + $suffix.Length) -lt $target.Length -and
                $target.StartsWith($prefix, [StringComparison]::Ordinal) -and
                $target.EndsWith($suffix, [StringComparison]::Ordinal)) {
                return $true
            }
        }
    }
    if ($trimmed -cmatch '^(.{6,})(?:\.\.\.|…)$') {
        $prefix = $Matches[1]
        foreach ($target in @($file, $stem)) {
            if ($target -and $prefix.Length -lt $target.Length -and
                $target.StartsWith($prefix, [StringComparison]::Ordinal)) {
                return $true
            }
        }
    }
    return $false
}
function Check-Files {
    $tiles = @(File-Tiles)
    if ($tiles.Count -ne $files.Count -or (Find-Type $composer ProgressBar)) { return $false }
    if (!$files.Count -and $composer.Current.ClassName -match 'with-file-preview') { return $false }
    $used = @{}
    foreach ($file in $files) {
        $stem = [IO.Path]::GetFileNameWithoutExtension($file)
        $ext = [IO.Path]::GetExtension($file).TrimStart('.')
        $matchedIndex = -1
        $matchCount = 0
        for ($ti = 0; $ti -lt $tiles.Count; $ti++) {
            $tile = $tiles[$ti]
            if ($tile.Current.ClassName -match 'error|failed|loading') { continue }
            $texts = @((Find-Type $tile Text) | ForEach-Object { $_.Current.Name } | Where-Object { ![string]::IsNullOrEmpty($_) })
            if (!$texts.Count) { continue }
            $ok = ($texts -ccontains $stem -and $ext -and $texts -contains $ext)
            if (!$ok) {
                foreach ($t in $texts) {
                    if (Test-AttachmentLabel $t $file) { $ok = $true; break }
                }
            }
            if ($ok) {
                $matchCount++
                if (!$used[$ti] -and $matchedIndex -lt 0) { $matchedIndex = $ti }
            }
        }
        if ($matchCount -lt 1 -or $matchedIndex -lt 0) { return $false }
        $used[$matchedIndex] = $true
    }
    return $true
}
function Rollback-OwnDraft {
    if ($invoked -or !$composer -or !$window) { return $false }
    if (!$ownedDialogOpen -and !$ownedMenuOpen -and !$ownedAttachmentAttempt -and !$ownedDraftDirty) { return $false }
    $cleaned = $false
    try {
        # 1. Cancel any open file dialog owned by this window if we opened it.
        if ($ownedDialogOpen) {
            foreach ($dlg in @(Find-Class $window '#32770' $children)) {
                $dh = [IntPtr]$dlg.Current.NativeWindowHandle
                if ($dh -and [Native]::GetAncestor($dh, 3) -eq $handle) {
                    [void][Native]::PostMessage($dh, 0x0111, 2, 0) # WM_COMMAND IDCANCEL
                    $cleaned = $true
                }
            }
            $script:ownedDialogOpen = $false
            Start-Sleep -Milliseconds 150
        }
        # 2. Close any open menu overlay inside composer/window that we opened.
        if ($ownedMenuOpen -or $ownedDraftDirty) {
            if ((Find-Type $window Menu) -or (Find-Type $window RadioButton)) {
                [void][Native]::PostMessage($handle, 0x0100, 0x1B, 0) # WM_KEYDOWN VK_ESCAPE
                Start-Sleep -Milliseconds 150
                $cleaned = $true
            }
            $script:ownedMenuOpen = $false
        }
        # 3. Remove ONLY attachment tiles added by THIS call (never pre-existing user tiles).
        if ($ownedAttachmentAttempt) {
            for ($attempt = 0; $attempt -lt 6; $attempt++) {
                $ownedTiles = @(File-Tiles | Where-Object { (Control-Key $_) -notin $preExistingTileKeys })
                if (!$ownedTiles.Count) { break }
                foreach ($tile in $ownedTiles) {
                    $closeBtns = @(Find-Type $tile Button | Where-Object {
                        $_.Current.IsEnabled -and !$_.Current.IsOffscreen
                    })
                    if ($closeBtns.Count) {
                        try {
                            $closeBtns[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
                            $cleaned = $true
                        } catch {}
                    }
                }
                Start-Sleep -Milliseconds 250
            }
            $script:ownedAttachmentAttempt = $false
        }
        # 4. Clear ONLY editor text written by THIS call (never pre-existing user draft).
        if ($ownedDraftDirty -and $value) {
            $value.SetValue('')
            $cleaned = $true
            for ($i = 0; $i -lt 30; $i++) {
                if (Blank-Input) { break }
                Start-Sleep -Milliseconds 100
            }
            $script:ownedDraftDirty = $false
        }
    } catch {}
    return $cleaned
}
function Attach-File($path) {
    Verify-Window
    if (!(Fresh-Chat) -or !(Check-Files)) { throw 'INPUT_CHANGED' }
    if ($skill) { Assert-Mounted $mountedValue } elseif (!(Blank-Input)) { throw 'INPUT_CHANGED' }
    if ((Find-Class $window '#32770' $children) -or !(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'ATTACHMENT_NOT_READY' }
    $script:ownedDialogOpen = $true
    $script:ownedAttachmentAttempt = $true
    # Prefer the composer's direct file selector button: works in pure background without opening a CDK menu or stealing focus.
    $direct = @(Find-Class $composer 'hidden-local-file-image-selector-button' | Where-Object {
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.IsEnabled
    })
    if ($direct.Count -eq 1) {
        $direct[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    } else {
        $tools = Require-One (Find-Label $composer @('上傳與工具','上传和工具','Uploads and tools','Upload and tools')) 'UPLOAD_CONTROL_NOT_FOUND'
        $upload = $null
        for ($tries = 0; $tries -lt 2 -and !$upload; $tries++) {
            Expand-Control $tools
            for ($i = 0; $i -lt 25; $i++) {
                $found = @(Find-Type $window MenuItem | Where-Object {
                    $_.Current.Name -match '^(上傳檔案|上传文件|Upload files)(\. |。|$)' -and !$_.Current.IsOffscreen
                })
                if ($found.Count -eq 1) { $upload = $found[0]; break }
                Start-Sleep -Milliseconds 100
            }
        }
        if (!$upload) { throw 'UPLOAD_CONTROL_NOT_FOUND' }
        Invoke-Control $upload
    }
    $dialog = $null
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 120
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
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 200
        if (!(Find-Class $window '#32770' $children)) {
            $script:ownedDialogOpen = $false
            if (Check-Files) { return @{ready=$true; file=$file} }
        }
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
        $prevFg = [IntPtr]::Zero
        $tookFocus = $false
        if ($backgroundMode) {
            $prevFg = [Native]::GetForegroundWindow()
            if ($prevFg -ne $handle) {
                if (!(Ensure-Foreground)) { throw 'FOCUS_FAILED' }
                $tookFocus = $true
            }
        }
        try {
            $edit.SetFocus()
            Assert-Mounted $mountedValue
            $script:expected = $promptText + ' ' + $mountedValue
            Insert-Prompt ($promptText + ' ')
        } finally {
            if ($tookFocus -and $prevFg -and $prevFg -ne $handle) {
                [void][Native]::SetForegroundWindow($prevFg)
            }
        }
    } else {
        if (!(Blank-Input)) { throw 'INPUT_CHANGED' }
        if (!$backgroundMode) { $edit.SetFocus() }
        if (!(Blank-Input)) { throw 'INPUT_CHANGED' }
        $script:ownedDraftDirty = $true
        $value.SetValue($promptText)
    }
    for ($i = 0; $i -lt 40; $i++) {
        if ($skill) {
            Assert-SkillContext
            if ((Selected-Chip) -cne $chipKey) { throw 'SKILL_MISMATCH' }
        }
        if ($value.Current.Value.Equals($expected) -and !(Find-Type $composer Menu) -and
            (Find-Label $composer $sendLabels)) { break }
        Start-Sleep -Milliseconds 150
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
    $script:ownedDraftDirty = $false
    $script:ownedAttachmentAttempt = $false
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
    $isRealElement = ($copyButton -is [System.Windows.Automation.AutomationElement])
    $before = [Native]::GetClipboardSequenceNumber()
    $pattern.Invoke()
    $firstPassLimit = if ($isRealElement) { 15 } else { 40 }
    for ($i = 0; $i -lt $firstPassLimit; $i++) {
        Start-Sleep -Milliseconds 100
        try { $text = [Native]::ReadCopy($before,$processId) }
        catch { throw 'MARKDOWN_UNAVAILABLE' }
        if ($text) {
            $after = Observe-Turn
            if (!$after.finished -or $after.turnId -cne $state.turnId -or $after.turn -cne $state.turn -or $after.signature -cne $state.signature) { throw 'TURN_CHANGED' }
            $state.fragments = $fragments
            $state.markdown = $text
            $state.html = [Native]::HtmlFragment
            $sha = [Security.Cryptography.SHA256]::Create()
            try {
                $bytes = [Text.Encoding]::UTF8.GetBytes($text.Replace("`r`n", "`n"))
                $state.sourceSha256 = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
            } finally { $sha.Dispose() }
            return $state
        }
    }
    # If Chromium blocked background clipboard write while unfocused on an unlocked desktop,
    # briefly activate Gemini only for the copy click and restore previous foreground immediately.
    if ($isRealElement -and [Native]::GetClipboardSequenceNumber() -eq $before -and [Native]::GetForegroundWindow() -ne $handle) {
        $prevFg = [Native]::GetForegroundWindow()
        if (Ensure-Foreground) {
            try {
                $before = [Native]::GetClipboardSequenceNumber()
                $pattern.Invoke()
                for ($i = 0; $i -lt 25; $i++) {
                    Start-Sleep -Milliseconds 100
                    try { $text = [Native]::ReadCopy($before,$processId) }
                    catch { throw 'MARKDOWN_UNAVAILABLE' }
                    if ($text) {
                        $after = Observe-Turn
                        if (!$after.finished -or $after.turnId -cne $state.turnId -or $after.turn -cne $state.turn -or $after.signature -cne $state.signature) { throw 'TURN_CHANGED' }
                        $state.fragments = $fragments
                        $state.markdown = $text
                        $state.html = [Native]::HtmlFragment
                        $sha = [Security.Cryptography.SHA256]::Create()
                        try {
                            $bytes = [Text.Encoding]::UTF8.GetBytes($text.Replace("`r`n", "`n"))
                            $state.sourceSha256 = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
                        } finally { $sha.Dispose() }
                        return $state
                    }
                }
            } finally {
                if ($prevFg -and $prevFg -ne $handle) { [void][Native]::FocusWindow($prevFg) }
            }
        }
    }
    throw 'MARKDOWN_UNAVAILABLE'
}
function Reset-Session {
    if ($locked) {
        try { $mutex.ReleaseMutex() } catch {}
        $script:locked = $false
    }
    if ($mutex) {
        try { $mutex.Dispose() } catch {}
        $script:mutex = $null
    }
    $script:files = @()
    $script:invoked = $false
    $script:recover = $false
    $script:backgroundMode = $false
    $script:skill = ''
    $script:skillContext = $null
    $script:chipKey = $null
    $script:mountedValue = $null
    $script:model = ''
    $script:promptText = ''
    $script:expected = ''
    $script:expectedId = $null
    $script:copyButton = $null
    $script:fragments = $null
    $script:ownedDraftDirty = $false
    $script:ownedDialogOpen = $false
    $script:ownedMenuOpen = $false
    $script:ownedAttachmentAttempt = $false
    $script:preExistingTileKeys = @()
}

$files = @()
$locked = $false
$invoked = $false
$recover = $false
$backgroundMode = $false
$ownedDraftDirty = $false
$ownedDialogOpen = $false
$ownedMenuOpen = $false
$ownedAttachmentAttempt = $false
$preExistingTileKeys = @()
try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $request = ConvertFrom-Json -InputObject $line
            if ($request.action -eq 'ping') {
                [Console]::WriteLine((ConvertTo-Json -InputObject @{ok=$true; warm=$true; pid=$PID} -Compress))
                continue
            }
            if ($request.action -eq 'end') {
                if (!$invoked) { [void](Rollback-OwnDraft) }
                Reset-Session
                [Console]::WriteLine((ConvertTo-Json -InputObject @{ok=$true} -Compress))
                continue
            }
            if ($request.action -eq 'connect') {
                Reset-Session
            } elseif (!$locked) {
                throw 'CHAT_BUSY'
            }
            if ($recover -and $request.action -notin 'connect','observe','copy') { throw 'READ_ONLY' }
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
            $wasInvoked = $invoked
            $rolledBack = $false
            if (!$wasInvoked) {
                $rolledBack = Rollback-OwnDraft
            }
            Reset-Session
            [Console]::WriteLine((ConvertTo-Json -InputObject @{error=$code; invoked=$wasInvoked; rolledBack=$rolledBack} -Compress))
        }
    }
} finally {
    Reset-Session
}
