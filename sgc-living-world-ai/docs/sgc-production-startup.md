# SGC production startup and recovery runbook

This runbook describes the verified production launch chain and the guarded SGC controller. It does not authorize a production start, survivor recovery, package installation, or persistent-data change. Those remain separate owner decisions.

## Authoritative installation

The editable `dayz-ai-survivor` checkout is a direct child of the production server root. The controller resolves the server root from that layout and validates the installed artifacts before acting. The live launch chain is:

1. `StartDayZ.bat` invokes the root `ServerManager.ps1`.
2. `ServerManager.ps1` launches the root `DayZServer_x64.exe` with `serverDZ.cfg`, game port 2302, profiles `profiles`, and Battleye `battleye`.
3. The manager's server-mod list includes `@IsuSurvivor`; the mission is `empty.deerisle`, instance 1, Steam query port 2305.
4. The mission's `db\messages.xml` announces restarts at 180, 225, 230 and 235 minutes and performs its timed shutdown at 240 minutes. The manager waits 30 seconds before a restart, counts runs under 120 seconds as quick failures, and stops after three quick failures. `StartDayZ.bat` pauses if the manager exits.

The reviewed on-disk hashes are:

| Artifact | SHA-256 |
| --- | --- |
| Production `StartDayZ.bat` | `C4FAF749335AE7245DE9910DAD84B9412BE95BC3B307E59C182601E2F09B6057` |
| Production `ServerManager.ps1` | `C00938A05BF07EF4909BB843A70E5EEBD79E420E2AC5B469B881A323E557540E` |
| Production `serverDZ.cfg` | `67DCE1DF82DC0FE72F7DF54818C2D4BFAC0345A7E0324EDCBBF10906D1897C53` |
| Installed `@IsuSurvivor\addons\IsuSurvivor.pbo` | `667D3049EACBAE718D89BD28E85600137BF96BF949352BA00B2A54F90499A76B` |

These are reviewed identities, not instructions to replace files. The controller refuses a mismatch until the new configuration/package has been separately reviewed and its expected hash deliberately updated.

Do not substitute a launcher from `dayz_server_repo` or the GitHub configuration repository. The tracked `origin/main` manager and `mods.tsv` select Dynamic AI Missions for DayZ Expansion AI and omit `@IsuSurvivor`. The local `dayz_server_repo\ServerManager.ps1` working copy is itself modified and includes `@IsuSurvivor`, while `mods.tsv` still omits it. The published GitHub manager also omits it. `StartDayZ.bat` happens to match the production wrapper, but that does not make the other configuration authoritative. Preserve the production mod order and do not reconcile these sources by copying one over another.

`tools\start_all.ps1` is an interactive development/arena launcher. `tools\start_server.ps1` targets a development configuration and can deploy a PBO. `tools\close_game.ps1` manages the upstream agent/client stack and can force-stop unrelated processes; `tools\stop_server.ps1` alone does not disable the production manager's restart loop. None is the production startup controller. Do not use upstream `start_game.bat` or `INSTALL.bat`.

## Controller safety gates

`tools\start_sgc_production.ps1` is read-only by default. It validates the reviewed production hashes, mission/ports/mod identifier, the 30 stable survivor profile identities, and the hybrid inference configuration. It never deploys a package, edits server configuration, or resets profiles/storage. During an authorized controller run it holds an ephemeral Windows `Local\SGCProductionStartup` mutex so concurrent invocations cannot start duplicate services; this is not a shared development-checkout lock.

From the editable checkout root, check the environment without starting services:

```powershell
$repo = (Get-Location).Path
$serverRoot = Split-Path -Parent $repo
& .\tools\start_sgc_production.ps1 -CheckOnly
```

Check-only does not perform the production player query. An offline production process is reported as offline; no successful query is required to inspect configuration, model health, observer health, planner identity, or snapshot freshness. It does not start or stop anything.

The observer's planner metrics include `rosterRecovery` after the planner finishes a recovery pass. It records the bridge epoch, sample time and one outcome per managed roster slot. Compare its sample time and epoch to the server under review. The three anchors are outside this count.

- `admitted` requires a current living spawned body. A restore also requires its matching successful receipt.
- `snapshot_unreadable` and `snapshot_unconfirmed` keep slots with unavailable or ambiguous observations on hold. `recorded_death_review` preserves an explicit death observation for a spawned body.
- `restore_pending`, `restore_refused` and `restore_body_unconfirmed` retain the existing command outcome for reconciliation. `archive_unusable` and `archive_missing_for_saved_slot` preserve the slot when its archive is invalid or unavailable.
- `deferred` counts slots the pass did not reach. `reconciliation_incomplete` reports a failed pass. Use the observer and bridge receipts to resolve these cases before recovery.

When testing a detached source-review copy, pass `-ProjectRoot` with the installed checkout path. The candidate controller remains the executed script, while its required runtime files and production-root checks resolve from the specified installed checkout.

The controller refuses non-production DayZ servers/diagnostics, multiple production server/manager/launcher processes, alternate `ServerManager.ps1` instances, unexpected inference listeners, or changed production artifacts. It starts production only with `-AuthorizeProductionStart`; it starts missing inference routes only with `-AuthorizeInferenceStartup`; it starts a missing observer only with `-AuthorizeObserverStartup`; and it activates the target-30 persistent planner only with `-AuthorizeSurvivorRecovery`. These are independent switches. Omit every switch that has not been explicitly authorized.

After separate authorization, the complete sequence is:

```powershell
& .\tools\start_sgc_production.ps1 `
    -AuthorizeProductionStart `
    -AuthorizeInferenceStartup `
    -AuthorizeObserverStartup `
    -AuthorizeSurvivorRecovery `
    -ObservationCount 3 `
    -ObservationIntervalSeconds 30
```

If production is already running, omit `-AuthorizeProductionStart`; the controller reuses the single verified process. Before reuse, it checks that the process command line contains the reviewed config, ports, profile path, full mod order, and `@IsuSurvivor` server-mod list. It waits for the production game port, a successful read-only player query, and advancing fresh bridge heartbeats from Viktor, Birgit, and Hanna. It then verifies or starts the configured Qwen 2.5 0.5B fallback (`sgc-local`, port 8080) and Qwen 3 8B primary (`sgc-qwen3-8b`, port 8088), the loopback observer (8790), and the planner with `--apply --target=30`. It never substitutes GPT-OSS 20B.

The controller reuses a single planner only when its arguments identify target 30 and `--apply`. An existing planner with a relative script path does not prove which checkout it runs from. Verify that process independently before passing `-ConfirmExistingPlannerPid <PID>` with `-AuthorizeSurvivorRecovery`; otherwise the controller refuses to start a duplicate. More than one planner, an unexpected target, or an unexpected listener is a hard refusal.

Population acceptance requires three consecutive observations 30 seconds apart by default. Each must contain exactly the 30 registered identities with fresh bridge snapshots, alive and physically spawned states, unique expected names, and a live observer record. Across the observation window every survivor must show a non-idle command receipt or an active strategic goal. Results include observed action counts, reduced-tier/candidate counts, active clan/expedition and confirmed-construction summaries. Any missing identity, stale snapshot, deceased slot, or activity gap fails explicitly; do not translate a failure into permission to spawn a replacement.

The current bridge serializes `sgc_lod_tier` and `sgc_lod_virtual_candidate`; the observer reports `virtual: 0`. The implementation reduces observation work and marks distant virtual candidates but does **not** implement physical deactivation or virtualized background activity. Candidates must not be reported as virtualized survivors. The controller reports this limitation rather than claiming virtualization verification.

## Recovery and failure handling

The controller starts the existing `sgc_world_population.mjs --apply --target=30` lifecycle path. The planner uses the production-safe `sgc_restore_survivor` route; it does not invoke or bypass the fixture-only `sgc_test_restore_survivor` guard. Native save validation, duplicate checks, prior-death handling, and one-attempt safety remain owned by the verified planner/bridge implementation.

If a hash, readiness probe, model, observer, process identity, bridge snapshot, or roster check fails, the controller stops and reports the exact gate. It does not kill a process, restart production, deploy a package, wipe state, or force recovery. The production manager may restart a failed/terminated server itself; do not use `tools\stop_server.ps1` as a production stop while that manager is active. Any production rollback or shutdown needs its own reviewed owner-approved procedure.

For a normal operation, retain the final controller JSON and the corresponding server/observer/planner evidence locally. Avoid copying raw survivor snapshots, player data, server logs, credentials, or runtime profiles into source control. Isolated native fixture success is not production success.

## Read-only verification recorded

On 29 November 2026, the production server and production manager were not running. The production package/configuration hashes matched the table above. Both configured Qwen endpoints returned healthy responses and exposed their exact configured model aliases. The primary launcher's `-Check` reported its port as occupied because the healthy primary was already running; that is a launch refusal, not evidence that the endpoint was unavailable. The observer listener responded, but its 26 records and the 30 expected bridge snapshots were stale. The expected slots had 26 stale alive/spawned snapshots and 4 stale deceased snapshots; none were fresh, so these values do not establish current alive/deceased lifecycle states. A single target-30 apply planner was present with a relative script path and could not be tied to a checkout from its command line. No production recovery was attempted.

The read-only process check also found nine long-lived `StartDayZ.bat` command shells with no matching manager child, server, or diagnostic process. They date from 26 November and are not stopped by this controller. Their state must be reviewed by the owner before any production start; the controller reports the conflict and refuses to launch another wrapper. The stale files are not proof of missing survivors, and the observer's current `active: 0` is not a live population measurement while all bridge snapshots are stale. Re-run check-only and the authorized live observation sequence after the wrapper conflict is resolved and production startup is separately approved.

On 29 November 2026 the exact isolated recovery fixture passed across three engine processes. The fixture blocked writes to group.bin, observed the retained guard and verified the locked archive bytes, then released the lock and confirmed a successful checkpoint. The follow-up cold restore preserved one living survivor, its equipment and inventory, position, health, energy, water, and the assigned clan. A repeat restore was refused. The locked member-archive case and the full live roster remain separate checks.
