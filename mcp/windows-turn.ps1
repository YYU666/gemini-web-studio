# Inspect the single response in the newly submitted chat. No UI actions.
$pending = @{finished=$false}
if (Find-Label $composer $stopLabels) { return $pending }
if (Find-Label $app @('繼續生成','繼續產生','继续生成','Continue generating','Continue response')) {
    return @{interrupted=$true}
}
$histories = @(Find-Type $app Group | Where-Object { $_.Current.ClassName -match '(^| )chat-history( |$)' })
if (!$histories.Count) { return $pending }
if ($histories.Count -ne 1) { return @{changed=$true} }
$groups = @(Find-Type $histories[0] Group)
$queries = @($groups | Where-Object { $_.Current.ClassName -match '(^| )query-content( |$)' })
if ($queries.Count -gt 1) { return @{changed=$true} }
if (!$queries.Count) { return $pending }
$query = $queries[0]
$parts = @(Find-Type $query Text | Where-Object {
    $_.Current.ClassName -notmatch '\bscreen-reader-user-query-label\b'
} | ForEach-Object { $_.Current.Name })
$queryText = (($parts -join '') -replace '\s+', ' ').Trim()
$sentText = $promptText
if ($skill) { $sentText += ' ' + $skill }
if (!$queryText.Equals(($sentText -replace '\s+', ' ').Trim())) { return @{changed=$true} }
$responses = @($groups | Where-Object { $_.Current.ClassName -match '(^| )response-container( |$)' })
if (!$responses.Count) { return $pending }
if ($responses.Count -ne 1) { return @{changed=$true} }
$body = $responses[0]
# Only accept the response footer action. Code blocks have their own Copy buttons.
$copies = @(Find-Label $body ($copyLabels + @('複製','复制','Copy')) | Where-Object {
    $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
    (Parent (Parent $_)).Current.ClassName -match '(^| )response-container( |$)'
})
if (!$copies.Count) { return $pending }
if ($copies.Count -ne 1) { return @{changed=$true} }
$copy = $copies[0]
$panels = @(Find-Type $body Group | Where-Object { $_.Current.ClassName -match '(^| )markdown-main-panel( |$)' })
if (!$panels.Count) { return $pending }
$textNodes = @(foreach ($panel in $panels) { Find-Type $panel Text })
if (!$textNodes.Count) { return $pending }
$text = ($textNodes | ForEach-Object { $_.Current.Name }) -join "`n"
if (!$text.Trim()) { return $pending }
$hash = [Security.Cryptography.SHA256]::Create()
try { $signature = [Convert]::ToBase64String($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))) }
finally { $hash.Dispose() }

$id = ($query.GetRuntimeId() -join '.') + '/' + ($copy.GetRuntimeId() -join '.')
return @{finished=$true; turn=$id; signature=$signature; button=$copy}
