# Local OCR only. The caller supplies bounded PNG bytes through stdin, never a path or a shell command.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-TerminalRecognition([object]$Operation,[Type]$ResultType) {
    $task = $asTask.MakeGenericMethod($ResultType).Invoke($null,@($Operation))
    return $task.GetAwaiter().GetResult()
}
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
if ($bytes.Length -gt 5242880) {throw 'image too large'}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {throw 'no local recognizer'}
$memory = [System.IO.MemoryStream]::new($bytes)
$stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
$bitmap = $null
try {
    $decoder = Wait-TerminalRecognition ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    if (($decoder.PixelWidth * $decoder.PixelHeight) -gt 3200000) {throw 'too many pixels'}
    $bitmap = Wait-TerminalRecognition ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Wait-TerminalRecognition ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = @($result.Lines | Select-Object -First 120 | ForEach-Object {$_.Text})
    [Console]::WriteLine((@{lines=$lines;language=$engine.RecognizerLanguage.LanguageTag;truncated=($result.Lines.Count -gt 120)} | ConvertTo-Json -Compress))
} finally {
    if ($null -ne $bitmap) {$bitmap.Dispose()}
    $stream.Dispose()
    $memory.Dispose()
}
