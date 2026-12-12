# Fake UIA tree. These tests never open a window or access the clipboard.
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
function Parent($node) {
    if ($node.Id -eq 14 -or $node.Id -eq 13) { return $snippet }
    return $response
}
function Find-Type($root,$type) {
    if ($root.Id -eq 2 -and $type -eq 'Group') { return $history }
    if ($root.Id -eq 11 -and $type -eq 'Group') { return $tree }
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
