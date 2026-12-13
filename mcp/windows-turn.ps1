# Read control structure first. Only access the newest query and its own answer.
function Digest($text) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
function Runtime-Key($element) { return ($element.GetRuntimeId() -join '.') }
$pending = @{finished=$false; phase='query'}
$histories = @(Find-Type $app Group | Where-Object { $_.Current.ClassName -match '(^| )chat-history( |$)' })
if (!$histories.Count) { return $pending }
if ($histories.Count -ne 1) { return @{changed=$true} }
$history = $histories[0]
$groups = @(Find-Type $history Group)
$items = @($groups | Where-Object { $_.Current.ClassName -match '(^| )(query-content|response-container)( |$)' })
if (!$items.Count) { return $pending }
# Reject missing/mixed pairs and extra candidates. A last query alone is still pending.
for ($i = 0; $i -lt $items.Count; $i++) {
    $kind = if ($i % 2) { 'response-container' } else { 'query-content' }
    if ($items[$i].Current.ClassName -notmatch "(^| )$kind( |$)") { return @{changed=$true} }
}
if (!$recover -and $items.Count -gt 2) { return @{changed=$true} }
$hasBody = ($items.Count % 2 -eq 0)
$query = if ($hasBody) { $items[-2] } else { $items[-1] }
# Recovery needs only opaque control identities. Never return the question or inspect older text.
if (!$recover) {
    $parts = @(Find-Type $query Text | Where-Object {
        $_.Current.ClassName -notmatch '\bscreen-reader-user-query-label\b'
    } | ForEach-Object { $_.Current.Name })
    $queryText = (($parts -join '') -replace '\s+', ' ').Trim()
    if (!$queryText) { return $pending }
    $sentText = $promptText
    if ($skill) {
        if ($parts -cnotcontains $skill) { return @{changed=$true} }
        $sentText += ' ' + $skill
    }
    if (!$queryText.Equals(($sentText -replace '\s+', ' ').Trim())) { return @{changed=$true} }
    if ($invoked -and !(Blank-Input)) { return $pending }
}
$identity = @($windowKey,(Runtime-Key $history),(Runtime-Key $query),$query.Current.AutomationId,
    [math]::Ceiling($items.Count / 2)) -join '/'
$pending.turnId = Digest $identity
if ($expectedId -and $pending.turnId -cne $expectedId) { return @{changed=$true} }
$pending.phase = 'generating'
if ((Find-Label $composer $stopLabels) -or (Find-Type $composer Button | Where-Object {
    $_.Current.ClassName -match '\b(stop-button|stop-generating|cancel-generation)\b' -or
    $_.Current.Name -match '^(停止(產生|生成|回答|回覆|回應|回复|响应)?|Stop( generating| response)?)([ （(]|$)'
})) { return $pending }
if (!$hasBody) { return $pending }
$body = $items[-1]
if (Find-Type $body Button | Where-Object { (Parent $_).Current.ClassName -match '\blm-play-pause\b' }) {
    throw 'MEDIA_RESPONSE_UNSUPPORTED'
}
if ((Find-Label $body @('繼續生成','繼續產生','继续生成','Continue generating','Continue response','Retry','重試','重试')) -or
    ($body.Current.ClassName -match '\b(error|failed|interrupted)\b')) { return @{interrupted=$true} }
$bodyGroups = @(Find-Type $body Group)
if ($bodyGroups | Where-Object { $_.Current.ClassName -match '\b(response-error|error-message|error-container|interrupted)\b' }) {
    return @{interrupted=$true}
}
if ($body.Current.ClassName -match '\b(streaming|generating|loading|in-progress)\b' -or
    ($bodyGroups | Where-Object { $_.Current.ClassName -match '\b(streaming|loading-indicator|in-progress)\b' })) { return $pending }
# Code blocks have their own Copy buttons. Require a unique response-level action.
$pending.phase = 'footer'
$copies = @(Find-Label $body ($copyLabels + @('複製','复制','Copy')) | Where-Object {
    $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
    (Runtime-Key (Parent (Parent $_))) -ceq (Runtime-Key $body)
})
if (!$copies.Count) { return $pending }
if ($copies.Count -ne 1) { return @{changed=$true} }
$copy = $copies[0]
if (!$copy.Current.IsEnabled) { return $pending }
$pending.phase = 'body'
$panels = @($bodyGroups | Where-Object { $_.Current.ClassName -match '(^| )markdown-main-panel( |$)' })
if (!$panels.Count) { return $pending }
# Keep the table at its position among the panel's Text nodes. A flat list
# cannot distinguish missing cells from multiple text runs in the same cell.
function Read-Grid($table, $descendants) {
    $grid = $table.GetCurrentPattern([System.Windows.Automation.GridPattern]::Pattern)
    $height = $grid.Current.RowCount
    $width = $grid.Current.ColumnCount
    if ($height -lt 1 -or $width -lt 1) { throw 'MARKDOWN_MISMATCH' }
    $cells = [Collections.Generic.List[object]]::new()
    $seen = @{}
    for ($r = 0; $r -lt $height; $r++) {
        for ($c = 0; $c -lt $width; $c++) {
            $cell = $grid.GetItem($r,$c)
            $pos = $cell.GetCurrentPattern([System.Windows.Automation.GridItemPattern]::Pattern).Current
            $key = Runtime-Key $cell
            if (!$key -or $seen[$key] -or $pos.Row -ne $r -or $pos.Column -ne $c -or
                $pos.RowSpan -ne 1 -or $pos.ColumnSpan -ne 1 -or
                (Runtime-Key $pos.ContainingGrid) -cne (Runtime-Key $table)) { throw 'MARKDOWN_MISMATCH' }
            $seen[$key] = $true
            $pieces = @(foreach ($node in (Find-Type $cell Text)) {
                $descendants.Enqueue((Runtime-Key $node))
                $node.Current.Name
            })
            if (!$pieces.Count -and $cell.Current.Name) { $pieces = @($cell.Current.Name) }
            $cells.Add($pieces)
        }
    }
    # No unaccounted text or nested grids may be silently skipped.
    $all = @(Find-Type $table Text)
    if ($all.Count -ne $descendants.Count) { throw 'MARKDOWN_MISMATCH' }
    return [ordered]@{rows=$height; columns=$width; cells=$cells.ToArray()}
}
$types = [System.Windows.Automation.Condition[]]@(foreach ($type in 'Text','Table','DataGrid') {
    [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::$type)
})
$condition = [System.Windows.Automation.OrCondition]::new($types)
$parts = @(foreach ($panel in $panels) {
    $descendants = [Collections.Generic.Queue[string]]::new()
    foreach ($node in $panel.FindAll($desc,$condition)) {
        if ($descendants.Count) {
            if ($descendants.Dequeue() -cne (Runtime-Key $node)) { throw 'MARKDOWN_MISMATCH' }
        } elseif ($node.Current.ControlType -in [System.Windows.Automation.ControlType]::Table,
            [System.Windows.Automation.ControlType]::DataGrid) {
            try { Read-Grid $node $descendants } catch { throw 'MARKDOWN_MISMATCH' }
        } else {
            $node.Current.Name
        }
    }
    if ($descendants.Count) { throw 'MARKDOWN_MISMATCH' }
})
$text = @(foreach ($part in $parts) {
    if ($part -is [string]) { $part } else { foreach ($cell in $part.cells) { $cell } }
}) -join "`n"
if (!$text.Trim()) { return $pending }
if ($text.Trim() -match '^(Something went wrong|An error occurred|Gemini (?:isn.t|is not) available|出了點問題|出现了问题|发生错误|發生錯誤|系統發生問題|系统出现问题|已停止生成|Response stopped)([.。!！\s]|$)') {
    return @{interrupted=$true}
}
$id = (Runtime-Key $query) + '/' + (Runtime-Key $copy)
return @{finished=$true; turnId=$pending.turnId; turn=$id; signature=(Digest (ConvertTo-Json -InputObject $parts -Compress -Depth 5)); button=$copy; fragments=$parts}
