$ErrorActionPreference = 'Stop'
$serverDir = 'C:\Program Files (x86)\Steam\steamapps\common\DayZServer'
$exe = Join-Path $serverDir 'DayZServer_x64.exe'
$log = Join-Path $serverDir 'ServerManager.log'
$restartDelaySeconds = 30
$minimumRunSeconds = 120
$maxQuickFailures = 3
$quickFailures = 0

# All original mod names are preserved.
$mods = '-mod=@deerisle;@CF;@Community-Online-Tools;@Dabs Framework;@DayZ-Expansion-Bundle;@DayZ-Expansion-Licensed;@MMG - Mightys Military Gear;@MMG Base Storage;@MMG Civilian Clothing;@MMG Collectable Items;@MMG Country Camo Extension;@More Explosives 2.0;@My Delta Force Gear;@My Delta Force Weapons;@3D Printer;@Arma 2 Helicopters Remastered;@Tanks Cold War;@Survivor Animations;@BBP_Vanilla_Dmg;@TowingSystem;@Towing Service;@Ear-Plugs;@RZ Mutants;@Radioactive Animals;@Admirals Head Shot Mod;@Admirals Parachute Mod;@AJs Items;@Alcohol_Brewery;@ArzzzWeapons;@BS HackedCrate;@BS KeyRoom;@CannabisPlus;@Drones;@DudeWheresMyCar;@FairZ CarPack Reworked;@FairZ Quick Transfer;@FlipTransport;@GoreZ;@Search For Loot Improved;@UndergroundBunker;@ToxicZone;@SNAFU Weapons;@AgricultureCore;@EZF;@BS Base Building;@OV_Ships;@Tameable Dogs (Bone Companions);@VPPAdminTools;@Deep Dive;@DroneBatteryOverride;@DeerIsle 5.9 Stable - Hotfix Pack;@QoL_SleepingBag;@NoCarDamage;@BS Patrol Helicopter;@BS Patrol Tank;@Ghostz Mega Bunkers;@QoL_Party;@TDC 1994 Honda NR 750;@Arma 2 Helicopters Remastered;@AI Raids & AI Camps [BETA];@NoForceWeaponRaise 1.30'
$serverMods = '-serverMod=@RZ_AsteroidEvent;@ShipEvents;@Dynamic AI Missions for DayZ Expansion AI'
# Quote the complete -mod and -serverMod arguments; spaces inside mod folder names must survive Windows argument parsing.
$arguments = '-config=serverDZ.cfg -port=2302 -profiles=profiles -BEpath=battleye ' + '"' + $mods + '"' + ' ' + '"' + $serverMods + '"' + ' -adminlog -freezecheck'

function Write-Log([string]$message) {
    $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
    Write-Host $line
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

if (-not (Test-Path -LiteralPath $exe)) { throw "Server executable not found: $exe" }
New-Item -ItemType Directory -Path (Join-Path $serverDir 'profiles') -Force | Out-Null
Write-Log 'Manager started. Scheduled shutdown must be configured separately in mission db/messages.xml.'

while ($true) {
    $existing = @(Get-Process -Name DayZServer_x64 -ErrorAction SilentlyContinue)
    if ($existing.Count -gt 0) {
        Write-Log 'Existing DayZ process detected; waiting for it to exit. Do not run another manager.'
        $existing | Wait-Process
        Start-Sleep -Seconds $restartDelaySeconds
    }
    if (Get-Process -Name DayZDiag_x64 -ErrorAction SilentlyContinue) {
        Write-Log 'Production startup refused: a native DayZ diagnostic is still running.'
        exit 1
    }
    $startTime = Get-Date
    try {
        Write-Log 'Starting DayZ server.'
        Write-Log ('Launch arguments: ' + $arguments)
        $process = Start-Process -FilePath $exe -WorkingDirectory $serverDir -ArgumentList $arguments -PassThru
        Write-Log "Started PID $($process.Id)."
        $process.WaitForExit()
        $elapsed = ((Get-Date) - $startTime).TotalSeconds
        Write-Log ("Server exited after {0:N0} seconds." -f $elapsed)
        if ($elapsed -lt $minimumRunSeconds) { $quickFailures++ } else { $quickFailures = 0 }
    }
    catch {
        $quickFailures++
        Write-Log "Launch or wait error: $($_.Exception.Message)"
    }
    if ($quickFailures -ge $maxQuickFailures) {
        Write-Log "STOPPED: $maxQuickFailures rapid exits. Inspect DayZ logs and mods, then restart manager manually."
        break
    }
    Write-Log "Waiting $restartDelaySeconds seconds before restart."
    Start-Sleep -Seconds $restartDelaySeconds
}
