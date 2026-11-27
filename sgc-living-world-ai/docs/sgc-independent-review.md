# SGC Living World AI review

This project extends [ISU DayZ AI Survivor](https://github.com/Isualc/dayz-ai-survivor) from upstream revision `3445b27989f31f1b83f1dc11e8a3743da5e3ce92`. Its target is 30 persistent, physically simulated survivors on Deer Isle. It uses DayZ 1.30, Expansion 1.9.85 and the installed construction mods. The server, gaming client, inference and developer tools share one Intel Core Ultra 7 265KF, RX 9070 XT and 32 GB Windows PC.

| Component | Review entry point |
| --- | --- |
| Game bridge | `mod/IsuSurvivor/scripts/5_Mission/IsuSurvivor/IsuBridge.c` and `IsuProtocol.c` own snapshots, validated command execution and receipts. Expansion eAI owns engine navigation and combat. |
| World planner | `tools/sgc_world_population.mjs` drives the 30-slot roster from the DayZ profile bridge. `sgc_goal_plan.mjs`, `sgc_expeditions.mjs` and `sgc_resource_knowledge.mjs` handle planning, failure recovery and known acquisition methods. |
| Group state | `tools/sgc_settlements.mjs` owns project IDs, reservations, assignments and material accounting. Inventory changes and construction depend on game receipts. |
| Reasoning | `tools/sgc_reasoning.mjs` budgets queues, validates choices and falls back to deterministic decisions. The live service uses Qwen 2.5 0.5B Instruct Q4_K_M through llama.cpp on loopback. Qwen 3 8B is a Vulkan benchmark candidate. |
| Observer | `tools/sgc_observer.mjs` and `sgc_observer.html` combine local snapshots, action and plan state, and project data. Keep the observer bound to loopback because live views hold operational information. |
| Profiling | `SgcPerformance.c` samples mission-frame gaps and bridge phases. `tools/sgc_performance_report.mjs` reports tails and event counts. Keep raw logs and profile files with the operator. |

The upstream ISU Python runtime is a separate companion, arena, voice and provider stack. The SGC world planner runs in Node. DayZ profile JSON is its bridge to the engine. Strategic model decisions select from validated intents, while world mutations and confirmation stay on the game server.

## Evidence and rollout status

- Production runs the staggered bridge with 30 configured physical slots and Qwen 2.5 0.5B. The live performance package separates the engine query timer and defers observation allocation until an object passes filtering. All 30 survivors returned after deployment.
- In isolated 30-survivor runs, nearby work fell from 5.48 to 4.46 seconds over 2,700 observations. The updated bridge produced fresh survivor snapshots and the engine confirmed handoff, sawing and rag crafting. The live 285-second post-deployment sample recorded 8 gaps of at least 50 ms and a 112 ms maximum. The earlier, aged process recorded 56 such gaps and a 67.4 ms maximum. Terrain activity and process age differed. See the ledger for the measured native query cost and the closer-uptime comparison.
- Two live observation-cache trials produced conflicting stall results. Production uses fresh scans with `NearbyReuseMs: 0`. Keep the performance and Qwen 3 8B rollout gate open pending synchronized gameplay-client and multiplayer measurements.
- Production logs confirm combat recovery using the original plan, live carried-log processing and continuity of existing expeditions after restart. An isolated low-vitals case verified native food and water consumption and resumption of the same goal. The isolated clan-building fixture confirmed a physical transfer and exact native headquarters material consumption. Both new cases require their own live acceptance tests.
- Staged waypoint recovery records failed destinations and origins, applies a cooldown and reconsiders routes as circumstances change. Its unit tests passed. Run controlled blocked-route and same-situation personality trials before promoting that work.
- A 30-minute production soak reported ten gaps of at least 50 ms and a 157 ms worst gap, in a window with a 150 ms bridge batch and 112 ms native query. On the successor process, five minutes of aged-server sampling produced 657 gaps of at least 50 ms. The recurring stalls reached 253 ms while the longest bridge batch in that window was 24 ms. The same package and roster produced six such gaps in a five-minute sample after a graceful restart. Private memory grew in every capture. See the ledger for the distinct timing patterns, host pressure and terrain and physics counts.
- Bohemia's smaller Utes sample allowed the native diagnostic to run within the host budget. The staged distance policy passed 18 assertions and completed a full, reduced, full cycle with two actual Expansion survivors. The exact worst-update markers appeared in the same native run. Check a real human and vehicle approach on Deer Isle before promoting the distance policy. Virtual handover and sustained shared construction remain open.

See the [milestone ledger](sgc-intelligence-milestones.md) for test counts and the [roadmap](sgc-living-world-plan.md) for acceptance gates.

## Reproducing the checks

1. From the SGC project directory with Node 22 or newer, run `$tests = (Get-ChildItem tools -Filter 'sgc*.test.mjs').FullName` and `node --test @tests`. This exercises utility decisions, persistence, navigation failure recovery, resource recipes, project accounting and model routing. Run `tools/fixtures/test_sgc_codex_recovery.ps1` for the notification tests.
2. Install DayZ and DayZ Tools through Steam. Set `DAYZ_TOOLS_DIR` when Steam uses a custom library. Run `tools/pack_mod.ps1 -StageOnly` and keep its SHA-256. Check the [tooling assessment](sgc-development-tools.md) for separately obtained API references.
3. Load the staged PBO in an isolated diagnostic server with fresh profile, storage, ports and instance ID. Add the installed runtime dependencies and the Chernarus fixture from `tools/fixtures` when applicable. Run `tools/test_sgc_resource_fixture.ps1` with the isolated profile and named case. Preserve the game receipt, inventory counts and snapshot observations. The ledger records which cases require the BS construction dependencies or a full Deer Isle mission.
4. Supply site, mission, loadout and service settings in a local checkout. The planner and observer expect that checkout one level below the server root, with `profiles` and `mpmissions` owned by the server. The published snapshot supplies code, test data and safe configuration examples. Use a checked copy of the real local site configuration for an authorized deployment.
5. Report packaging, offline test, isolated engine and live results separately. For a live release, retain verified rollback copies of the world, survivor saves and the previous PBO. Keep actual profile files, logs, credentials, model weights, and engine and third-party assets local.
