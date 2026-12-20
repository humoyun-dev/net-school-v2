# O‘qituvchi faqat shu sinov oynasini tanlaydi. Bir xil raqam ikkala monitorda solishtiriladi.
param([ValidateRange(1,1000)][int]$Count = 60)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows sessiyasi kerak.' }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$form.Text = 'NetSchool · Namoyish vaqti'
$form.ClientSize = [Drawing.Size]::new(640, 360)
$label = [Windows.Forms.Label]::new()
$label.Dock = 'Fill'
$label.TextAlign = 'MiddleCenter'
$font = [Drawing.Font]::new('Consolas', 72)
$label.Font = $font
$label.Text = '0000'
$start = [Windows.Forms.Button]::new()
$start.Text = 'Boshlash'
$start.Dock = 'Bottom'
$form.Controls.Add($label)
$form.Controls.Add($start)
$timer = [Windows.Forms.Timer]::new()
$random = [Random]::new(20261221)
$timer.Interval = 1000
$timer.Add_Tick({
    $number = [int]$label.Text + 1
    $label.Text = '{0:D4}' -f $number
    if ($number -eq $Count) { $timer.Stop() }
    else { $timer.Interval = $random.Next(700, 1201) }
})
$start.Add_Click({ $start.Enabled = $false; $timer.Start() })
try { [void]$form.ShowDialog() }
finally { $timer.Dispose(); $form.Dispose(); $font.Dispose() }
