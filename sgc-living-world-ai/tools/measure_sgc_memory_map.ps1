$ErrorActionPreference = 'Stop'
if (![Environment]::Is64BitProcess) { throw 'Run the memory-map probe in 64-bit PowerShell.' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$exe = Join-Path $root 'DayZServer_x64.exe'
$servers = @(Get-Process DayZServer_x64 -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)
if ($servers.Count -ne 1) { throw 'Expected one production DayZ server.' }
$server = $servers[0]
$started = $server.StartTime

if (!('SgcMemoryRegions' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class SgcMemoryRegions {
    [StructLayout(LayoutKind.Sequential)]
    private struct Region {
        public ulong BaseAddress, AllocationBase;
        public uint AllocationProtect, Alignment1;
        public ulong Size;
        public uint State, Protect, Type, Alignment2;
    }

    public sealed class Summary {
        public string State { get; set; }
        public string Type { get; set; }
        public string RegionSizeBand { get; set; }
        public ulong Bytes { get; set; }
        public int Regions { get; set; }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern UIntPtr VirtualQueryEx(IntPtr process, UIntPtr address, out Region region, UIntPtr length);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static IEnumerable<Summary> Measure(int pid) {
        IntPtr handle = OpenProcess(0x0400, false, pid);
        if (handle == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        var summaries = new Dictionary<string, Summary>();
        try {
            var length = new UIntPtr((uint)Marshal.SizeOf(typeof(Region)));
            ulong address = 0;
            while (true) {
                Region region;
                if (VirtualQueryEx(handle, new UIntPtr(address), out region, length) == UIntPtr.Zero) {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 87 && address > 0)
                        break;
                    throw new Win32Exception(error);
                }
                ulong next = region.BaseAddress + region.Size;
                if (next <= address)
                    throw new InvalidOperationException("VirtualQueryEx returned a non-advancing region.");
                address = next;
                if (region.State != 0x1000 && region.State != 0x2000)
                    continue;

                string state = region.State == 0x1000 ? "committed" : "reserved";
                string type;
                switch (region.Type) {
                    case 0x20000: type = "private"; break;
                    case 0x40000: type = "mapped"; break;
                    case 0x1000000: type = "image"; break;
                    default: type = "unspecified"; break;
                }
                string band = region.Size < 65536 ? "under64KiB" :
                    region.Size < 1048576 ? "under1MiB" :
                    region.Size < 16777216 ? "under16MiB" : "atLeast16MiB";
                string key = state + ":" + type + ":" + band;
                Summary summary;
                if (!summaries.TryGetValue(key, out summary)) {
                    summary = new Summary { State = state, Type = type, RegionSizeBand = band };
                    summaries.Add(key, summary);
                }
                summary.Bytes += region.Size;
                summary.Regions++;
            }
        } finally {
            CloseHandle(handle);
        }
        return summaries.Values;
    }
}
'@
}

$at = [DateTimeOffset]::Now
$watch = [Diagnostics.Stopwatch]::StartNew()
$regions = @([SgcMemoryRegions]::Measure($server.Id) | Sort-Object State, Type, RegionSizeBand)
$elapsed = $watch.Elapsed.TotalMilliseconds
$current = Get-Process -Id $server.Id -ErrorAction Stop
if ($current.StartTime -ne $started) { throw 'The production server changed while measuring memory.' }
if (!$regions.Count) { throw 'The production process reported no mapped memory regions.' }
[pscustomobject]@{
    at = $at.ToString('o')
    pid = $server.Id
    started = $started.ToString('o')
    privateMiB = [math]::Round($current.PrivateMemorySize64 / 1MB, 2)
    workingMiB = [math]::Round($current.WorkingSet64 / 1MB, 2)
    probeMs = [math]::Round($elapsed, 2)
    regions = $regions
}
