# Load only bridge functions. Fake the UIA tree, focus, text insertion and clipboard boundary.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$path = Join-Path $PSScriptRoot '..\mcp\windows-uia.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]}, $false)) {
    . ([scriptblock]::Create($fn.Extent.Text))
}
# Compile production C# with every Win32 boundary replaced by memory-only functions.
$source = $ast.Find({param($n) $n -is [Management.Automation.Language.StringConstantExpressionAst] -and
    $n.Value -like '*class Native*'},$true).Value
$memory = @'
    public static uint seq = 1, writer = 17;
    public static int reads = 0;
    public static string typed = "";
    public static uint GetClipboardSequenceNumber() { return seq; }
    static IntPtr GetClipboardOwner() { return (IntPtr)4; }
    static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = writer; return 1; }
    static bool OpenClipboard(IntPtr h) { return true; }
    static bool CloseClipboard() { return true; }
    public static int htmlReads = 0;
    public static bool mutateSequence, mutateOwner;
    static uint RegisterClipboardFormat(string name) {
        if (name != "HTML Format") throw new Exception();
        return 1234;
    }
    static UIntPtr GlobalSize(IntPtr p) { throw new Exception(); }
    static IntPtr GetClipboardData(uint type) {
        if (type == 1234) {
            htmlReads++;
            if (mutateSequence) seq++;
            if (mutateOwner) writer++;
            return IntPtr.Zero;
        }
        if (type != 13) throw new Exception();
        reads++;
        return Marshal.StringToHGlobalUni("answer");
    }
    static IntPtr GlobalLock(IntPtr p) { return p; }
    static void GlobalUnlock(IntPtr p) { Marshal.FreeHGlobal(p); }
    static IntPtr GetForegroundWindow() { return (IntPtr)5; }
    static IntPtr GetAncestor(IntPtr h, uint flag) { return (IntPtr)5; }
    static bool GetGUIThreadInfo(uint thread, ref GuiInfo info) {
        info.active = (IntPtr)5; info.focus = (IntPtr)6; return true;
    }
    static IntPtr SendBounded(IntPtr h, uint msg, IntPtr ch, IntPtr flags, uint mode, uint ms, out IntPtr result) {
        if (h != (IntPtr)6 || msg != 0x102) throw new Exception();
        typed += (char)(int)ch;
        result = IntPtr.Zero;
        return (IntPtr)1;
    }
'@
$source = $source -replace '(?s)\[DllImport.*?(?=\[StructLayout)', $memory
$source = $source -replace '(?s)\[DllImport.*?out IntPtr result\);', ''
if ($source.Contains('DllImport') -or !$source.Contains('ReadCopy(')) { throw 'unsafe fixture' }
Add-Type -TypeDefinition $source
$handle = [IntPtr]5
$processId = 17
if ([Native]::InsertText($handle,17,'test',{ $false }) -or [Native]::typed) { throw 'focus changed' }
if ([Native]::InsertText($handle,18,'test',{ $true }) -or [Native]::typed) { throw 'process changed' }
if ([Native]::InsertText([IntPtr]7,17,'test',{ $true }) -or [Native]::typed) { throw 'window changed' }
function Node($id, $class, $name, $type='Group') {
    $n = [pscustomobject]@{Id=$id; Current=@{
        Name=$name; ClassName=$class; IsEnabled=$true; IsOffscreen=$false
        ControlType=[System.Windows.Automation.ControlType]::$type
        HasKeyboardFocus=$true
    }}
    Add-Member -InputObject $n -MemberType ScriptMethod -Name GetRuntimeId -Value { @(1,$this.Id) }
    Add-Member -InputObject $n -MemberType ScriptMethod -Name GetCurrentPattern -Value { return $this }
    Add-Member -InputObject $n -MemberType ScriptMethod -Name SetFocus -Value {}
    Add-Member -InputObject $n -MemberType ScriptMethod -Name Invoke -Value { $script:sent++ }
    return $n
}
function Verify-Window {}
function Current-Model { 'Carbon 高' }
function New-Button { $link }
function Parent($node) {
    if ($node.Id -eq $edit.Id) { return $composer }
    if ($node.Id -eq $composer.Id) { return $container }
    if ($node.Id -in 9,10) { return $edit }
}
function Find-Class($root,$class) { if ($root -eq $window -and $class -eq 'chat-app') { $app } }
function Find-Type($root,$type) {
    if ($root -eq $app -and $type -eq 'Edit') { $edit }
    if ($root -eq $container -and $type -eq 'Group') {
        $script:checks++
        if ($checks -ge 3 -and $case -ne 'neverReady') { $greeting }
    }
    if ($root -eq $group -and $type -eq 'MenuItem') {
        $option
        if ($case -eq 'duplicateOption') { $option }
    }
    if ($root -eq $composer -and $type -eq 'Menu' -and $menu) { $group }
}
function Find-Label($root,$labels) {
    if ($root -eq $composer -and $labels -contains 'Skills' -and $menu) { $group }
    if ($root -eq $composer -and $labels -contains 'Send' -and $edit.Current.Value) { $send }
    if ($root -eq $edit -and $labels -contains $name -and $mounted) {
        $chip
        if ($case -eq 'duplicateChip') { Node 10 'mention' $name Text }
    }
    if ($root -eq $app -and $labels -contains $name) { Node 20 'mention' $name Text }
}
function Invoke-Control($node) {
    if ($node -eq $link) { return }
    if ($node -ne $option -or $checks -lt 3) { throw 'early selection' }
    $script:selections++
    $script:menu = $case -eq 'menu'
    $script:mounted = $case -ne 'oldOnly'
    $edit.Current.Value = $token
    if ($case -eq 'plain') { $edit.Current.Value = '@' + $name }
    if ($case -eq 'hidden') { $chip.Current.IsOffscreen = $true }
    if ($case -eq 'fake') { $chip.Current.ClassName = 'at-mentions-v2-item' }
    if ($case -eq 'menuItem') { $chip.Current.ControlType = [System.Windows.Automation.ControlType]::MenuItem }
    if ($case -eq 'near') { $chip.Current.Name += '-plus' }
}
function Start-Sleep($Milliseconds) {
    if ([Native]::typed) {
        $script:writes++
        $edit.Current.Value = [Native]::typed + $edit.Current.Value
        [Native]::typed = ''
    }
}
$window = Node 1 'window' ''
$app = Node 2 'chat-app' ''
$container = Node 3 'container' ''
$composer = Node 4 'text-input-field' ''
$greeting = Node 12 'gem-segmented-button-row' ''
$link = Node 5 'gem-nav-list-item is-active' 'New chat'
$group = Node 6 'at-mentions-v2-group' 'Skills'
$name = 'refmuse-智囊'
$token = [string][char]65279 + $name + [char]65279
$option = Node 7 'at-mentions-v2-item' ($name + ', summary') MenuItem
$send = Node 8 'send-button' 'Send' Button
$sendLabels = @('Send')
$stopLabels = @('Stop')
$files = @()
$request = @{skill=$name; newChat=$true}
foreach ($case in 'ok','menu','fake','menuItem','oldOnly','duplicateOption','duplicateChip','near','hidden','plain',
    'neverReady','lostBeforeInput','changedEditor','changedGreeting','changedChat','lostBeforeSubmit','changedChip','hiddenBeforeSubmit') {
    $script:checks = $script:sent = $script:writes = $script:selections = 0
    $script:invoked = $script:mounted = $script:menu = $false
    $script:skill = $script:expected = ''
    $container.Id = 3
    $greeting.Id = 12
    $chip = Node 9 'mention' $name Text
    $edit = Node 11 'ql-editor' 'Gemini prompt' Edit
    $edit.Current.Value = ''
    $range = [pscustomobject]@{}
    Add-Member -InputObject $range -MemberType ScriptMethod -Name MoveEndpointByRange -Value {
        param($from,$other,$to)
        if ($from -ne 'End' -or $to -ne 'Start') { throw 'wrong insertion point' }
    }
    Add-Member -InputObject $range -MemberType ScriptMethod -Name Select -Value {}
    Add-Member -InputObject $edit -MemberType NoteProperty -Name DocumentRange -Value $range
    Add-Member -InputObject $edit -MemberType ScriptMethod -Name SetValue -Value {
        param($s)
        if ($s.Contains('question')) { $script:writes++ }
        $this.Current.Value = $s
        $script:menu = $s.StartsWith('@')
    }
    Find-Composer
    $code = ''
    try {
        $ready = Prepare-Chat $request
        if (!$ready.skillVerified -or !$mounted) { throw 'prepare returned without verified chip' }
        if ($case -eq 'lostBeforeInput') { $mounted = $false }
        if ($case -eq 'changedEditor') { $edit.Id++ }
        if ($case -eq 'changedGreeting') { $greeting.Id++ }
        if ($case -eq 'changedChat') { $container.Id++ }
        $composed = Compose-Message 'question'
        if (!$composed.skillVerified) { throw 'compose lost proof' }
        if ($case -eq 'lostBeforeSubmit') { $mounted = $false }
        if ($case -eq 'changedChip') { $chip.Id = 10 }
        if ($case -eq 'hiddenBeforeSubmit') { $chip.Current.IsOffscreen = $true }
        $null = Submit-Message
    } catch { $code = $_.Exception.Message }
    if ($case -eq 'ok') {
        if ($code -or $sent -ne 1 -or $writes -ne 1) { throw "positive: $code sent=$sent writes=$writes" }
    } else {
        if ($sent -or $code -notmatch '^(SKILL_[A-Z_]+|TURN_CHANGED|NEW_CHAT_UNCONFIRMED)$') { throw "$case failed: $code" }
        if ($case -notin 'lostBeforeSubmit','changedChip','hiddenBeforeSubmit' -and $writes) { throw "$case leaked prompt" }
    }
    Write-Output "$case sent=$sent writes=$writes $code"
}

# Invoke the production copy routine with a stable synthetic turn. A stale
# sequence and a different owner must both fail before GetClipboardData.
$copyLabels = @('Copy response')
$copyButton = Node 21 'copy' 'Copy response' Button
Add-Member -InputObject $copyButton -MemberType ScriptMethod -Name Invoke -Force -Value {
    if ($case -ne 'stale') { [Native]::seq++ }
}
function Observe-Turn {
    $script:observed++
    $state = @{finished=$true; turn='turn'; turnId='one'; signature='sig'}
    if ($case -eq 'switch' -and $observed -eq 2) { $state.turnId = 'two' }
    return $state
}
foreach ($case in 'stale','foreign','switch','sequenceChanged','ownerChanged','valid') {
    $observed = 0
    [Native]::writer = if ($case -eq 'foreign') { 42 } else { 17 }
    [Native]::reads = 0
    [Native]::htmlReads = 0
    [Native]::mutateSequence = $case -eq 'sequenceChanged'
    [Native]::mutateOwner = $case -eq 'ownerChanged'
    $code = ''
    try { $result = Copy-Response @{turn='turn';turnId='one';signature='sig'} }
    catch { $code = $_.Exception.Message }
    if ($case -in 'stale','foreign') {
        if ($code -ne 'MARKDOWN_UNAVAILABLE' -or [Native]::reads -or [Native]::htmlReads) { throw "bad clipboard: $case $code" }
    } elseif ($case -in 'sequenceChanged','ownerChanged') {
        if ($code -ne 'MARKDOWN_UNAVAILABLE' -or [Native]::reads -ne 1 -or [Native]::htmlReads -ne 1) { throw "mixed formats: $case" }
    } elseif ($case -eq 'switch') {
        if ($code -ne 'TURN_CHANGED') { throw "changed turn: $code" }
    } elseif ($code -or $result.markdown -cne 'answer' -or [Native]::reads -ne 1 -or [Native]::htmlReads -ne 1) { throw "copy failed: $code" }
    Write-Output "copy=$case reads=$([Native]::reads) $code"
}

# Root Cause 2: Real Gemini Desktop 1.27.4 attachment label matching & Check-Files.
$longBundle = 'gemini-context-79928228-1111-2222-3333-4452335bb5e7.md'
if (!(Test-AttachmentLabel 'gemini-con...52335bb5e7' $longBundle)) { throw 'middle truncated md missed' }
if (!(Test-AttachmentLabel 'gemini-con…52335bb5e7' $longBundle)) { throw 'unicode ellipsis md missed' }
if (!(Test-AttachmentLabel 'probe-bg2' 'probe-bg2.md')) { throw 'short stem-only md missed' }
if (!(Test-AttachmentLabel 'ctx-a1b2c3d4e5f6' 'ctx-a1b2c3d4e5f6.md')) { throw 'short ctx bundle missed' }
if (!(Test-AttachmentLabel 'creem_webhook.py' 'creem_webhook.py')) { throw 'exact filename missed' }
if (!(Test-AttachmentLabel 'very-long-name-pre...' 'very-long-name-prefix-suffix.md')) { throw 'end truncated missed' }
if (Test-AttachmentLabel 'gemini-con...9999999999' $longBundle) { throw 'wrong suffix accepted' }
if (Test-AttachmentLabel 'other-file' 'probe-bg2.md') { throw 'unrelated label accepted' }
if (Test-AttachmentLabel 'ab...cd' 'ab1234cd.md') { throw 'too-short prefix/suffix accepted' }

$tile1 = Node 41 'gem-attachment gds-label-l gem-attachment-tile lm-enabled' '' Group
$tile1Text = Node 42 '' 'gemini-con...52335bb5e7' Text
$tile1Close = Node 43 'mdc-icon-button' 'close gemini-con...52335bb5e7' Button
$tile1Closed = 0
Add-Member -InputObject $tile1Close -MemberType ScriptMethod -Name Invoke -Force -Value {
    $script:tile1Closed++
    $script:mockTiles = @($script:mockTiles | Where-Object { $_.Id -ne 41 })
}
$tile2 = Node 44 'gem-attachment gem-attachment-tile' '' Group
$tile2Text = Node 45 '' 'user-preexisting' Text
$tile2Close = Node 46 'mdc-icon-button' 'close user-preexisting' Button
$tile2Closed = 0
Add-Member -InputObject $tile2Close -MemberType ScriptMethod -Name Invoke -Force -Value {
    $script:tile2Closed++
    $script:mockTiles = @($script:mockTiles | Where-Object { $_.Id -ne 44 })
}
$mockTiles = @($tile1)
$mockProgress = $false
$origFindType = (Get-Command Find-Type).ScriptBlock
function Find-Type($root,$type) {
    if ($root -eq $composer -and $type -eq 'Group') { return $mockTiles }
    if ($root -eq $composer -and $type -eq 'ProgressBar') { if ($mockProgress) { return Node 49 'mat-mdc-progress-spinner' '正在載入附件' ProgressBar }; return }
    if ($root -eq $tile1 -and $type -eq 'Text') { if ($tile1HasText) { return $tile1Text }; return }
    if ($root -eq $tile1 -and $type -eq 'Button') { return $tile1Close }
    if ($root -eq $tile2 -and $type -eq 'Text') { return $tile2Text }
    if ($root -eq $tile2 -and $type -eq 'Button') { return $tile2Close }
    & $origFindType $root $type
}
$tile1HasText = $false
$files = @($longBundle)
$mockProgress = $true
if (Check-Files) { throw 'uploading tile accepted' }
$mockProgress = $false
if (Check-Files) { throw 'empty-text tile accepted' }
$tile1HasText = $true
if (!(Check-Files)) { throw 'middle-truncated ready tile rejected' }
$tile1.Current.ClassName = 'gem-attachment-tile error'
if (Check-Files) { throw 'error tile accepted' }
$tile1.Current.ClassName = 'gem-attachment gds-label-l gem-attachment-tile lm-enabled'

# Root Cause 3: Transactional Rollback-OwnDraft removes ONLY self-added tiles & draft.
$invoked = $false
$ownedDialogOpen = $false
$ownedMenuOpen = $false
$ownedAttachmentAttempt = $false
$ownedDraftDirty = $false
$mockTiles = @($tile2)
$preExistingTileKeys = @('1.44')
$edit.Current.Value = 'user draft'
# Pre-existing user draft/tile untouched when flags are false
if (Rollback-OwnDraft) { throw 'untouched draft reported cleaned' }
if ($tile2Closed -ne 0 -or $edit.Current.Value -cne 'user draft') { throw 'pre-existing user draft modified' }

# Self-added tile + own dirty draft ARE rolled back while pre-existing tile stays untouched
$mockTiles = @($tile2, $tile1)
$ownedAttachmentAttempt = $true
$ownedDraftDirty = $true
$edit.Current.Value = 'own failed draft'
if (!(Rollback-OwnDraft)) { throw 'own draft rollback returned false' }
if ($tile1Closed -ne 1 -or $tile2Closed -ne 0) { throw "wrong tiles closed: own=$tile1Closed user=$tile2Closed" }
if ($edit.Current.Value -cne '') { throw 'own draft not cleared' }

# Post-submit ($invoked = $true) NEVER rolls back
$invoked = $true
$mockTiles = @($tile1)
$ownedAttachmentAttempt = $true
$ownedDraftDirty = $true
$edit.Current.Value = 'submitted'
if (Rollback-OwnDraft) { throw 'post-submit rollback ran' }
if ($tile1Closed -ne 1 -or $edit.Current.Value -cne 'submitted') { throw 'post-submit state mutated' }
Write-Output 'attachments_and_rollback=ok'
