# SGC development orchestrator prototype

The sandbox supervisor runs one bounded file-edit task on a Windows test checkout. It uses Codex CLI first and can hand off to GitHub Copilot CLI. The Windows job object owns the worker and descendants. A named mutex prevents concurrent supervisors for the same sandbox. Pause and stop end the current worker and retain the working tree. An abrupt supervisor exit also closes the process job.

## Verify the sandbox

Run the PowerShell test from the repository root. It creates disposable Git repositories under `build` and exercises quota handoff, unexpected exit, both providers unavailable, cooldown recovery, duplicate starts, pause, resume, stop and abrupt supervisor exit. The optional live check uses the signed-in Codex CLI.

```powershell
& .\tools\test_sgc_dev_orchestrator.ps1
& .\tools\test_sgc_dev_orchestrator.ps1 -LiveCodex
& .\tools\test_sgc_dev_orchestrator.ps1 -LiveCopilot -CopilotExecutable $copilotExecutable
node --test .\tools\sgc_dev_queue.test.mjs
```

To operate a sandbox made by the test, use its path with the matching command. A sandbox used to verify startup must have a committed baseline containing only `fixture.txt`. The supervisor confirms that one unstaged edit to that file matches the expected content and that Git HEAD still matches the baseline.

```powershell
& .\tools\sgc_dev_orchestrator.ps1 -Action Start -Sandbox $sandbox -Provider codex
& .\tools\sgc_dev_orchestrator.ps1 -Action Status -Sandbox $sandbox
& .\tools\sgc_dev_orchestrator.ps1 -Action Pause -Sandbox $sandbox
& .\tools\sgc_dev_orchestrator.ps1 -Action Resume -Sandbox $sandbox
& .\tools\sgc_dev_orchestrator.ps1 -Action Stop -Sandbox $sandbox
```

Run controls from a second shell while the foreground supervisor is active. Resume clears a pause or stop request. Issue Start again when the previous supervisor has exited. Status and control files are in the sandbox's `.git` directory. Status contains verification results, timestamps, provider exit classifications and retry times. Inspect retained working files to review an interrupted attempt.

## Optional GitHub assignment

The read-only queue accepts a local approval file with `trustedAuthors` entries containing GitHub `id` and `login`, `approvedIssues` entries containing `number`, `taskId` and optional `priority`, and optional `completedTasks` task IDs. Provide a GitHub credential with issue-read access to the queue process as `SGC_GITHUB_TOKEN`. Keep the approval file and credential outside source control. Use `-QueueApprovalPath $approvalFile` for issue-gated sandbox runs, or inspect eligible IDs with `node .\tools\sgc_dev_queue.mjs $approvalFile`.

If GitHub fills the first page, the reader checks missing locally approved issue numbers directly within the same request deadline. A transient failure leaves the assignment pending instead of selecting from an incomplete priority list.

The sandbox supports `ORCH-MVP` only. The queue passes locally approved IDs and priority to the supervisor. It does not send remote issue text to workers. The credential is removed from the worker's environment before launch.

For a queue-gated sandbox, supply the approval file on every start. Before each new worker, including a handoff, the supervisor rechecks the original issue and its local approval. A removed approval or closed issue leaves the work on disk. A transient outage or throttle records a retry time in the checkpoint. GitHub reset and retry hints set a minimum wait. Consecutive transient failures increase the saved fallback delay until a successful queue read. The controller waits for a retry that fits within its current run budget, then rechecks the same assignment. A retry beyond that budget leaves a saved checkpoint for the next owner-started run. Verified work returns the saved result without polling the queue or dispatching a worker.

## Local verification and remaining checks

The Windows fixtures and the real authenticated Codex smoke passed on the development host. Use the standalone Copilot executable with its full path if the VS Code shim appears first on PATH. The sandbox uses the CLI's selective approval options and caps a run at 30 AI credits by default. The signed GitHub CLI 1.0.117 returned an authentication refusal before sign-in. The supervisor entered standby after one attempt with a clean checkout. After owner-approved OAuth sign-in, the CLI reached its model service and received a monthly quota error before it could edit the file. The sandbox test replays the structured error and verifies cooldown without calling the provider. [GitHub Copilot CLI authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)

On 1 December 2026, authenticated Copilot made the exact permitted one-file edit. A blocked tool request stayed recorded while the supervisor verified the sandbox against its committed baseline. The controller also reconciled the original checkpoint without requesting another model run. Nine Windows fixture checks and five queue tests passed on the exact candidate published at 00e494f5c2be2794258096a82329ddf26b5b69a4.

A live authenticated assignment and a reviewed issue report still need verification. The prototype runs in dedicated scratch checkouts. Shared-source dispatch, session continuation, issue reporting and unattended operation remain disabled.
