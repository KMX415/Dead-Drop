// Static WinForms host. The Node parent owns the event, preview and permissions.
// The panel exchanges text over private pipes, never through the command line.
export const decisionPanelScript=String.raw`
$ErrorActionPreference = 'Stop'
if ($env:DD_ALERT_KEY -cnotmatch '^[0-9a-f]{64}$' -or
    $env:DD_ALERT_KIND -cnotin 'receipt','clarification' -or
    $env:DD_ALERT_MODE -cnotin 'open','auto') { exit 1 }
$ownerProcess = [Diagnostics.Process]::GetProcessById([int]$env:DD_ALERT_PARENT)
$manual = $env:DD_ALERT_MODE -eq 'open'
$receipt = $env:DD_ALERT_KIND -eq 'receipt'
$created = $false
$signal = [Threading.EventWaitHandle]::new($false,'AutoReset','Local\DeadDropBuilder-'+$env:DD_ALERT_KEY,[ref]$created)
if (!$created) {
  if ($manual) { [void]$signal.Set() }
  $signal.Dispose()
  [Console]::Out.WriteLine('ready')
  [Console]::Out.Flush()
  exit 0
}
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$timer = [Windows.Forms.Timer]::new()
$ink = [Drawing.Color]::FromArgb(27,44,44)
$accent = [Drawing.Color]::FromArgb(166,55,27)
$paper = [Drawing.Color]::FromArgb(250,248,242)
$state = @{phase='hidden'; pending=$null; stale=$false}
# A new StreamReader avoids the synchronised Console.In wrapper blocking the UI thread.
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8)
function New-ItemView($type,$text,$x,$y,$width,$height,$size=10,$style='Regular',$color=$ink) {
  $item = New-Object ('System.Windows.Forms.' + $type)
  $item.Font = [Drawing.Font]::new('Segoe UI',[single]$size,[Drawing.FontStyle]$style)
  $item.ForeColor = $color
  $item.Text = $text
  $item.SetBounds($x,$y,$width,$height)
  if ($type -eq 'TextBox') {
    $item.Multiline = $true
    $item.Height = $height
    $item.ReadOnly = $true
    $item.BackColor = [Drawing.Color]::White
    $item.ScrollBars = 'Vertical'
    $item.BorderStyle = 'FixedSingle'
  } else {
    $item.UseMnemonic = $false
    if ($type -eq 'Button') { $item.FlatStyle = 'Flat' }
  }
  $form.Controls.Add($item)
  return $item
}
function Set-PanelHeight {
  if (!$form.Visible -or $form.WindowState -ne 'Normal') { return }
  $area = [Windows.Forms.Screen]::FromControl($form).WorkingArea
  $bottom = if ($extra.Visible) { $extra.Bottom } else { $more.Bottom }
  $form.ClientSize = [Drawing.Size]::new($form.ClientSize.Width,[Math]::Min($bottom+22,$area.Height-64))
  $form.Top = [Math]::Max($area.Top,[Math]::Min($form.Top,$area.Bottom-$form.Height))
}
function Set-Suggestion($data) {
  $state.suggestion = $null
  $proposal.Text = ''
  $reason.Text = ''
  if (!$receipt -and $data.suggestion -is [string] -and
      ![string]::IsNullOrWhiteSpace($data.suggestion) -and $data.suggestion.Length -le 500 -and
      $data.suggestion -notmatch '[\r\n]') {
    $state.suggestion = $data.suggestion
    $proposal.Text = $data.suggestion
    if ($data.why -is [string] -and ![string]::IsNullOrWhiteSpace($data.why)) {
      $reason.Text = $data.why
    }
  }
  # Use DPI-scaled bounds. Leave no empty section when no suggestion was supplied.
  $top = $suggestionLabel.Top
  if ($state.suggestion) {
    $top = if ($reason.Text) { $reason.Bottom } else { $proposal.Bottom }
    $top += $suggestionLabel.Height / 2
  }
  $shift = $top - $entryLabel.Top
  if ($shift) {
    $form.SuspendLayout()
    foreach ($control in $entryLabel,$entry,$note,$more,$dismiss,$later,$preview,$edit,$confirm,$extra) {
      $control.Top += $shift
    }
    $form.ResumeLayout($true)
  }
}
function Set-Phase($phase) {
  $state.phase = $phase
  $review = $phase -eq 'review'
  $hidden = $phase -eq 'hidden'
  $suggestionLabel.Visible = !$hidden -and !!$state.suggestion
  $proposal.Visible = $suggestionLabel.Visible
  $reason.Visible = $suggestionLabel.Visible -and !!$reason.Text
  $useSuggestion.Visible = $suggestionLabel.Visible -and !$review
  $entry.Visible = !$hidden -and !$receipt
  $entryLabel.Visible = $entry.Visible
  $entry.ReadOnly = $review
  $entryLabel.Text = if ($review) { 'Your answer to share' } else { 'Your answer' }
  $preview.Visible = $phase -eq 'answer'
  $dismiss.Visible = $phase -eq 'answer'
  $edit.Visible = $review
  $confirm.Visible = $review
  $recover.Visible = $phase -eq 'receipt'
  $later.Visible = !$review
  $more.Visible = !$hidden
  $note.ForeColor = $ink
  $note.Text = if ($review) {
    'Confirming resumes the builder. The provider receives your answer. The proposed file may reveal it to the reviewer and mailbox members.'
  } elseif ($receipt) {
    'This checks the existing submission and resumes the builder only if the receipt matches. It does not resend the proposal.'
  } elseif ($hidden) { 'Loading the current decision...' }
  else { 'Dismiss lets the builder decide within its remaining turns. Later keeps it paused. To answer, use one line without secrets.' }
}
function Hide-Decision {
  if ($state.phase -eq 'saved') { return }
  $state.stale = $true
  $state.suggestion = $null
  $extra.Visible = $false
  $more.Text = 'Details'
  foreach ($box in $agent,$deadline,$summary,$proposal,$reason,$entry,$extra) { $box.Text = '' }
  Set-Phase 'hidden'
}
function Send-PanelRequest($op,$line,$progress) {
  if ($state.pending) { return }
  $state.op = $op
  $state.stale = $false
  $note.ForeColor = $ink
  $note.Text = $progress
  foreach ($item in $actions) { $item.Enabled = $false }
  $later.Enabled = $op -notin 'dismiss','recover'
  $entry.ReadOnly = $true
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
  $state.pending = $reader.ReadLineAsync()
}
function Receive-PanelReply {
  $line = $state.pending.GetAwaiter().GetResult()
  $state.pending = $null
  $later.Enabled = $true
  if (!$line) { $form.Close(); return }
  $data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  if ($data.saved) {
    Hide-Decision
    $state.phase = 'saved'
    $agent.Text = 'Saved locally'
    $deadline.Text = 'Listener startup could not be confirmed.'
    $summary.Text = [string]$data.error
    $note.Text = ''
    $later.Text = 'Close'
    return
  }
  if (!$data -or ($data.ok -and $state.op -in 'confirm','dismiss','recover')) { $form.Close(); return }
  foreach ($item in $actions) { $item.Enabled = $true }
  if ($state.stale -or $form.WindowState -eq 'Minimized') { return }
  if ($data.ok -eq $false) {
    if ($state.op -eq 'details') { $form.Close(); return }
    if ($receipt) { Set-Phase 'receipt' } else { Set-Phase 'answer' }
    $note.ForeColor = $accent
    $note.Text = if ($data.error) { [string]$data.error } else { 'Check the current decision and try again.' }
    return
  }
  if ($state.op -eq 'details') {
    $agent.Text = $data.provider + '   /   ' + [IO.Path]::GetFileName($data.path)
    $due = [DateTimeOffset]::Parse($data.expiresAt).ToLocalTime().ToString('ddd, MMM d, h:mm tt')
    $turns = if ($data.remainingTurns -eq 1) { '1 turn left' } else { [string]$data.remainingTurns + ' turns left' }
    $deadline.Text = 'Due ' + $due + ' local time     /     ' + $turns
    $extra.Text = @('Task ' + $data.taskId; 'File ' + $data.path; 'Checkout ' + $data.checkout) -join [Environment]::NewLine
    if ($receipt) {
      $summary.Text = 'The builder could not verify that its proposal reached the mailbox. It paused to avoid sending the same work twice.'
      Set-Phase 'receipt'
    } else {
      $summary.Text = [string]$data.summary
      Set-Suggestion $data
      Set-Phase 'answer'
      [void]$entry.Focus()
    }
    Set-PanelHeight
  } elseif ($state.op -eq 'preview' -and $data.ok -and $data.answer -ceq $entry.Text) {
    Set-Phase 'review'
    [void]$edit.Focus()
  } else { $form.Close() }
}
try {
  $form.SuspendLayout()
  $form.Text = 'Dead Drop | Builder'
  $form.StartPosition = 'CenterScreen'
  $form.ShowInTaskbar = $true
  $form.FormBorderStyle = 'FixedSingle'
  $form.MaximizeBox = $false
  $form.BackColor = $paper
  $form.AutoScaleDimensions = [Drawing.SizeF]::new(96,96)
  $form.AutoScaleMode = 'Dpi'
  $form.AutoScroll = $true
  $y = if ($receipt) { 242 } else { 341 }
  $form.ClientSize = [Drawing.Size]::new(568,($y+127))
  $null = New-ItemView Label 'DEAD DROP   /   BUILDER' 24 18 520 22 9 Bold $accent
  $agent = New-ItemView Label '' 22 42 524 36 16 Bold
  $agent.AutoEllipsis = $true
  $deadline = New-ItemView Label '' 24 83 520 25
  $heading = if ($receipt) { 'Check a submission receipt' } else { 'Builder question' }
  $null = New-ItemView Label $heading 24 119 520 24 10 Bold
  $summary = New-ItemView TextBox '' 24 145 520 84
  $summary.AccessibleName = $heading
  $summary.BackColor = $paper
  $summary.BorderStyle = 'None'
  $suggestionLabel = New-ItemView Label 'Builder''s suggestion' 24 239 350 24 10 Bold $accent
  $proposal = New-ItemView TextBox '' 24 266 344 46 11 Bold
  $proposal.AccessibleName = $suggestionLabel.Text
  $useSuggestion = New-ItemView Button 'Use suggestion' 384 266 160 38 10 Bold $accent
  $reason = New-ItemView TextBox '' 24 318 520 54
  $reason.AccessibleName = 'Why the builder suggests this'
  foreach ($item in $proposal,$reason) {
    $item.BackColor = $paper
    $item.BorderStyle = 'None'
  }
  $entryLabel = New-ItemView Label 'Your answer' 24 239 520 24 10 Bold
  $entry = New-ItemView TextBox '' 24 266 520 62 11
  $entry.AccessibleName = 'Your answer'
  $entry.MaxLength = 500
  $entry.TabIndex = 0
  $note = New-ItemView Label '' 24 $y 520 63
  $row = $y+67
  $more = New-ItemView Button 'Details' 24 $row 104 38
  $dismiss = New-ItemView Button 'Dismiss' 136 $row 94 38 10 Bold $accent
  $later = New-ItemView Button 'Later' 433 $row 111 38
  $preview = New-ItemView Button 'Preview answer' 235 $row 184 38 10 Bold
  $recover = New-ItemView Button 'Check & resume' 235 $row 184 38 10 Bold
  $edit = New-ItemView Button 'Edit' 210 $row 120 38
  $confirm = New-ItemView Button 'Confirm & resume' 345 $row 199 38 10 Bold
  $extra = New-ItemView TextBox '' 24 ($row+54) 520 91 9
  $extra.AccessibleName = 'Task and checkout details'
  $actions = @($preview,$recover,$edit,$confirm,$useSuggestion,$dismiss)
  foreach ($item in $preview,$recover,$confirm) {
    $item.BackColor = $ink
    $item.ForeColor = [Drawing.Color]::White
    $item.TabIndex = 1
  }
  $more.Add_Click({
    $extra.Visible = !$extra.Visible
    $more.Text = if ($extra.Visible) { 'Hide details' } else { 'Details' }
    Set-PanelHeight
  })
  $later.Add_Click({ if ($state.phase -eq 'saved') { $form.Close() } else { $form.WindowState = 'Minimized' } })
  $dismiss.Add_Click({
    if ($state.phase -eq 'answer' -and !$state.pending) {
      $entry.Text = ''
      Send-PanelRequest 'dismiss' 'dismiss' 'Resuming without an answer or approval...'
    }
  })
  $edit.Add_Click({ Set-Phase 'answer'; [void]$entry.Focus() })
  function Start-Preview {
    if ($state.phase -ne 'answer' -or $state.pending) { return }
    $text = $entry.Text
    if (!$text -or $text.Trim() -cne $text -or $text -match '[\r\n]') {
      $note.ForeColor = $accent
      $note.Text = 'Enter one line without leading or trailing spaces.'
      [void]$entry.Focus()
      return
    }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text))
    Send-PanelRequest 'preview' ('preview '+$encoded) 'Checking the task and remaining limits...'
  }
  $preview.Add_Click({ Start-Preview })
  $useSuggestion.Add_Click({
    if ($state.phase -ne 'answer' -or $state.pending -or !$state.suggestion) { return }
    $entry.Text = $state.suggestion
    if ($entry.Text -ceq $state.suggestion) { Start-Preview }
  })
  $confirm.Add_Click({
    if ($state.phase -eq 'review' -and $entry.ReadOnly) {
      Send-PanelRequest 'confirm' 'confirm' 'Saving your answer and resuming the builder...'
    }
  })
  $recover.Add_Click({
    if ($state.phase -eq 'receipt') {
      Send-PanelRequest 'recover' 'recover' 'Checking the submission receipt...'
    }
  })
  Hide-Decision
  $form.Add_Resize({ if ($form.WindowState -eq 'Minimized') { Hide-Decision } })
  $timer.Interval = 150
  $timer.Add_Tick({
    try {
      if ($ownerProcess.HasExited) { $form.Close(); return }
      if ($signal.WaitOne(0)) {
        $form.WindowState = 'Normal'
        $form.Activate()
      }
      if ($state.pending -and $state.pending.IsCompleted) { Receive-PanelReply }
      if (!$form.IsDisposed -and !$state.pending -and $state.phase -eq 'hidden' -and
          $form.Visible -and $form.WindowState -eq 'Normal') {
        Send-PanelRequest 'details' 'details' 'Loading the current decision...'
      }
    } catch { $form.Close() }
  })
  $form.Add_Shown({
    $timer.Start()
    [Console]::Out.WriteLine('ready')
    [Console]::Out.Flush()
  })
  if (!$manual) { $form.WindowState = 'Minimized' }
  $form.ResumeLayout($true)
  [Windows.Forms.Application]::Run($form)
} finally {
  $timer.Dispose()
  $form.Dispose()
  $reader.Dispose()
  $ownerProcess.Dispose()
  $signal.Dispose()
}
`;
