# SGC development tooling

Verified against the installed DayZ 1.30 and Expansion 1.9.85 on 26 November 2026. Check signatures in the installed scripts first. Validate engine behavior with the diagnostic server, an isolated profile and a fresh mission instance ID. Keep third-party material under ignored `reference/` or `build/` directories.

| Source reviewed | License and dependencies | SGC use |
| --- | --- | --- |
| [StarDZ Modding Skills](https://github.com/StarDZ-Team/Dayz-Modding-Skills/tree/3f07308589d4be1c3fa20cf303c741a2f03655fa) | MIT. Markdown and examples can be read locally without a service. | Use the Enforce scoping, API and build references during review. Validate each example against the installed game because the skill describes patterns across versions. |
| [Agentic-Z](https://github.com/DayZ-n-Chill/Agentic-Z/tree/4c5263f768acc2f8e07157057397e6640ba148b1) | Custom source-available license, with redistribution and commercial restrictions. Offline validator uses Python. The wider kit includes Node tooling, DayZ Tools wrappers and optional hosted search. | Keep the offline validator outside SGC source. Its Enforce and module checks can flag review candidates. Retain local staging and diagnostics for packing and engine proof. The full plugin, RCON workflows and hosted embedding service remain outside the project. |
| [Bohemia DayZ Script Diff](https://github.com/BohemiaInteractive/DayZ-Script-Diff/tree/78be1c402eec249e4e4cdac7e1fef71006e94d20) | DayZ Public License. Plain Enforce source, with attribution, noncommercial and DayZ-use conditions. | Trace vanilla action conditions, material consumption and native signatures. Check the extracted installed build when the published branch differs. |
| [Expansion Scripts](https://github.com/salutesh/DayZ-Expansion-Scripts/tree/14fd692bd7eb46df05853ea31ee3d481239a826c) | The reviewed experimental tree exposes source and has no root redistribution license. Expansion scripts depend on DayZ and other Expansion modules. | Reference eAI navigation, FSM recovery, bandaging, market and vehicle code. Bind SGC to the installed version's declarations and use a native fixture before enabling an action. |
| [DayZ Internal File Finder](https://github.com/yadzapp/diff/tree/7338587e5ad7d1512ded1fae1b1034fa88a07d1b) | MIT for the indexing application. The indexed game source follows its own terms. Node 20 or newer for the local generator. | Use the public browser index for quick versioned search and inheritance lookups. Build the local index only when offline search needs it. |
| [SoZ SmartAI](https://github.com/naxIO/SoZ_SmartAI/tree/1b3100d9fbe707b1039a63b8c7f107aa8ccd2481) | No root license at the reviewed revision. Its patches depend on Expansion AI. | Study detection thresholds, crouch travel, disengagement and waypoint recovery as design ideas. The source changes some of the same eAI methods SGC uses, so keep its mod and code outside this installation. |
| [StarDZ Modding Wiki](https://github.com/StarDZ-Team/DayZ-Modding-Wiki/tree/e8d971e3941c274befdd6596baba2e5119efb3e4) | CC BY-SA 4.0. Markdown is directly readable. The optional site build uses VitePress and Node. | Consult the performance, script module, Central Economy and navigation articles. Verify recommendations that affect tick cost with local measurements. |
| [DayZ Labs](https://github.com/Borcioo/dayz-labs/tree/dbd6ad3e54e30c81a9aeb88fcb9f60f007804c2a) | GPL-3.0. Windows, DayZ and DayZ Tools. Source targets .NET 8. The prebuilt release is described as self-contained. | Its log classifier and Central Economy tools are relevant if the current tools leave a gap. Its tray, service lifecycle and build wrappers duplicate the team's current workflows. |
| [DayZ AI Puppet](https://github.com/awdemos/dayz-ai-puppet/tree/65aca339ffdee19d52646d5f9a6706a2ad93b292) | MIT declared in package metadata. Python 3.11+, local screen capture and input dependencies, and an external Kimi model in its default loop. | Keep as an experimental reference for separating fast reflexes from episodic memory and slow planning. SGC uses its server-authoritative bridge and local Qwen. |

## Local development workflow

1. Use the installed scripts and the pinned references to find the declaration, the action conditions and actual inventory mutations.
2. Run the Node suite with `node --test tools/*.test.mjs` from an environment that expands globs. On Windows PowerShell use `$tests = (Get-ChildItem tools -Filter 'sgc*.test.mjs').FullName` followed by `node --test @tests`.
3. Pack the candidate with `tools/pack_mod.ps1 -StageOnly`. The command returns the PBO path and SHA-256 and keeps production untouched. DayZ Tools packed a candidate in a fresh build directory while the live PBO hash remained unchanged.
4. Use an isolated DayZ profile to run `tools/test_sgc_resource_fixture.ps1` with the relevant case. Verify the outcome in the snapshot receipt and the real world or inventory. A PBO build verifies packaging. Loading a mission verifies Enforce compilation and dependency resolution.
5. Check performance and save integrity under the same workload before promoting a change. Use matched server timing and client presentation intervals for player-facing claims.

The pinned Agentic-Z script validator ran with the local Python interpreter and the extracted vanilla and eAI references. Its first pass reported five errors for three declarations in Expansion territory and navigation modules outside that reference set, plus 49 warnings. The tested package compiled and ran in the engine. Use the validator findings for review and supply matching reference modules when checking cross-mod types.

## Client frame capture

Use the reviewed PresentMon 2.6.0 x64 binary from Intel under `build/sgc-presentmon`. With the DayZ client running, `tools/measure_sgc_client.ps1 -Seconds 180` captures that process for a bounded interval. It leaves input tracking off and writes the raw trace to the ignored build directory. Pass `-CsvPath` to analyze an existing PresentMon v2 CSV with dated CPU starts and display data. The report takes the swap chain with the most displayed frames and counts CPU frame-start gaps of at least 50 and 100 ms alongside display, CPU-busy and GPU-busy percentiles. Match capture timestamps with the DayZ server timing logs and record the connected population, game location and workload so comparable runs can be repeated. [PresentMon release](https://github.com/GameTechDev/PresentMon/releases/tag/v2.6.0) [PresentMon console reference](https://github.com/GameTechDev/PresentMon/blob/v2.6.0/README-ConsoleApplication.md)

A three-second trace successfully started and stopped with the headless server selected, which rendered no frames. The parser passed two synthetic swap-chain, timing and process-selection tests. The PowerShell wrapper reproduced a known 62 ms gap from a fixture. A synchronized gameplay capture remains pending.

For a paired capture, record a server soak that starts before and ends after the client trace. Pass the two captures to `node tools/sgc_soak_report.mjs <soak.jsonl> ../profiles <frames.csv>`. The report counts complete common windows with a gap of at least 50 or 100 ms in the client, the server, or both. Co-occurrence in a timing window helps prioritize investigation. The trace also reports CPU and GPU busy time from the PresentMon v2 columns. The pinned PresentMon version writes local timestamps. The comparison uses the soak's UTC offset by default and accepts a client process ID and UTC offset as two additional arguments. [PresentMon v2.6.0 CSV writer](https://github.com/GameTechDev/PresentMon/blob/v2.6.0/PresentMon/CsvOutput.cpp)

## Extended server capture

From the SGC checkout, run `tools/measure_sgc_soak.ps1 -Seconds 1800 -IntervalSeconds 20`. The recorder follows one production PID and writes to `build/sgc-soak/`. It samples private memory and working set, host commitment and paging, per-thread CPU time, disk counters, roster, local client presence and loopback game-query latency. It records a terminal event on completion or process change. Each capture includes the loaded package's on-disk SHA-256 and the relevant log names. Start after DayZ has created its RPT. The recorder requires one RPT within the first five seconds of the process start. The report can recover an older capture when its recorded files are absent and exactly one matching log pair exists within that interval.

Short captures can add `-DetailedHost` for per-logical-processor utilization and aggregate Windows network-interface counters. Interface errors and discards cover local adapters across applications. Use a connected gameplay test for peer latency and packet loss. The host report leaves interface names and addresses out of its output. [Microsoft network performance counters](https://learn.microsoft.com/en-us/windows-server/networking/technologies/network-subsystem/net-sub-performance-counters)

Pass the emitted capture path to `node tools/sgc_soak_report.mjs <capture.jsonl> ../profiles` to align complete mission-frame windows with clutter and pond warnings, engine physics errors and Expansion entity storage traces. The report breaks the capture into five-minute blocks, groups physics layer mismatches by model, and counts events before the bridge starts. Correlations describe events in the same timing windows. The game-query measurements cover the loopback Steam query endpoint. The staged `checkpoint` phase times the bridge's own scheduled native persistence calls.

The private-memory hourly rate uses the elapsed times of the first and last valid private-memory readings. Legacy samples can use heartbeat uptime when both endpoints have it. Missing or non-increasing endpoint clocks leave the rate unavailable; it is a sampled change, not proof of a leak.

The mission-update callback rate tracked the built-in `logAverageFps` output in two isolated Utes controls. At the 60 and 120 FPS caps the stable built-in readings were 60.07 and 119.86. The callback rates were 59.93–60.27 and 119.90–120.03 per second. The script getters `GetLastFPS()` and `GetAvgFPS(64)` read 14.2857 at both limits on the headless diagnostic. Use mission-update counts and gaps for the current production capture. Measure client presentation and replication separately. The built-in RPT average requires `-doLogs` and does not give tail latency. [Bohemia server configuration](https://community.bistudio.com/wiki/DayZ:Server_Configuration) [Bohemia script declarations](https://github.com/BohemiaInteractive/DayZ-Script-Diff/blob/main/scripts/3_game/global/game.c)

`MeasureMissionDispatch` in the performance settings adds two clock reads per mission update. It defaults to false and is read at startup and during the existing five-second performance settings refresh. With it enabled, the worst update records the interval from the previous sample until entry into this mod's mission callback and the time in the parent mission callback. The first interval can contain native simulation, logging, and time waiting to be scheduled. Keep this extra timing to controlled trials and report its setting with the measurements. If tracking a recurrence, collect the initial and recurrent memory-region totals on the same DayZ process.

The staged `MeasureExpansionCe` switch times the installed Expansion central-economy callback for registered survivors. `expansion_ce` includes the callback's inherited work and any persistence it performs. The individual group save duration remains part of that inclusive callback time. The `checkpoint` phase covers bridge-initiated persistence. The isolated fixture invoked the installed callback on live test survivors and verified native group files, timing output and the ability to disable measurement during the same process.

The newer staged `MeasureSnapshotWrite` switch uses the game's existing pretty JSON serializer and direct file overwrite. It reports serialization and open, write and close separately on the exact worst mission update. Those values are subdivisions of the inclusive snapshot phase and can include time waiting to be scheduled. The normal writer remains the default. [Bohemia JSON file loader](https://github.com/BohemiaInteractive/DayZ-Script-Diff/blob/main/scripts/3_game/tools/jsonfileloader.c)

The staged timing package also writes the offset from the reporting window's end to its worst mission gap. The soak report uses that offset to count terrain warnings, physics errors and Expansion storage hitches logged during the estimated gap interval. The wall-clock interval comes from the script log's report timestamp, so compare overlapping events with phase timings and timestamp uncertainty before attributing a cause. Older captures still report full-window counts.

`tools/measure_sgc_memory_map.ps1` returns totals for committed and reserved memory by region type and size band. It queries memory-region metadata through Windows, so it can distinguish growing private commitment from additional mapped regions. The aggregate does not identify allocation call stacks. [Windows VirtualQueryEx](https://learn.microsoft.com/en-us/windows/win32/api/memoryapi/nf-memoryapi-virtualqueryex)

During a repeatable stall, run `tools/measure_sgc_thread_window.ps1 -Seconds 45`, then pass the emitted path to `node tools/sgc_thread_window_report.mjs <threads.jsonl>`. This samples Windows thread states and CPU counters for the current DayZ process every 100 ms by default. Recorded wait classifications are observations at the sample time. For stacks and precise scheduler waits, use a permitted Windows Performance Recorder CPU trace in a separate controlled window. Keep its output local. [Microsoft scheduler trace reference](https://learn.microsoft.com/en-us/troubleshoot/windows-server/support-tools/support-tools-xperf-wpa-wpr)

## Small-map engine verification

The official Utes sample ran the distance-policy fixture with peaks of 1,583 MiB in the standalone shell and 2,132 MiB with the staged bridge, CF, Dabs Framework and Expansion. Build the sample terrain assets in an ignored local directory. The engine needs a binarized WRP, the terrain data, Central Economy and navigation packages. The test mission uses the `sgcLite.utes` name and `tools/fixtures/sgc_lod_control_init.c`. Keep profiles, ports and storage distinct from production. The Utes run covers engine compilation and controlled observation transitions. Deer Isle geometry and approaches by actual players require separate tests. [Bohemia terrain sample procedure](https://community.bistudio.com/wiki/DayZ%3ATerrain_sample) [Pinned sample and license](https://github.com/BohemiaInteractive/DayZ-Samples/tree/da5e5437c9502620d9853fb6eed14701135ab2ea)

`tools/test_sgc_lod_lifecycle.ps1 -StageManifest <verified-stage.json>` checks the local prerequisites. Add `-Run` for the isolated living-body save, removal and restore sequence. The fixture checks the world entity count at each step, compares equipment and nested cargo, verifies saved vitals and placement, and rejects a duplicate restore. It needs the prepared Utes terrain and at least 4,950 MiB of available host memory at launch. It is separate from the distance-policy fixture and has no production activation path.

The runner checks for a DayZ client and for `RustClient` at preflight, immediately before launch and while waiting for fixture results. Supply `-AdditionalGameProcess` with the process names of other games that share the host. The memory and zero-player checks also run throughout the fixture.

## Clan material delivery fixture

Load a staged package in a fresh Chernarus diagnostic control profile. Run `tools/test_sgc_resource_fixture.ps1 -Profile <isolated-profile> -Case clan-delivery`. Use a flat site so two same-clan fixture actors can start about ten metres apart. The test checks that a transfer at that range leaves the donor's stack intact, then requires a native approach into two-metre range, a matching transfer receipt and equal inventory changes on both actors.

The planner's `nativeClanDelivery` resource capability is opt-in. Enable it only in a matched isolated integration trial until the native case and the planner-driven handoff pass. An approach reservation guides movement and leaves construction progress dependent on the existing transfer and build receipts.

Before seeding the restore test's known vitals, the lifecycle mission records two native metabolism observations at least 20 seconds apart. The result includes energy, water, player selection, modifier status, and whether the actor appears in the engine world player list and Expansion's scheduler array. A passing observation phase confirms that the fixture read the values. Inspect both observations for actual decay and compare against Deer Isle before changing any production modifier.

## Inference memory guard

For an isolated hybrid planner trial, set `SGC_REASONING_MODE=hybrid` and `SGC_REASONING_HOST_GUARD=1` when starting the planner. The staged `hostMemory` settings in `arena/sgc-reasoning.json` default to disabled. The guard reads Windows host free memory through Node at most once every five seconds while the planner is active. It admits new 8B requests at 4,096 MiB and 0.5B requests at 2,048 MiB. After a block, the affected backend needs an extra 512 MiB before accepting new decisions. The existing deadlines apply to in-flight work. The planner keeps executing deterministic decisions when both backends are gated. The observer can show sampled RAM and backend availability.

This guard controls new requests. Model startup and shutdown, GPU and VRAM qualification, and the connected gameplay acceptance gate are separate. Keep it disabled in production until the isolated model and observer comparison.

## Codex recovery after usage resets

The installed VS Code extension ships Codex CLI `0.171.0-alpha.13.2`. Its generated app-server schema exposes a `usageLimited` goal state, idle and active thread status, and account rate-limit windows. The official goal methods can read and update a stored goal. The documented update takes a desired state and has no condition that checks the prior state atomically. CLI and SDK resume existing threads. A supported way for an external worker to attach to this existing Work session and resume its goal only while it remains usage-limited after a reset remains unverified. A separate runner could race an active session or an intentional pause. [App-server protocol](https://learn.chatgpt.com/docs/app-server) [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk) [Codex Goals](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex)

A read-only probe through the bundled CLI opened a temporary app-server connection. The official APIs returned the correct SGC thread and its active persisted goal. The separate connection reported the thread as `notLoaded` while work was ongoing. This shows that the runtime flag in that connection cannot establish that the existing client has stopped. The probe closed normally after reading the two statuses.

`tools/check_sgc_codex_recovery.ps1` is an opt-in notification check. Run it on a fresh local JSON summary of the supported `thread/read`, `thread/goal/get`, and `account/rateLimits/read` responses originating from the same authorized client session. Keep just the fields shown below. Collect both live windows when present and use UTC Unix seconds for timestamps. Check once with the exhausted limits and again with a fresh reading after the reported reset; the elapsed time alone is insufficient evidence.

```json
{
  "observedAt": 1795731000,
  "thread": {"id": "example-thread", "status": {"type": "idle"}},
  "goal": {"threadId": "example-thread", "status": "usageLimited", "createdAt": 1795729000},
  "rateLimits": {
    "limitId": "example-limit",
    "primary": {"usedPercent": 100, "resetsAt": 1795732000},
    "secondary": {"usedPercent": 22, "resetsAt": 1796000000}
  }
}
```

```powershell
.\tools\check_sgc_codex_recovery.ps1 -ThreadId example-thread -EvidencePath .\build\recovery-evidence.json -Audible
.\tools\fixtures\test_sgc_codex_recovery.ps1
```

A confirmed reset prints a manual-continuation alert for the original thread once per reset. `-Audible` adds a Windows sound, and `-Disabled` skips the check. The script runs once and exits. It stores only thread-scoped observation state and locks it against concurrent checks. The fallback uses local output and requires the operator or an existing authorized client to provide official observations. The tests covered 19 cases including stale evidence, another thread, a different goal, multiple exhausted windows, duplicate workers and observations, disabled checks, manual pauses, blocked goals and completion.
