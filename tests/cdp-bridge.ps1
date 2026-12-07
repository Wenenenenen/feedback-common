param(
  [Parameter(Mandatory=$true)][string]$WslIp,
  [int]$ManagerPort = 9311,
  [int]$DataPort = 9312,
  [string]$ChromeHost = '127.0.0.1',
  [int]$ChromePort = 9240
)

# Windows-side bridge.  Dials out to the WSL relay's manager port and keeps it
# open; for each "CONN:<id>" it opens a data connection whose first bytes are
# "ID:<id>`n", then relays bytes between that connection and the local Chrome
# DevTools port.  Every connection is outbound, so WSL NAT / firewall rules do
# not apply.

$ErrorActionPreference = 'Stop'
$manager = New-Object System.Net.Sockets.TcpClient
$manager.Connect($WslIp, $ManagerPort)
$mStream = $manager.GetStream()
$reader = New-Object System.IO.StreamReader($mStream)
Write-Output ("bridge: manager connected to {0}:{1}" -f $WslIp, $ManagerPort)

function Relay-Connection([int]$id) {
  try {
    $data = New-Object System.Net.Sockets.TcpClient
    $data.Connect($WslIp, $DataPort)
    $dStream = $data.GetStream()
    $header = [System.Text.Encoding]::ASCII.GetBytes("ID:$id`n")
    $dStream.Write($header, 0, $header.Length)
    $dStream.Flush()
    $chrome = New-Object System.Net.Sockets.TcpClient
    $chrome.Connect($ChromeHost, $ChromePort)
    $cStream = $chrome.GetStream()
    $a = $dStream.CopyToAsync($cStream)
    $b = $cStream.CopyToAsync($dStream)
    [void][System.Threading.Tasks.Task]::WaitAny(@($a, $b))
    $data.Close(); $chrome.Close()
  } catch {
    Write-Output ("bridge: connection {0} failed: {1}" -f $id, $_)
  }
}

$script:jobs = New-Object System.Collections.ArrayList
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  if ($line -match '^CONN:(\d+)$') {
    $id = [int]$Matches[1]
    $job = Start-Job -ScriptBlock {
      param($wslIp, $dataPort, $chromeHost, $chromePort, $connId)
      $data = New-Object System.Net.Sockets.TcpClient
      $data.Connect($wslIp, $dataPort)
      $dStream = $data.GetStream()
      $header = [System.Text.Encoding]::ASCII.GetBytes("ID:$connId`n")
      $dStream.Write($header, 0, $header.Length)
      $dStream.Flush()
      $chrome = New-Object System.Net.Sockets.TcpClient
      $chrome.Connect($chromeHost, $chromePort)
      $cStream = $chrome.GetStream()
      $a = $dStream.CopyToAsync($cStream)
      $b = $cStream.CopyToAsync($dStream)
      [void][System.Threading.Tasks.Task]::WaitAny(@($a, $b))
      $data.Close(); $chrome.Close()
    } -ArgumentList $WslIp, $DataPort, $ChromeHost, $ChromePort, $id
    [void]$script:jobs.Add($job)
  }
}
