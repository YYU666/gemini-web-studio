# Fake UIA tree. These tests never open a window or access the clipboard.
param([switch]$TableFixtures)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$scriptPath = Join-Path $PSScriptRoot '..\mcp\windows-turn.ps1'
function New-TestNode($className, $name, $id) {
    $node = [pscustomobject]@{
        Current = @{ClassName=$className; Name=$name; IsEnabled=$true; IsOffscreen=$false}
        Id=$id
    }
    Add-Member -InputObject $node -MemberType ScriptMethod -Name GetRuntimeId -Value { return @(1,$this.Id) }
    return $node
}
$composer = New-TestNode 'text-input-field' '' 1
$app = New-TestNode 'chat-app' '' 2
$history = New-TestNode 'chat-history' '' 11
$panel = New-TestNode 'markdown markdown-main-panel' '' 12
$snippet = New-TestNode 'code-block' '' 13
$otherCopy = New-TestNode 'mdc-icon-button' 'Copy' 14
$otherCopy.Current.ControlType = [System.Windows.Automation.ControlType]::Button
$question = New-TestNode 'query-content ng-star-inserted' '' 3
$response = New-TestNode 'response-container response-container-with-gpi' '' 4
$button = New-TestNode 'mdc-icon-button' 'Copy response' 5
$button.Current.ControlType = [System.Windows.Automation.ControlType]::Button
$copyLabels = @('Copy response')
$stopLabels = @('Stop response')
$promptText = 'question'
$skill = 'demo-skill'
$tree = @($question,$response)
$questionNodes = @(
    (New-TestNode 'cdk-visually-hidden screen-reader-user-query-label' 'repeated label' 6),
    (New-TestNode '' 'question' 7),
    (New-TestNode '' ' ' 8),
    (New-TestNode '' 'demo-skill' 9)
)
$bodyText = 'first answer'
Add-Member -InputObject $panel -MemberType ScriptMethod -Name FindAll -Value {
    if ($this.Nodes) { return $this.Nodes }
    return Find-Type $this Text
}
function Parent($node) {
    if ($node.Id -eq 14 -or $node.Id -eq 13) { return $snippet }
    return $response
}
function Find-Type($root,$type) {
    if ($root.Id -eq 2 -and $type -eq 'Group') { return $history }
    if ($root.Id -in 11,99 -and $type -eq 'Group') { return $tree }
    if ($root.Id -eq 3 -and $type -eq 'Text') { return $questionNodes }
    if ($root.Id -eq 4 -and $type -eq 'Group') { return $panel }
    if ($root.Id -eq 12 -and $type -eq 'Text') { return New-TestNode '' $bodyText 10 }
}
function Find-Label($root,$labels) {
    if ($labels -contains 'Copy') { $otherCopy }
    if ($labels -contains 'Copy response' -and $canCopy) { return $button }
    if ($labels -contains 'Stop response' -and $generating) { return $true }
    if ($labels -contains 'Continue response' -and $paused) { return $true }
}
if ((& $scriptPath).finished) { throw 'missing copy' }
$canCopy = $true
$generating = $true
if ((& $scriptPath).finished) { throw 'premature reply' }
$generating = $false
$paused = $true
if (!(& $scriptPath).interrupted) { throw 'continuation missed' }
$paused = $false
$valid = & $scriptPath
if (!$valid.finished -or $valid.turn -ne '1.3/1.5' -or !$valid.signature) { throw 'valid turn missed' }
$bodyText = 'changed answer'
if ((& $scriptPath).signature -eq $valid.signature) { throw 'stale signature' }
$promptText = 'unrelated'
if (!(& $scriptPath).changed) { throw 'unrelated question' }
$promptText = 'question'
$tree += $question
if (!(& $scriptPath).changed) { throw 'ambiguous question' }

$recover = $true
$windowKey = 'process/handle/start'
$tree = @($question,$response)
$live = & $scriptPath
if (!$live.finished -or $live.turnId -notmatch '^[a-f0-9]{64}$') { throw 'recovery missing' }
$expectedId = $live.turnId
$windowKey = 'changed'
if (!(& $scriptPath).changed) { throw 'reused handle' }
$windowKey = 'process/handle/start'
$history.Id = 99
if (!(& $scriptPath).changed) { throw 'changed conversation' }
$history.Id = 11
$next = New-TestNode 'query-content' '' 88
$tree += $next
if (!(& $scriptPath).changed) { throw 'new turn accepted' }
$expectedId = $null
if ((& $scriptPath).finished) { throw 'stale answer' }
$tree = @($response,$question)
if (!(& $scriptPath).changed) { throw 'misordered answers' }
$tree = @($question,$response)
$bodyText = 'Something went wrong.'
if (!(& $scriptPath).interrupted) { throw 'error as answer' }
$bodyText = ''
if ((& $scriptPath).finished) { throw 'blank answer' }
$bodyText = 'ok'
$button.Current.IsEnabled = $false
if ((& $scriptPath).finished) { throw 'disabled action' }
$button.Current.IsEnabled = $true
$button.Current.IsOffscreen = $true
if (!(& $scriptPath).finished) { throw 'offscreen footer' }
$liveFind = (Get-Command Find-Type).ScriptBlock
function Find-Type($root,$type) {
    if ($root.Id -eq 1 -and $type -eq 'Button') { return $stop }
    if ($root.Id -eq 4 -and $type -eq 'Button' -and $playing) { return $otherCopy }
    & $liveFind $root $type
}
foreach ($stop in @((New-TestNode 'stop-button' '' 15),(New-TestNode '' '停止產生 (Esc)' 16),(New-TestNode '' 'Stop generating (Esc)' 17))) {
    if ((& $scriptPath).finished) { throw 'localized stop missed' }
}
$stop = $null
$playing = $true
$snippet.Current.ClassName = 'lm-play-pause active-lock'
try { & $scriptPath; throw 'media accepted' } catch { if ($_.Exception.Message -ne 'MEDIA_RESPONSE_UNSUPPORTED') { throw } }
$playing = $false

if ($TableFixtures) {
    # Mimic GridPattern, GridItemPattern and the flat descendant order seen by
    # UIA. Serialize the actual windows-turn result at the bridge's wire depth.
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $desc = [System.Windows.Automation.TreeScope]::Descendants
    $grid = New-TestNode 'table' '' 100
    $grid.Current.ControlType = [System.Windows.Automation.ControlType]::Table
    $grid.Current.RowCount = 3
    $grid.Current.ColumnCount = 3
    Add-Member -InputObject $grid -MemberType ScriptMethod -Name GetCurrentPattern -Value { $this }
    Add-Member -InputObject $grid -MemberType ScriptMethod -Name GetItem -Value {
        param($r,$c)
        $this.Cells[$r * 3 + $c]
    }
    function Find-Type($root,$type) {
        if ($root.Id -eq 12 -and $type -eq 'Text') { return $panelText }
        if ($root.Id -eq 100 -and $type -eq 'Text') { return $panelText[1..($panelText.Count - 2)] }
        if ($root.Id -ge 101 -and $type -eq 'Text') { return $root.Pieces }
        & $liveFind $root $type
    }
    foreach ($case in 'left','right','merged','split','span','missing','flat') {
        $values = @('站点','数量','结果','北桥','15','','南桥','31','已完成')
        if ($case -eq 'right') { $values[4] = ''; $values[5] = '15' }
        if ($case -eq 'merged') { $values[7] = '31+已完成'; $values[8] = '' }
        if ($case -eq 'split') { $values[3] = '北+桥'; $values[8] = '已+完+成' }
        $seq = 300
        $cells = @()
        $panelText = @((New-TestNode '' '前文' 200))
        $panelText[0].Current.ControlType = [System.Windows.Automation.ControlType]::Text
        $nodes = @($panelText[0])
        if ($case -ne 'flat') { $nodes += $grid }
        for ($i = 0; $i -lt $values.Count; $i++) {
            $cell = New-TestNode 'td' '' (101 + $i)
            $cell.Current.Row = [math]::Floor($i / 3)
            $cell.Current.Column = $i % 3
            $cell.Current.RowSpan = $cell.Current.ColumnSpan = 1
            $cell.Current.ContainingGrid = $grid
            if ($case -eq 'span' -and $i -eq 4) { $cell.Current.ColumnSpan = 2 }
            Add-Member -InputObject $cell -MemberType ScriptMethod -Name GetCurrentPattern -Value { $this }
            $pieces = @(foreach ($word in $values[$i].Split('+')) {
                if (!$word) { continue }
                $piece = New-TestNode '' $word (++$seq)
                $piece.Current.ControlType = [System.Windows.Automation.ControlType]::Text
                $piece
            })
            Add-Member -InputObject $cell -MemberType NoteProperty -Name Pieces -Value $pieces
            $panelText += $pieces
            $nodes += $pieces
            $cells += $cell
        }
        if ($case -eq 'missing') { $cells[5] = $null }
        $tail = New-TestNode '' '后文' 201
        $tail.Current.ControlType = [System.Windows.Automation.ControlType]::Text
        $panelText += $tail
        $nodes += $tail
        Add-Member -InputObject $panel -MemberType NoteProperty -Name Nodes -Value $nodes -Force
        Add-Member -InputObject $grid -MemberType NoteProperty -Name Cells -Value $cells -Force
        try {
            $state = & $scriptPath
            $state.Remove('button')
        } catch {
            if ($_.Exception.Message -ne 'MARKDOWN_MISMATCH') { throw }
            $state = @{error='MARKDOWN_MISMATCH'}
        }
        $state.case = $case
        [Console]::WriteLine((ConvertTo-Json -InputObject $state -Depth 5 -Compress))
    }
    return
}

# Execute only the actual submission function against fake controls. No STA or OS invoke.
$path = Join-Path $PSScriptRoot '..\mcp\windows-uia.ps1'
$ast = [Management.Automation.Language.Parser]::ParseFile($path,[ref]$null,[ref]$null)
$functions = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -in 'Submit-Message','Require-One','Assert-Usable','Verify-Composition',
        'Assert-Mounted','Selected-Chip','Skill-Groups','Control-Key' }, $false)
foreach ($fn in $functions) { . ([scriptblock]::Create($fn.Extent.Text)) }
$invoked = $false
$sent = 0
$files = @()
$sendLabels = @('傳送訊息')
$sendNode = New-TestNode 'send-button' '傳送訊息' 22
$sendNode.Current.ControlType = [System.Windows.Automation.ControlType]::Button
Add-Member -InputObject $sendNode -MemberType ScriptMethod -Name GetCurrentPattern -Value { return $this }
Add-Member -InputObject $sendNode -MemberType ScriptMethod -Name Invoke -Value { $script:sent++ }
function Verify-Window {}
function Assert-SkillContext {}
function Parent($node) { if ($node.Id -eq 24) { return $edit } }
function Check-Files { return $true }
function Fresh-Chat { return $true }
function Current-Model { return 'Carbon 高' }
function Find-Label($root,$labels) {
    if ($labels -contains '傳送訊息') { return $sendNode }
    if ($labels -contains 'refmuse-智囊') { return $chip }
}
$model = 'Carbon 高'
$skill = 'refmuse-智囊'
$edit = New-TestNode 'edit' '' 23
$expected = 'question' + [char]10 + [char]65279 + $skill + [char]65279
$value = @{Current=@{Value=$expected}}
$chipKey = '1.24'
$chip = New-TestNode 'mention' 'refmuse-智囊-other' 24
try { Submit-Message; throw 'wrong skill sent' } catch { if ($_.Exception.Message -ne 'SKILL_MISMATCH') { throw } }
$chip.Current.Name = $skill
$sendNode.Current.ClassName = 'stop-button'
try { Submit-Message; throw 'stop sent' } catch { if ($_.Exception.Message -ne 'SEND_NOT_FOUND') { throw } }
$sendNode.Current.ClassName = 'send-button'
if (!(Submit-Message).invoked) { throw 'no send' }
try { Submit-Message; throw 'duplicate' } catch { if ($_.Exception.Message -ne 'ALREADY_SUBMITTED') { throw } }
if ($sent -ne 1) { throw 'send count' }
