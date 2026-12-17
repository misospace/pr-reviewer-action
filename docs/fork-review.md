# Fork PR reviews

The fork reviewer uses a two-stage privilege boundary. Normal `pull_request` checks run fork-controlled code without repository secrets. A separate privileged workflow runs only code from the trusted base repository.

## Stage 1: unprivileged checks

GitHub withholds repository secrets from workflows triggered by fork pull requests. The job token is read-only. The pull request can change its workflow, scripts, actions, and tests. Treat every file in that checkout as untrusted code.

Do not add secrets to a fork's `pull_request` job. Do not change that job to `pull_request_target` if it checks out or runs fork code. A fork author can print any secret available to a job that runs their code.

## Stage 2: authorized review

The privileged workflow, `.github/workflows/ai-pr-review-fork.yaml`, starts after the trusted `CI` workflow completes for a pull request. A maintainer can also start the first review by adding the `ai-review-fork` label. Users need write or triage permission to add this label.

The workflow runs an API-only authorization gate before a review. It uses `node dist/index.js fork-gate gate` to check the event and live GitHub API state. It uses `node dist/index.js fork-gate verify` to recheck the pull request. The gate does not trust event text to authorize a review. It validates the pull-request number and head SHA before it writes outputs. It never writes the pull-request title, body, or branch name to an output.

Both privileged jobs check out `github.sha`, which identifies trusted repository code. The gate job builds the action bundle from that checkout. It runs `npm ci --no-audit --no-fund --ignore-scripts` and `npm run build` before it runs the gate. The review job builds the same trusted bundle before it verifies the head and invokes the local action. The workflow never checks out or executes the fork head. It does not download fork artifacts or consume fork caches.

The gate job has read-only contents and pull-request permissions. It does not receive model credentials. The review job receives only the permissions and secrets needed for review and publication. It publishes with a short-lived GitHub App installation token. A new push cancels the previous review for that pull request. The workflow checks the current head before model work. The action checks it again before publication.

## Model configuration

The fork workflow uses one pinned local model and no fallback. It does not inherit the organization-level primary or fallback model configuration. Configure these repository variables:

| Name | Value |
|---|---|
| `FORK_PRIMARY_MODEL` | The approved local model name. The workflow currently documents `muse-glimmer`. |
| `FORK_PRIMARY_FORMAT` | `openai`. |
| `LITELLM_URL` | The trusted local model endpoint. |
| `FORK_PRIMARY_CONTEXT_TOKENS` | Optional context-window limit for the primary model. |

Configure `FORK_LITELLM_API_KEY` as a repository secret. Scope this key to the approved fork-review model at the model gateway. The repository workflow cannot enforce gateway-side key scope.

If a required model value or secret is missing, the workflow fails before review. It does not inherit another model configuration or attempt a cloud fallback. If the local model is unavailable, the review stops with the configured failure notice.

## Fork feature limits

The fork reviewer receives only the pull-request metadata, diff, trusted standards, and public evidence allowed by the workflow. Fork source tools stay off because the privileged job's checkout is the trusted base, not the fork head. The workflow does not weaken this boundary by checking out the fork.

The workflow pins these features off:

- Related-code, repository-map, and syntax context, because they read the local checkout.
- Evidence providers, SARIF, and Linear enrichment, which can run operator commands or use private credentials.
- Linked-source URL fetching, with `allowed-source-hosts` empty.
- Cross-repository linked-issue fetching. Same-repository issue references remain available.
- CI polling, because the completed CI run triggers the review.
- Native approvals. `publish-mode: review_blockers` can publish blockers but cannot approve; `approve-forks: false` is a second barrier.

The tool loop is disabled for forks by runtime policy, even if an input requests it. The fork's `AGENTS.md`, workflow, action, standards, and prompt files can appear in the reviewed diff. They never configure the review of that same pull request.

## Compute limits

The maintainer label controls whether model work starts. The workflow permits one active review per pull request and cancels it when a newer run starts. It rechecks authorization and the exact head before model work and publication.

The review job has a 30-minute timeout, one primary retry, a 16,384-token output limit, and the `low` context profile. These limits bound each authorized review. The unchanged-diff check can skip a repeat review.

## Qualification

The Node tests pin the authorization decision and workflow security rules:

- `tests-v3/fork-gate.test.ts` tests API-only decisions, validation, redirects, credential handling, and fail-closed errors.
- `tests-v3/fork-review-workflow.test.ts` tests trusted checkouts, workflow permissions, model configuration, disabled features, and build order.

Run the full test suite with `npm test`. The workflow builds its fork gate and reviewer from the trusted base-repository checkout. Both builds use locked npm dependencies. No interpreter setup is required.
