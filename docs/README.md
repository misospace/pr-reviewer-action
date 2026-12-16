# Documentation

Start with the [quick start](../README.md#-quick-start); the defaults are the recommended setup.

## Using the action

| Page | Covers |
|---|---|
| [Inputs and outputs](inputs.md) | Every input and output with its default (generated from the action contract) |
| [Review pipeline](review-pipeline.md) | The v4 cutover: the current review boundary, what was removed, migration notes |
| [Context and evidence](context-and-evidence.md) | Classification, standards and prompt files, linked issues, evidence providers, CI wait |
| [Tool loop](tool-loop.md) | The terminal review loop, its tools, budgets and stop reasons |
| [Verdicts and publishing](verdicts-and-publishing.md) | Verdict policies, publish modes, approvals, re-reviews, the unchanged-diff skip |
| [Models and routing](models-and-routing.md) | Endpoint setup and fallback routing |
| [Telemetry](telemetry.md) | Review marker fields and the step summary |
| [Opt-in features](opt-in-features.md) | Default-off experimental features and their status |
| [Troubleshooting](troubleshooting.md) | Local models, proxy timeouts, common misconfigurations |
| [Repository config](repository-config.md) | The repository-owned config file that can narrow the operator's inputs |
| [Required checks](required-checks.md) | Required-check completeness validation |
| [Fork reviews](fork-review.md) | Privilege-separated reviews of fork pull requests |
| [Tangled](tangled.md) | Experimental Tangled support: setup, configuration and the support matrix |
| [v2 → v3 migration](v3-migration.md) | Upgrading from v2 |
| [v3 → v4 migration](v4-migration.md) | Upgrading from v3: removed ids, behavior changes |

## Contributing

| Page | Covers |
|---|---|
| [Architecture](architecture/) | Code map, pipeline and review-corpus internals |
| [Evaluation checks](evals.md) | Offline semantic checks and historical evaluation records |
| [CI critical path](ci-performance.md) | Measured CI wall clock, the critical-path leaves, and how to reproduce them |
| [v3 teardown audit](v3-teardown-audit.md) | History of the v2 runtime removal |
