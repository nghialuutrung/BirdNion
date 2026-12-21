param([Parameter(Mandatory)][string] $Path)

$ErrorActionPreference = 'Stop'
$file = (Resolve-Path -LiteralPath $Path).Path
$reader = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($file))
try {
    if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Missing MZ header: $Path" }
    $reader.BaseStream.Position = 0x3C
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x00004550 -or $reader.ReadUInt16() -ne 0x8664) {
        throw "Not a Windows x64 PE: $Path"
    }
} finally {
    $reader.Dispose()
}

$hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
$receipt = "$hash  $([System.IO.Path]::GetFileName($file))"
Set-Content -LiteralPath "$file.sha256" -Value $receipt -Encoding ascii
Write-Output $receipt
