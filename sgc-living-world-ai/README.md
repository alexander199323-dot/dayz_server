# SGC Living World AI

SGC extends [ISU DayZ AI Survivor](https://github.com/Isualc/dayz-ai-survivor) with a persistent 30-survivor world planner, server-authoritative game actions and a local administration dashboard. It runs on Deer Isle with Expansion AI. DayZ and the local Qwen backend share one Windows PC.

Start with the [independent review](docs/sgc-independent-review.md), [roadmap](docs/sgc-living-world-plan.md) and [test and deployment ledger](docs/sgc-intelligence-milestones.md). For local DayZ Tools and reference sources, see the [tooling assessment](docs/sgc-development-tools.md).

The included model configuration defaults to loopback Qwen 0.5B. The site example uses illustrative positions. Supply verified local positions and matching installed dependencies to deploy. The Node planner expects the project one directory below the server root. The upstream Python companion runtime remains available from ISU.

From PowerShell in this directory, run the automated planner suite and build an isolated PBO.

    $tests = (Get-ChildItem tools -Filter 'sgc*.test.mjs').FullName
    node --test @tests
    .\tools\pack_mod.ps1 -StageOnly

The staged build returns a package path and SHA-256. Keep runtime state, source references and compiled output in their local, ignored directories. See the included upstream [MIT license](LICENSE).
