# SGC Living World AI development plan

## Current development status

Production uses the Node World Planner, the ISU mission bridge, Expansion AI and Qwen 2.5 0.5B on one Windows PC. The roster has 30 configured physical survivors and ten clans. The separate upstream Python runtime remains available for its original modes and test suite. The [milestone ledger](sgc-intelligence-milestones.md) tracks the deployed package and verification.

The first distance policy passed the 30-actor isolated test and reduced Deer Isle object queries in a zero-player control. Production still uses fresh nearby observations. Player approaches, replicated movement and safe unload and restore remain separate tests. The long capture confirmed substantial private memory growth and both bridge and pre-mission stalls. Run further production probes only when they distinguish possible causes. Advance independent gameplay and lifecycle fixtures during the wait.

The next resource check uses a real builder with a carried log and a missing saw. The staged planner can start an industrial supply expedition in that situation, even with zero nominal logs and planks. It uses recorded navigation failures to skip unsafe expedition approaches. Verify an alternative route, saw pickup, native processing and resulting inventory in an isolated run before changing the live planner. The autonomous headquarters chain remains open.

### First BS base layout

Use one shared two-by-two footprint with four native foundation tiles on the installed 4 m grid. Start in FreeBuild outside another owner's territory. Finish the first foundation so it can support the next snap, then snap and finish the remaining three. The saved layout specifies seven exterior walls and a single doorway on the north edge of the west tile. Keep the four internal edges clear and reserve one roof panel per tile. The optional command cabinet is planned away from the entrance. Its foundation-top support needs native validation.

Give the survivors a reviewed layout and a task from its dependency order. Read actual material bills from the active BS configuration. Have scouts check ground and access, gatherers and haulers deliver real supplies, and permitted builders place and finish the native pieces. The placement and material receipts advance the project. In the final check, one survivor must walk in through the working door, cross the floor seams and walk back out after the roof is installed. Verify the cabinet can be used from inside if it is placed.

The planner stores the enclosure design with the foundation graph. It currently dispatches the existing foundation and north-edge jobs. The complete perimeter, roof and cabinet support still need native verification and planner dispatch. [BS Base Building wiki](https://github.com/cjcarw/BS-Base-Building/wiki)

The staged delivery logic can ask a willing runner to approach an observed clan teammate equipped for the current construction stage. It prefers an assigned builder and reserves one meeting for up to 35 seconds. The native approach checks current clan, range and ground clearance. Verify movement, inventory conservation and a complete planner-driven delivery in the isolated game before enabling the delivery capability.

The isolated lifecycle runner also samples the hunger and thirst modifiers before setting its known restore-test vitals. Measure whether the installed native player scheduler includes the fixture actor, then compare with a connected Deer Isle run. Natural decay, native consumption and goal recovery each require their own evidence.

## Source baseline and audit

Baseline ISU commit `3445b27989f31f1b83f1dc11e8a3743da5e3ce92`. This is a static architecture review. The inventory covers the mod packages, Python runtime and tests, arena data, tooling, and assets. Runtime conclusions need dedicated-server evidence.

| Source area | Existing behavior and reuse | Limits for Living World |
| --- | --- | --- |
| `mod/IsuSurvivor` | `IsuMissionServer.c` starts discovery, arena, nameplate and command ticks. `IsuBridge.c` owns eAI actions, observation, command handling and markers. `IsuProtocol.c` defines bridge DTOs. `IsuEAIPatches.c` supplies registry and eAI behavior overrides. | Large bridge mixes gameplay, diagnostics and arena responsibilities. Patches and script load order need checking against the installed Expansion build. Existing arena camp setup in `IsuArenaControl.c` creates a tent and fire as fixtures. |
| `daemon/bridge.py`, `dayz_mcp.py`, `tactics.py`, `survival.py` | Reuse bridge discovery/acknowledgments, movement and pickup patterns, local search, food/water/medicine policies, interruption and bounded survival memory. MCP tools already compose travel, looting, cooking, fishing and crafting. | One mailbox/active command per agent, with command replacement and an observable acknowledgment gap. State is rewritten on a one-second game tick. Pickup often resolves by class/proximity. Crafting uses separate consume calls followed by a direct output grant. Living World needs exact targets, safe action outcomes and a narrower tool surface. |
| `daemon/run_agent.py`, `arena_supervisor.py`, `orchestrator.py`, `missions.py`, `players_registry.py`, `agent_paths.py` | Reuse roster concepts, worker lifecycle, per-agent homes, situational updates and mission boundaries. Inventory snapshots and body adoption offer recovery patterns. | Arena supervision owns configured spawn locations, loadouts and sessions. Existing snapshot replay rebuilds inventories. This cannot be the authority for live assets. No clan membership transactions, property registry, durable build jobs or cross-agent reservation model were identified. |
| `daemon/llm_backends.py`, `provider_worker.py`, `preflight.py` | Reuse provider selection, decision parsing, bounded worker responses and validation. Upstream also ships a local llama launch script. | Hosted API config requires an HTTPS endpoint and a key. Validate the local execution path or design an explicit loopback adapter. Use one bounded strategic request policy for both modes and keep prompts separate from player chat. |
| `mod/IsuVoice`, voice daemons, spectator/reporting utilities, `voice/` | Existing arena menu, radial commands, HUD/nameplates, voice RPC, Discord/mic, TTS and reporting. Preserve as optional integration and use diagnostics where practical. | Keep voice and UI outside the first gathering loop. Test RPC and Expansion marker interoperability separately, including resets and reconnects. Verify asset terms before redistribution. |
| `arena/`, `agent_home/`, `mod/loadouts/`, `tools/`, tests | Configuration and personas, memory files, loadout examples, pack/install/start/stop scripts, contract checks, and Python unit and smoke tests. | Arena profiles and prebuilt gear belong to legacy mode. Review any install or launch script before reuse because it may write server settings or files. Python and static checks cannot establish engine behavior. |

### Critical findings

- `IsuBridge.c::CmdBuildFenceFrame` searches for two logs, creates a Fence with `CreateObjectEx`, deletes the selected logs, creates replacement attachments, and calls `OnPartBuiltServer`. It does not establish normal player placement, tool checks, ownership, atomic outcomes or restart recovery. Use it to locate code to investigate. Leave this command outside Living World.
- `tactics.py::craft` consumes inputs individually, then calls `spawn_item` or `give_item`. Failure between steps can lose resources. Upstream body and loadout restoration likewise recreates items. Keep these legacy paths outside the new resource economy. Review any other gathering macro that uses synthetic outputs before admitting it.
- `arena_supervisor.py` has map-specific mission and coordinate tables. DeerIsle needs an explicit map profile and measured path/terrain behavior. Existing eAI and Expansion compile dependencies do not establish compatibility with the installed server mod stack.

## Proposed design

DayZ and Expansion own real objects and short-timescale behavior. The Node World Planner owns bounded planning, job scheduling and durable strategic records. It chooses a goal and an offered candidate ID, such as `gather_for_fence` at a known site. Deterministic code calculates missing inputs, decides which job step applies and verifies outcomes. The model has no direct game bridge access in Living World mode. Local and hosted providers share an intent schema and a deterministic planner handles outages or invalid replies. Hosted payloads use scoped observations and pseudonymous IDs.

Use a versioned configuration split between world rules and map sites, planner/provider settings, and feature toggles. Example fields include `enabled`, `allowedSiteIds`, `maxActiveSurvivors`, `scanBudget`, `planningIntervalSeconds`, `providerTimeoutSeconds` and `allowRaiding`. These are proposed configuration names. Secrets come from the environment. Keep fixed map coordinates in the map profile and verify them at runtime.

Use stable agent, site and job IDs, bounded command IDs with server epoch and expiry, and one active mutating command per survivor. A world-side receipt records accepted, running, committed, failed or uncertain. Sidecar storage records plans and observed receipts. A durable process store such as SQLite is a candidate for job state and uniqueness constraints. Engine state remains authoritative. If failure spans the engine and the database, reconcile live inventory, construction state and ownership. Mark ambiguous actions for review instead of blindly retrying or spawning compensation. Serialize conflict checks and reserve shared items and site slots with expiry. Provider output cannot select arbitrary class names, coordinates or tool calls.

When a pending action records its dispatched action name, the planner holds a same-ID receipt with a different or missing action rather than learning from it. Urgent bleeding and provisioning can still interrupt the hold. Older pending records without an action name retain their existing ID-based handling; this check does not establish server-process identity.

Survivor snapshots require finite, non-negative uptime and explicit native boolean or numeric alive and spawned flags. A malformed snapshot is unreadable rather than evidence of an unused slot. Clock and lifecycle validation alone cannot identify closely spaced server restarts.

Automatic survivor replacement uses a fresh, current-epoch engine death that remains confirmed for three minutes, then selects from the active mission's Expansion `SpawnSettings.json` locations and validates clear ground in the bridge. Native save directories, restore-attempt markers, existing persistent groups and conflicting bodies block a new spawn; prior-session deaths and missing or ambiguous archives remain held for reconciliation rather than being treated as proof that an identity can be recreated.

## First implementation after approval

Scope one survivor, one configured DeerIsle site, one vanilla fence foundation, and a bounded set of natural loot locations. The survivor gathers tools and materials through actual game actions. The first test can manually seed ordinary world loot as a fixture. A second test must work through normal configured loot or verified resource nodes. All quantities and tool requirements must come from the pinned recipe and construction source and be confirmed in game.

| Milestone step | Design and completion condition |
| --- | --- |
| Observe and select | Read bounded nearby objects, carry capacity, vitals and site state. Score safe reachable candidates and build a missing-input list. Represent item targets with short-lived server-generated references bound to the specific entity and refreshed after restart. |
| Gather and haul | Use existing eAI movement and pickup as candidates. Add exact-target and range, ownership, condition, quantity and cargo validation. Move one bulky item at a time and stage it at the approved site. Use verified native harvest or recipe behavior only where required and available. An unavailable action blocks the job with a reason. |
| Place and construct | Acquire the required real kit, materials and tool. Reserve the site. Verify slope, clearance, height, permissions, protected areas and player proximity. Use the verified authoritative placement, attachment and construction path, then read back the build part and physical resource changes. Do not substitute the upstream direct-spawn fence helper. |
| Recover | Stop for danger, restart, unreachable terrain, a stolen item, or a full inventory. Replan from observed state. Resume only when the item and base stage can be identified safely. Keep legitimate partial construction and protect tools/materials from duplicate consumption. |

**API verification gate.** Existing source confirms use of `GetObjectsAtPosition3D`, eAI inventory operations and the experimental construction callback. That evidence does not establish the supported NPC action path for kit deployment, chopping, carrying logs, transferring attachment stacks or using a build tool. Locate the precise Vanilla and Expansion declarations and call sites from the installed version. Compile a small isolated spike and test with a real eAI entity. If an authoritative action is player-only, find a supported server-side equivalent with the same checks or stop that phase for approval of a revised design.

## Roadmap and acceptance gates

| Phase | Deliverable and exit evidence |
| --- | --- |
| 0. Baseline and API spike | Pin server and mod versions, reproduce the upstream arena on an isolated profile, record baseline server FPS and script logs, verify exact action and placement APIs, and map one DeerIsle site. |
| 1. Gathering and foundation | Ship the first workflow behind disabled-by-default flags. Verify one complete cycle using real inputs, failed and interrupted steps, no duplicates, and one visible foundation on a connected client. |
| 2. Persistence and survival | Reconcile the same survivor, items, site and unfinished jobs after save, graceful restart and abrupt failure. Add approved native gathering and crafting recipes, reusable storage and staged expansion. Require no inventory replay duplication. |
| 3. Groups and economy | Add durable membership, recruitment, relationship and memory events, shared stockpiles, trade, configurable personalities and diplomacy. Verify conflicting or simultaneous offers and member departures. |
| 4. Territory and conflict | Add territory claims, patrol and defense policies, and separately enabled raids between AI clans or against eligible player bases. Honor server raid hours and safe zones. Test abandonment and migration with live-world-like fixtures. |
| 5. Population and release | Profile the existing 30 survivors across quiet and populated sessions. Track server frame time, bridge cadence, scan cost, memory, inference latency, fallback rate and player impact. Stagger scans and skip redundant requests. Keep the roster at 30 until reliability, performance and a population change are approved. |
| Parallel. Hybrid reasoning | Keep Qwen 2.5 0.5B on loopback. After the production performance gate passes, qualify Qwen 3 8B Q4_K_M on Vulkan with 30 survivors on the same PC as the DayZ client and server. Measure host and GPU headroom, client frame pacing, server stalls and fallback recovery with agent state intact. |

DayZ Server, the DayZ client, the SGC planner, the observer and inference share one Windows PC with an Intel Core Ultra 7 265KF, RX 9070 XT with 16 GB VRAM and 32 GB RAM. SGC service endpoints use loopback. Keep all 30 identities and persisted world state through performance trials.

The simulation LOD milestone starts with measured full-rate and reduced observation work on physical actors. Test tier transitions, hysteresis, combat and inventory consistency near a player before enabling it in production. Far virtual simulation needs a proven, reversible handover of positions, inventories and project state before it can affect the world.

The first physical LOD candidate uses the optional `LodEnabled` field in `sgc_performance.json`. It defaults to disabled. When enabled, defaults protect the first 500 m, require an additional 150 m and eight quiet seconds before reducing observations, and cap reuse at 2,800 ms. A sampled human in transport adds 300 m of approach allowance, compared with 40 m on foot. The live engine handles movement, combat and world interactions. The bridge refreshes vitals, inventory, and command receipts each slot tick. Protected activity forces a fresh scan. A 1,500 m virtual distance parameter classifies potential candidates and keeps their actual physical state visible to the observer. [Configuration example](examples/sgc_performance.json)

Expansion 1.9.85 has a dormant FSM for a stationary AI with no visible player or immediate danger. The installed group code saves to native member files, schedules group deletion, and has cleanup paths that delete persistence. Group load can return success after a member fails to restore. A future virtual handover needs a durable record, independently verified member data, protected transaction state, and one verified live entity at a safe position. Test an interruption between checkpoint and removal, a contested approach during restore, and conservation of health and equipment before connecting that lifecycle to a distance setting.

Evaluate these milestones by dependency. Retain the production rollback point, preserve persistence and use the least disruptive environment that can verify each operation. Record the exact blocker and the remaining evidence when an integration test cannot proceed. Continue unrelated work that has verified prerequisites.

The isolated DayZ control confirmed a native same-clan transfer with exact inventory changes on both survivors. Deer Isle transfers need their own receipts. Live carried-log sawing now produces planks and confirms pickup into inventory. The stocked-plank-pile route has isolated server proof and awaits its live rollout. A clan headquarters still needs a survivor to complete the material bill, reach the planned site and verify placement. The observer shows material deficits, active reservations, persisted builder assignments and confirmed transfers. Track active tests and the model benchmark in the [milestone ledger](sgc-intelligence-milestones.md).

The hybrid router has passing tests for admission limits, timeouts, cooldowns, recovery and model output validation. The current live 0.5B endpoint also answered a direct router smoke test. The production rollout requires a permitted sidecar reload. Activating the GPU service requires host and GPU memory headroom, followed by a live 30-agent observation window.

With the staged timber package, a Chernarus survivor walked to a standing tree, collected the logs and converted one into four carried planks. The same isolated check covered source depletion and conservation of the hatchet and saw. The remaining timber gate is an autonomous Deer Isle receipt chain. The two-survivor headquarters fixture confirmed a plate delivery, native placement, and the exact bill of materials consumed from the ground. The next construction steps are autonomous staging at a reserved site, inventory ownership checks, and a shared ledger that links contributions to construction receipts. Follow with foundations and floor upgrades.

The active performance work measures the 30 survivors with the existing Qwen 2.5 0.5B backend. The bridge staggers updates and can reuse short-lived nearby observations while verifying commands, inventory, and vital state on each update. The live comparison and client frame evidence determine when the 8B production trial can begin. Gameplay integration work can continue in isolated controls.

## In-game verification checklist

- Compile against installed DayZ and Expansion variants. Verify actual configured mod ordering and both dedicated-server/client behavior. Test DeerIsle terrain, buildings, shorelines, reachability and navmesh around newly built parts.
- Establish what inventory transfers, placements and tool actions eAI can actually perform. Check object quantity, attachments, condition, tool wear, client replication and persistence.
- Test two actors competing for one item or site, stale observations, repeated commands, cancellations, NPC death, full cargo, interrupted saves, and restart during each mutation. Check both resource loss and duplication.
- Smoke-test upstream arena, companion, chat, UI, voice, and Expansion markers with the new mode disabled. Test malformed decisions and local/hosted provider timeouts with deterministic fallback.
- Verify the shipped dependency, license and asset notices separately. ISU's MIT notice covers original upstream code and tooling as stated in the checkout. DayZ and Expansion content come from their respective sources.

## Development references

- [Agentic-Z](https://github.com/DayZ-n-Chill/Agentic-Z) provides source search, linting, and PBO/test workflows. Treat it as an optional development reference and verify tool-generated suggestions against pinned source.
- [StarDZ DayZ Modding Skill](https://github.com/StarDZ-Team/Dayz-Modding-Skills) is an MIT reference for Enforce Script, layer boundaries, JSON, RPC and performance patterns.
- [Bohemia's DayZ Script Diff](https://github.com/BohemiaInteractive/DayZ-Script-Diff) and the version-matched Expansion source are verification references. Record the exact declaration and build tested for each new engine call.

## Phase 0 evidence from the installed server

| Component | Observed identity |
| --- | --- |
| DayZServer and local DayZDiag | File version 1.30.164.289, product version 1.30.164289.70 |
| Expansion Bundle | 1.9.85, Workshop 2572331007, metadata timestamp 5250993907250000000 |
| DeerIsle | Workshop 1602372402, metadata timestamp 5250974606147460463 |
| CF | Workshop 1559212036, metadata timestamp 5250960208020560000 |

Read script entries from the installed PBOs without extracting or distributing their contents. SHA-256 fingerprints follow.

- Vanilla dta/scripts.pbo = 09012CDAE8C4AE2D478CA90F3E2E3F01E435F0F6945A63B7CAE290E3CCDEA28A
- Expansion ai_scripts.pbo = B5A3D9E71D41E6BB4C9B2721E389B00920FFE8679C72E3B6FE3BACC90E89E2E2
- Expansion basebuilding_scripts.pbo = 0670073862126BAA3AD27726E1F0C7473139A91F099479558805783CACC9CB6E

### Verified declarations and remaining runtime questions

| Installed source | Static evidence | Dedicated-server check |
| --- | --- | --- |
| Expansion eAIActionManager.c near lines 214 and 252 | Declares ActionStart and PerformActionStart with ActionBase, ActionTarget, ItemBase, and optional Param. The latter sets up pending action data, and the update path has multiplayer-specific branches. | Trace the actual Expansion server-side call path before choosing an entry point. Demonstrate that an eAI action completes on a dedicated server. |
| Vanilla ActionMineTree.c and CraftFenceKit.c | Normal tree action has a server execution handler. The fence kit recipe declares Rope and WoodenStick inputs. | Verify stack quantities, wear and generated resources, then confirm whether AI can run those paths without client input. |
| Vanilla ActionDeployObject.c near line 164 and FenceKit.c near line 19 | Normal deployment calls OnPlacementComplete with the actor and placement transform. FenceKit overrides it. | Confirm the server validates projection, collision and the transform for eAI. Check actual placement and kit consumption on the client and server. |
| Vanilla ActionAttachToConstruction.c near line 101 and ActionBuildPart.c near lines 150–170 | Attachment has its own server execution path. The continuous build checks CanBuildPart before BuildPartServerEx. | Attach real logs, verify the required tool, and compare consumption and replicated results against a human-built control. |
| Expansion basebuilding ActionDeployObject.c near lines 93–238 and ActionBuildPart.c near lines 41–87 | Adds build-zone and territory rules and an admin-only build branch. | Confirm identity and territory rules work for eAI. Fail closed if permission cannot be established. Exclude the admin branch from Living World execution. |

### Isolated spike order

1. Pack the original ISU add-ons with DayZ Tools, using a test output directory. Pass the test path explicitly to the upstream packer because its default deploys to the live server directory.
2. Run the pinned server and dependencies on an unused test port with separate mission, profile, BattlEye and world storage. Use a fresh save and keep player access private. Verify the original arena starts and record an idle server performance baseline before loading the spike.
3. Run the human control, then probe one eAI action at a time in this order: approach and pickup, attachment transfer, kit placement, foundation completion. Use real test loot. Record server/client state and material and tool deltas at each stage. Stop on the first unsupported action and retain the logs.
4. Try invalid placement, denied territory, an interrupted action and a restart. Require clean rejection or a recoverable outcome without duplicate or lost materials before adding a planner.

The installed source audit is complete. This machine has a matching DayZDiag executable. Addon Builder was absent from the default DayZ Tools location, and no DayZ Tools Steam manifest was found in the main library. Packing, the test instance, the performance baseline and eAI action execution remain unverified.

### Isolated server run

DayZ Tools Addon Builder 1.0.240639 packaged both upstream ISU PBOs in build/sgc-test. The command needed an explicit toolsDirectory because the tool did not discover its Steam installation. The isolated DayZ installation needed dayz.gproj, the Sakhal and Nasdara terrain packages, and Dabs Framework. Its client mod list is CF, Dabs Framework, DeerIsle, Expansion Bundle, Expansion Licensed, and IsuVoice. IsuSurvivor is the server-only mod. The game port is 27020 and the configured Steam query port is 27021.

Use the test server process and logs under build/sgc-test for validation. This directory is ignored by Git. The test mission starts with fresh storage and profiles. It retains the live mission's economy configuration, which refers to some mods outside the minimal test stack. Treat economy warnings as a test-profile issue until independently verified.

The corrected DeerIsle boot on 2026-11-24 loaded the ISU PBOs, compiled the World module, and bound the game UDP port. It did not reach Mission startup within the observation window. A modded Chernarus control and a vanilla Chernarus control also failed to reach Mission startup in their observed windows. A DeerIsle retry without the copied job-system settings and with cpuCount=4 had the same result. The test ping remained queued, so frame rate, survivor pickup, and construction are still unverified. The stalled test processes were stopped. Logs are in build/sgc-test/profiles, profiles-control, and profiles-vanilla. Check a vanilla dedicated-server boot from a complete Steam-managed test installation before attributing the stall to ISU.

### Retry with the reduced server launcher list

The 2026-11-24 DeerIsle test used all 57 client and two server-only mods from the updated ServerManager.ps1, plus the IsuSurvivor server PBO. The reduced live list reached 32,213/33,554 kB (96%) of World-module static script memory. The minimal DeerIsle run without the optional IsuVoice PBO used 18,134/33,554 kB (54%). Both bound the game port and stalled before the Mission module or bridge ping completed. No explicit static-memory exhaustion appeared in either observed log. The reduced-stack run has its own profiles-reduced folder and remains running for inspection.

### Main DeerIsle server validation

With the owner's approval, the upstream IsuSurvivor PBO was installed as a server-only mod on the main DeerIsle instance, and the existing StartDayZ.bat launched it on game port 2302. Existing loadouts were retained and missing upstream loadouts were added. IsuVoice was left optional to avoid a client mod requirement. On 2026-11-24 the main server compiled World at 96% static memory and Mission at 59%. The server bridge created state_sgclivecheck.json and acknowledged the read-only sgc-live-bridge-ping with status done. This verifies the bridge path on the main installation. No survivor, construction job, or model provider was started for this check. The server reported existing-world stream errors during loading, and no repair was attempted.

### Viktor local-model pilot

Viktor respawned at the selected Deer Isle test site and picked up a FenceKit from the ground. The portable Qwen2.5 0.5B model ran with llama.cpp on loopback port 8080. The one-shot pilot sent Viktor's JSON personality and a bounded world observation to the model. It selected approach_staging_point, and the ISU bridge confirmed the movement. Node's syntax check passed. Invoke the pilot from the server workspace with `node dayz-ai-survivor/tools/sgc_local_pilot.mjs` or add `--apply` for one validated action. See the milestone ledger for later construction and scheduling evidence.

### Continuous Viktor pilot and placement gate

The local pilot now supports --watch. It observes Viktor every 30 seconds and only calls the model when a site or pickup action is available. It leaves combat, unavailable actions, and ongoing bridge commands alone. The initial watch run observed Viktor alive with the kit at the staging point and entered wait. The one-shot mode remains available with --apply.

The installed eAIBase.StartAction delegates to eAIActionManager.PerformActionStart and returns the action object before completion. Vanilla ActionDeployObject.SetupAction populates the placement transform from a client hologram, and OnStartServer uses the action data to initialize PlayerBase.PlacingStartServer. The kit therefore needs a verified server-side source for that transform before calling the normal action. Confirm the precise action-data extension, Expansion territory denial, projection collisions, cleanup, and kit consumption in a dedicated test before offering deployment to the model. No placement command was added to the live bridge.

### Local microphone pilot

Run node dayz-ai-survivor/tools/sgc_voice.mjs with the local llama.cpp model running on port 8080 and whisper-cli plus ggml-tiny.en.bin in their project-local locations. Open http://127.0.0.1:8787/ on the server PC and use Start recording, then Stop and send. Speech recognition uses local Whisper tiny.en. The helper shows the transcript and reply, and submits a bounded say command to the existing ISU bridge. A prerecorded speech sample verified transcription, and the live bridge acknowledged a test reply. Actual headset capture and reception by a connected DayZ client still require a user test. There is no in-game hotkey or audio output in this pilot.

### Two-survivor and in-game voice pilot

The main server restarted on 2302 through StartDayZ.bat with the signed IsuVoice client mod. DayZ Tools verified the signature and the existing signature-check setting was retained. Install the local @IsuVoice folder in the DayZ Launcher and relaunch the client. With SGC_INGAME_VOICE=1, the microphone service sends the normal text reply and matching prerecorded German voice clips for simple greetings and fence-kit yes/no replies. The bridge acknowledged the voice RPC with zero recipients during the check. Hearing a clip in-game requires a client with the mod loaded within 80 m. Other replies use chat.

Viktor and Birgit have separate JSON personalities and goals. The live bridge confirmed Viktor collected the original kit again after the restart. Birgit chose survey_site and completed her first scouting waypoint near the Spire. Both watchers are running at 30-second intervals. No population test beyond two has been performed.

The guarded sgc_test_deploy_fence_kit prototype was packed only into the isolated build. It passes a placement transform through the existing ActionDeployObject and eAI action manager and checks for a new fence plus consumption of the original kit. The isolated instance compiled its World module, then stalled before Mission startup, so the bridge command and actual placement remain unverified. It was stopped. The main server still runs the earlier IsuSurvivor PBO without this prototype.

### Live autonomy verification

The two live watchers completed survey and return trips using separate personalities and map goals. Birgit also selected collect_scout_supply, used the existing pickup action, and acquired a real GPSReceiver. The live state confirmed the item in her inventory. Viktor retained the real FenceKit. Both watchers now allow safe food and beverage actions at low vitals and can prioritize eligible recovery actions if the local model is unavailable. The eating, drinking, and model-outage paths have not been exercised live. No DayZ server restart was required for these watcher changes.

### Workshop voice, model menu, and native persistence

The active IsuVoice PBO matches Workshop item 3751379952 byte-for-byte. The Workshop download on this PC omitted a detached signature, so the existing SGC key was used to sign a server copy and the same detached signature was added to the local Workshop installation. Signature verification was retained. Local signatures are specific to the PBO version and server key.

The active provider for the two Living World scouts is the project-local Qwen endpoint. The optional Insert menu is upstream ISU Arena. Its Local/Gemma, OpenAI, Anthropic and Codex CLI choices are dependencies of that separate supervisor. This server publishes Living World status to the menu and uses project-local JSON to choose the two agents' provider. Menu Start/Stop was not wired to a worker or to cloud billing because the installed arena RPC does not authenticate administrative requests.

The live build compiled the guarded fence and persistence probes. The first placement attempt timed out with the actual kit still in Viktor's hands. Server settings enable territories and disallow FenceKit outside a territory. The source now reports Expansion's permission preflight before submitting a deploy action; that diagnostic change is awaiting deployment. Do not widen build permissions across the map for this test.

Native Expansion group and entity files were created for both survivors with the dedicated SGC slot names. The sidecar can request restoration once per detected game-server epoch when its own save exists and a known new bridge slot is empty. This uses the native saved entity and has no spawn-item or snapshot replay fallback.

### Verified restart and brain connection

On 2026-11-25 the live candidate compiled World and Mission and created native Expansion group and member files for Viktor and Birgit. After a graceful restart, explicit restore commands returned both living entities at the saved coordinates. Viktor restored 10 inventory entries including the original FenceKit and Birgit restored eight. Item class counts matched on both. The automatic restore request is installed in both watchers. An additional unattended restart is still needed to verify that automation path end to end.

The menu status showed RUNNING - SGC Local Qwen with 2/2 survivors. A new model-selected Viktor staging move returned done through the server bridge. The microphone helper dispatched the Workshop sound set for a fence kit reply to one nearby player. The server can count recipients but cannot verify actual playback from the client.

### First load comparison

At two survivors, a 20-second live sample measured 2.03 server CPU cores, 7,413 MiB working set, and 1.00 state updates per second per bridge slot. At five survivors, the comparable 20.1-second sample measured 2.02 cores, 7,436 MiB, and 1.00 updates per second for each slot. The three added eAI were temporary, unloaded, unplanned probes and were despawned after sampling. This checks bridge and entity overhead only. Five strategic workers, player-facing server FPS, and 10–50 survivors remain untested.

### Live AI-owned territory and Hanna mission

Viktor collected the supplied TerritoryFlagKit and used the normal deploy action on the live DeerIsle server on 2026-11-25. The original kit was consumed, a flag appeared, and Expansion registered SGC Viktor Camp under the AI group's server-owned ID. The follow-up action deployed the original FenceKit inside the territory and confirmed a new fence object plus consumption of the kit. Material attachment, tools, construction parts, and territory reload after another restart remain to be verified. Normal player territory and safe-zone checks remain enabled. The one-time placement marker was moved out of the live profile after the test.

Hanna joined near Viktor with a cooperative scavenger personality and completed stock_viktors_camp after picking up real nails. After the restart her real nail pickup and native save succeeded, and all three Qwen watchers resumed. The menu status showed 3/3 survivors.

English is set for the ISU menu and local model dialogue. The English voice pack is signed and has a greeting and two fence-kit clips. Players need the local @SgcEnglishVoice add-on plus ISU Voice & Menu. The live bridge acknowledged the English greeting sound set, with no player in range during the check. Actual client playback and free-form in-game speech are still unverified.


## December 3 Copilot handover

Next acceptance order: autonomous starter box through cold recovery, matched driving versus idle measurements, and sustained 30-slot operation with identity and inventory continuity. Keep protected interactions and multi-player or fast-vehicle LOD in acceptance. Continue the existing native behavior, survival, clan logistics, navigation, monitoring and startup milestones as dependencies allow.

### Starter-box cold-restart evidence

Run `node tools/fixtures/verify_sgc_enclosure_restart.mjs <proof.json> <save.log> <cold.log>` against the isolated native runner's `verified-cold-storage.json` and the separate server script logs. The verifier requires different process identities, stored world evidence, distinct restore and doorway receipts, and matching class, yaw and durability for all 17 pieces. The runner must separately prove the actual positions, ownership and traversal. Keep WIP fixtures and live world data local.
