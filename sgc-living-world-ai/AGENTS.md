# AGENTS.md

## SGC Living World AI

Build autonomous DayZ survivors that explore and loot, gather and craft, build and expand bases, and form persistent relationships and clans. Later milestones cover recruitment, trade, diplomacy, territory, defense, and configurable in-game raids. Keep 30 survivors on Deer Isle with DayZ Expansion while validating stability, intelligence and performance.

## Approval and scope

- Keep the production target at 30. The owner authorizes ordinary live development and integration after relevant offline tests pass. Prefer nondisruptive planner updates while people are playing. Apply the current milestone evidence and environment checks before changing production services.
- Make incremental rollback points before major deployment. Preserve world, player and agent persistence and the owner's original backup. Wipes and destructive migrations require explicit authorization. Roll back serious regressions.
- Work in this checkout with pinned DayZ, DeerIsle, CF and Expansion versions. Maintain an upstream baseline and keep arena, companion and voice paths working.
- Keep Living World features opt-in. Use versioned JSON for feature switches, map and site data, policies, cadence, and limits. Keep secrets and live player data out of commits and provider payloads.

## Architecture

- Enforce Script owns world state, inventories, permissions, collision, and authoritative actions. Expansion AI supplies movement and reflexes. The Node world planner drives the Deer Isle roster. Python supplies separate upstream agent, arena, provider and voice paths.
- Models choose from bounded strategic intents. Treat model output and player text as untrusted data. Game code validates every action. Keep debug grants, spawn helpers, admin operations, and arbitrary tools outside the Living World planner.
- Use actual world objects and verified game actions. Preserve quantity, condition, ownership, and tool wear. Avoid direct equipment creation, completed-base spawning, and inventory restoration that can duplicate resources.
- Serialize conflicting mutations, verify world state before acknowledging success, and reconcile uncertain outcomes before retrying. Use stable logical survivor and build-site IDs. Keep strategic state separate from engine-owned state.
- Use local and hosted planners behind one schema with deterministic fallback. Bound the number of concurrent decisions and spatial probes. Measure server performance before increasing the population.

## Production performance priority

- Investigate the reported short freezes before adding production workloads. Capture frame-time percentiles and stalls, bridge phase timing, per-thread CPU, memory pressure, I/O and network measurements. Record connected players, roster, mods and uptime for each comparison. Check client frame pacing during a reproducible play session.
- Keep all 30 survivors and their world, inventories, memories, goals and clan projects. Prefer reversible scheduling changes and isolated comparisons. Verify the rollback package and world persistence before restarting or changing the live mod.
- Retain the current Qwen 2.5 0.5B production route. Qwen 3 8B promotion and additional expensive gameplay features wait for an acceptable performance baseline. Resume the gameplay roadmap once measurements substantiate stability.
- The server bridge supports staggered slots through `IsuSurvivor/sgc_performance.json` in the active profile. Keep action verification and survival checks at their existing cadence when profiling other workloads. Use the milestone ledger to distinguish isolated controls, live server measurements and gameplay-client evidence.
- Use `tools/measure_sgc_soak.ps1` and `tools/sgc_soak_report.mjs` to compare long-running memory, warning, and mission-frame behavior within the same server process. Use the client frame capture during a reproducible gameplay session. Confirm the roster, player count and package revision for both sides of a performance comparison.
- Compare timing windows at similar process ages. Capture through the established recurrence window, which took over three hours on one live process. Record whether the bridge and native query ran during the exact worst update. Preserve terrain and physics errors for correlation.
- Follow each capture by process identity. After an unexpected exit, preserve the interrupted sample, verify the new roster and resume with a separate capture. Keep crash dumps and raw operating system traces local.
- Keep distance-based observation reduction opt-in. Treat distant eligibility as diagnostic data until physical suspension, save verification and restoration have passed isolated lifecycle tests. Keep combat, urgent survival and native transactions on current server state.
- Time native Expansion callbacks separately from bridge checkpoints. Compare observer read operations, CPU time and update latency before adopting poll changes. Keep temporary diagnostic settings out of ordinary gameplay.
- Continue independent gameplay and lifecycle fixtures while long performance captures run. Keep live acceptance gates separate and return to an unresolved engine issue when a new experiment can distinguish its possible causes.


## Evidence and release

- Identify exact declarations in the pinned upstream source before using DayZ or Expansion APIs. Label proposed project interfaces and unresolved engine calls explicitly. Record compile, dedicated-server, client, and restart evidence separately.
- Preserve ISU’s MIT license and attribution. Check third-party assets, framework terms, and any code copied from tooling separately before distribution.
- Follow the evidence matrix in [the development plan](docs/sgc-living-world-plan.md). Evaluate milestones by dependency. Record an exact blocker and the verification still owed, try to resolve it, and continue independent tasks. Withhold changes whose unverified prerequisites threaten correctness, persistence or stability.

## Live agents and administration

- The mission bridge provides nearby entities, position, inventory, combat and survival state. Expansion owns navigation and combat. The world planner combines survival rules, construction expeditions and bounded Qwen action selection.
- Use the stable roster slot when resolving personality and memory. Keep archetype, traits, ratings, ambition, and execution state independently inspectable. Treat every rating as a preference or skill signal and document where its effect has actually been implemented.
- The loopback observer reads bridge snapshots, planner decision records and saved memory. Match decision IDs to current command IDs. Expose server action receipts and describe generated rationale as the observed selection rule, never as a model's internal reasoning.
- Use the roadmap to prioritize profile observability, clan logistics and construction, encounter memory, verified trade and event adapters, and performance. Advance each lane when its prerequisites have evidence.
- Check JSON shape and stable profile identity before deployment. Use live command receipts to verify goal transitions and resource mutations. Measure active counts, action completion and tick behavior before raising the population cap. Building completion, social consequences and map traversal require dedicated-server testing.
- Maintain [the milestone ledger](docs/sgc-intelligence-milestones.md) after each milestone. Run Node tests and the no-write roster dry run, record any unavailable test suite and preserve existing registry records when adding or rebalancing agents.
- Run Python test entry points in separate processes. The offline tools and pickup checks run as scripts. The manual driver uses `--help` for an offline smoke check. Keep the FastMCP SDK on its compatible 1.x API until the bridge is migrated and tested.
- Validate vanilla and Expansion API signatures against the installed versions. Keep selected reference sources in the ignored `reference/` tree. Use the complete game bridge to verify actual inventory movement and native actions.

## Local model benchmark

- Run the intelligence benchmark alongside the gameplay milestones. Hold scenarios, profiles, observations, supported actions, repetitions and output scoring constant across models. Compare the current Qwen 2.5 0.5B Instruct against Qwen 2.5 3B and 7B Instruct and Qwen 3 8B and 14B where hardware permits.
- Qwen 3 8B Q4_K_M is the candidate after the current production performance investigation and stability tests. Keep Qwen 2.5 0.5B Instruct active and preserve deterministic decisions through provider outages. Keep the 30-agent roster and committed expedition recovery in the planner.
- Use the opt-in host memory guard during isolated routing trials. Keep the launch preflight, gameplay performance and GPU headroom checks for any 8B pilot.
- Use loopback benchmark services with separate ports and verified model files. Record choice quality, schema validity, latency, throughput, hardware load and queue conditions. Require server receipts for gameplay outcomes.
- DayZ hosting, gaming client, world planner, observer and inference share one Windows PC with an Intel Core Ultra 7 265KF, RX 9070 XT with 16 GB VRAM and 32 GB RAM. Bind SGC services to loopback. Keep Qwen 2.5 0.5B in production. Test Qwen 3 8B in short Vulkan sessions after server frame timing and memory headroom are stable, including tests with the gaming client open.
- Use the installed Bohemia and Expansion scripts to verify API signatures and behavior for the current build. Use the [tooling assessment](docs/sgc-development-tools.md) to find source references and verify usage terms. Use `tools/pack_mod.ps1 -StageOnly` for isolated packaging and retain the package hash with test evidence.
- Publish reviewed SGC source to the dedicated branch of the authorized [DayZ server repository](https://github.com/alexander199323-dot/dayz_server). Review the staged delta and scan it for credentials, personal paths, and world saves. Keep references, logs, model files, compiled packages and production data local.
- Use `tools/sgc_llm_benchmark.ps1` and the common scenario harness for local comparisons. Use `tools/test_sgc_resource_fixture.ps1` with a fresh isolated DayZ profile to test transfer conservation and native recipes. The fixture uses supplied test materials in that profile.
- Use the installed 1.30 diagnostic executable with a separate Chernarus profile, mission and storage to test map-independent recipes and inventory movement. Use a fresh mission instance ID on each run because Expansion saves its AI groups in the mission's instance directory. Record those results separately from live Deer Isle tests. Check for zero connected players and verify a checkpoint before pausing production to free memory for an isolated run.
- The lightweight Chernarus control mission skips central economy initialization. Use it to verify material handoffs and recipes with supplied inputs during an authorized offline maintenance window. Keep that control independent of Deer Isle mission data and use the full mission for economy, map and survival tests.
- When the diagnostic engine needs a smaller map, use Bohemia's Utes sample with its own local assets, ports and storage. Verify the exact staged package in the engine. Static validation missed a multiline condition that the Mission compiler rejected.
- Test standing-tree depletion, inventory pickup and sawing as one chain. For BS builds, distinguish carried inventory from material delivered to the site's native pickup radius. Require exact native placement receipts and confirm real consumption before counting a shared build as complete.


## December 3 Copilot handover

GitHub Copilot is the exclusive development writer. Codex is read-only until the owner explicitly assigns a new writing turn. Respect current ownership and deployment gates. Start with LOCAL_AGENT_HANDOVER.md and LOCAL_AGENT_STATE.json.

Native DayZ diagnostics and live production must run in separate windows. Before a native test, stop the production server and restart manager, then pass the offline preflight. Verify the diagnostic has exited before starting live DayZ.
