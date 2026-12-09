# GitLab

GitLab is its own wire family. Set `platform: gitlab` explicitly.
The GitLab REST surface (`/api/v4`), the merge-request webhooks, and the
acquisition ref (`refs/merge-requests/<iid>/head`) all differ from GitHub
and from the Forgejo family, so no other adapter is reused.

## What is different

GitLab shares no wire with the other platforms:

- REST base is `GITLAB_API_URL` plus `/api/v4`. There is no default host.
  A self-hosted instance and gitlab.com are both first-class, and each one
  must be named.
- The access token travels only in the `PRIVATE-TOKEN` header. The token
  comes from `GITLAB_TOKEN` and is attached at the fetch seam after the
  origin check, so it never appears in a URL, in process arguments, or in
  diagnostics.
- A merge request (the GitLab name for a pull request) is addressed by its
  project-scoped `iid`. The project path can nest: `group/subgroup/project`.
- Head acquisition uses `refs/merge-requests/<iid>/head`, not
  `refs/pull/<n>/head`.
- Publication uses GitLab notes (the sticky review comment), discussions
  (inline comments), and commit statuses.

## Configuration

Set `platform: gitlab` on the action or the instance configuration. `auto`
never selects GitLab: nothing observable tells a self-hosted GitLab apart
from any other host, so a guess would silently enable or refuse a
product-specific capability.

The GitLab settings are the two environment variables `GITLAB_API_URL` and
`GITLAB_TOKEN`. They have no `forgejo-*` equivalents and no action inputs.
`GITLAB_API_URL` is required: every GitLab read and write refuses to start
without it. `gitlab-*`-family settings from another platform are refused:
`forgejo-auth-method` or a `FORGEJO_TOKEN` chain never authenticates a
GitLab run.

## Webhook intake

The GitLab intake listens on `/webhooks/gitlab` and accepts merge-request
events and comment events on merge requests. One configured secret decides
the authentication mode, and the mode is exclusive:

- A secret that starts with `whsec_` is a signing token. The handler
  verifies the `webhook-signature` header: an HMAC-SHA256 signature over
  `{webhook-id}.{webhook-timestamp}.{raw-body}`, in the format GitLab
  documents for its signing token. A delivery without a valid signature is
  rejected, and the `X-Gitlab-Token` header is not consulted.
- Any other non-empty secret is a legacy secret token. The handler compares
  it, constant-time, against the `X-Gitlab-Token` header. A
  `webhook-signature` header alone does not authenticate.

An empty secret accepts nothing. Signatures are compared constant-time. In
signing mode the delivery timestamp must be within five minutes, because an
old captured delivery must not start a review. The legacy secret token has
no timestamp, so an exact copy of one accepted delivery stays replayable.

The intake claims the identity of every delivery it dispatches. In signing
mode, that identity is the `webhook-id` the signature covers. A changed
`X-Gitlab-Event-UUID` header cannot make one authenticated delivery look new.
The legacy secret token signs nothing, so there the identity is the
`X-Gitlab-Event-UUID` header, or the `webhook-id` header when the first one is
absent. A delivery whose identity is already claimed is refused, and the intake
answers with the same fixed response it uses for a delivery that starts
nothing. The intake takes the claim before it dispatches the delivery. It gives
the claim back when the dispatch fails, so the retry of that delivery still
runs. The intake keeps the identities in memory only. It keeps 4096 identities
at most, and it drops each identity after 24 hours. A daemon restart forgets
them. The durable generation ledger still absorbs a replayed review generation,
because the same head and the same configuration produce the same generation id.

The projection maps GitLab actions onto the canonical events: MR `open` and
`reopen` start a review, a new comment projects to a follow-up, and an
`update` whose `object_attributes.oldrev` names a commit projects to a
synchronize. An `update` without that field starts nothing, unless it adds
the configured re-review label, which projects to a labeled re-review. A
comment body is never copied into the job.

## Running GitLab reviews

The controller daemon serves a GitLab instance. The instance config
declares the integration:

```yaml
forges:
  - name: primary
    kind: gitlab
    endpoint: https://gitlab.example.com
    credential: forge-cred
```

The `endpoint` is the GitLab instance web base. The platform seam appends
the REST path `/api/v4` itself, so the endpoint must not carry it. The
instance serves one platform, so the config declares one forge.

The daemon reads the GitLab access token from `GITLAB_TOKEN`. The token
travels only in the `PRIVATE-TOKEN` header of the request. A GitLab
instance refuses the Forgejo-family `authorized_integration` auth mode,
because that mode exists only on Forgejo. The plain `token` auth mode is
the default of every run, and the daemon accepts it.

The daemon serves the intake on `/webhooks/gitlab` only. A delivery to any
other path gets a fixed 404 before the handler reads the body.

The worker lane runs a GitLab job like any other job. The executor admits
the job, the worker hands the token to the review stage as `GITLAB_TOKEN`,
and the review stage reads the merge request through the GitLab adapter.
The review stage never publishes. The daemon publishes the result as one
sticky merge-request note, and it updates that note in place. The
reconciliation poll lists the open merge requests of the project.

The worker's token does not come from the daemon's `GITLAB_TOKEN`. It
comes from the serving forge's `credential` reference, so the operator
must give the controller that material too. Its variable name is the
reference uppercased, with every non-alphanumeric character mapped to
`_`, so the config above needs `PR_REVIEWER_CREDENTIAL_FORGE_CRED`. The
controller starts without it, and the worker's credential handoff fails
closed instead, so a review needs both. The executor projects the
material into the worker as `PR_REVIEWER_CREDENTIAL_FORGE_PUBLISH`, which
is where the worker's `GITLAB_TOKEN` comes from. A fork job draws on no
forge material, and its forge reads fail closed.

## The GitHub Actions host

The shipped GitHub Actions action does not run GitLab reviews. A run that
resolves to GitLab stops with a clear message. GitLab reviews run on the
controller daemon.

## What works today, and what does not

The read adapter (`GitLabAdapter`), the publish client
(`GitLabPublishApi`), the webhook intake, and the controller daemon
composition are complete and tested. The declared capability matrix is:
native review true, sticky comment true, inline review comments true,
commit status true, check runs false, GraphQL false. GitLab has no check
runs and no GraphQL, so the features that need them degrade explicitly.

**The operator verdict mode is refused on GitLab.** GitLab's native review
adapter ignores `commit_id`, so the controller's verdict route (#1926)
cannot guarantee exact-head integrity on this wire family: an instance
config that declares a GitLab forge with `review-delivery-mode:
review_verdict` is rejected at configuration validation, and the daemon
fails closed at startup rather than composing an unbound native review.
`sticky_comment` stays the GitLab delivery mode (the default, unchanged).
This is a declared capability limit of the GitLab wire family, not a
defect — native-verdict parity would need the adapter to bind the reviewed
head, which it does not.

**Ambiguous native writes are not reconcilable on GitLab.** GitLab's review
listing does not project each review's body, so the controller's
ambiguous-write probe can never adopt an already-landed native review or
prove one absent (the probe reports this as a PERMANENT unknown, not a
transient one). A durable record that nevertheless reaches the verdict
route with an ambiguous native write settles TERMINALLY — it is recorded as
a failed publication with a bounded reason, never retried forever, and the
ambiguous write is never resubmitted blind (a resubmit is how one ambiguous
write would become two native reviews); that terminal settlement is the
bounded safety net behind the configuration refusal above. Sticky-comment
publication is unaffected: it has
no ambiguous-write reconciliation dependency. These are declared capability
gaps of the GitLab wire family, not defects.

The Action host does not perform the ancillary GitLab writes: it does not
delete the re-review label, it does not add the acknowledgement reaction,
and it does not reply to a fork pull request. Those writes exist only on
the Action host, and the daemon lane does not use them.

