# Compiles firmware/sketch.ino for the ESP32 into firmware/build/ (used by wokwi.toml).
# Requires arduino-cli with the esp32:esp32 core and the libraries in libraries.txt.
#
# arduino-cli needs the .ino file inside a folder with the same name, so the sketch is
# copied to a temporary "sketch" folder first. That keeps the file name sketch.ino,
# which is also what wokwi.com expects.
$ErrorActionPreference = 'Stop'

$cli = Get-Command arduino-cli -ErrorAction SilentlyContinue
if ($cli) { $cli = $cli.Source } else { $cli = 'C:\Program Files\Arduino CLI\arduino-cli.exe' }

$src = Join-Path $env:TEMP 'cml-aq-build\sketch'
New-Item -ItemType Directory -Force $src | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'sketch.ino') $src -Force

& $cli compile --fqbn esp32:esp32:esp32 --output-dir (Join-Path $PSScriptRoot 'build') $src
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
Write-Host 'Firmware built in firmware/build/. Start it with F1 > "Wokwi: Start Simulator".'
