# Operations dashboard (#742, redesigned #1717, login state machine #1771)

The operations dashboard is a static web shell served by the controller
admin listener. It gives an operator a browser view over the existing
admin API (`src/admin/routes.ts`). The shell holds no data and no logic
beyond rendering. Every value the operator sees is fetched from the
bearer-protected `/admin/*` routes, so the API stays the single source of
truth and the single enforcement point.

## What gets served

`src/admin/dashboard.ts` holds the shell's style block, an HTML shell, and
small vanilla-JS scripts as module constants. The pure function
`serveDashboard(pathname)` answers exactly four GET routes (#1768, #1977
theme asset). `GET /` — the shell's native address — and `GET /dashboard`
— the compatibility spelling — both serve the shell (`200`,
`text/html; charset=utf-8`, byte-identical, never a redirect),
`GET /dashboard/app.js` serves the dashboard script (`200`,
`text/javascript; charset=utf-8`), and `GET /dashboard/theme.js` serves
the vendored Misospace UI theme controller (#1977; `200`,
`text/javascript; charset=utf-8`). All four carry the same fixed security
headers, CSP included. The root match is EXACT: `/` swallows
nothing, so `/metrics`, `/healthz`, `/admin/*`, and every other path keep
their own treatment. Any other method or path under `/dashboard`,
including subpaths like `/dashboard/extra`, returns `null`, and the host
renders the fixed JSON 404. The shell carries zero dynamic data: no
request echo, no repository content, no configuration, no token.

## Optional mount, off by default

The mount is an option on `createAdminHost`: pass
`dashboard: {}` in `AdminHostOptions` to enable it. When the option is
absent, the shell's paths (`/`, `/dashboard`, `/dashboard/app.js`) answer
the fixed 404 like any unknown path.
The surface is not part of that deployment, so it is never open.

The controller wires this through `PR_REVIEWER_ADMIN_DASHBOARD`. OFF
(case-insensitive, trimmed): unset, `0`, `false`, `off`, `no`,
`disabled`. ON: `1`, `true`, `enabled`, `on`, `yes`. Any other non-empty
value is a startup refusal. The check is lexical, and it runs only when
the admin listener is configured, because the flag means nothing without
that listener. A typo like `ture` on a deployment that serves the admin
listener can never silently disable the flag. The startup summary reports
`dashboard=on|off`.

## Browser authentication

`PR_REVIEWER_ADMIN_AUTH_MODE` selects `token` (the default) or `oidc`. Token mode keeps the existing in-memory bearer-token control. OIDC mode uses Authorization Code with PKCE: `/auth/login` creates a short-lived server-side transaction, the provider returns to `/auth/callback`, and the server verifies the ID token and configured allowlists before issuing an opaque session cookie. `/auth/session` reports the current identity and CSRF token; `/auth/logout` destroys the session. Sessions have fixed expiry and live only in memory. Discovery or provider failures fail closed.

The session and transaction cookies are HttpOnly, Path=/, SameSite=Lax, and Secure when the configured redirect base is HTTPS. The transaction cookie contains only an opaque identifier. Cookie-authenticated POSTs under `/admin/*` require the session CSRF token in `X-CSRF-Token`; bearer-authenticated automation requests are unchanged. Static bearer authentication remains available in OIDC mode when configured.

The dashboard reads the public `/auth/config` mode. In OIDC mode the browser uses same-origin cookies and never receives a credential for storage. In both modes no credential is written to browser-accessible persistence; the bearer token, where used, stays in memory only.

Authorization policy: the subject, email, and group allowlists combine as OR, and an email entry matches only with `email_verified: true`. See the admin API document for the full claim-validation rules. The displayed identity follows the same rule: `/auth/session` carries the email only when the provider attested it, and an unverified or absent claim renders the signed subject instead. An expired or revoked session answers `401`, and the shell returns to the sign-in state on the next request instead of showing stale authenticated data.

## The login state machine (#1771)

One script variable (`uiState`) owns which screen the operator sees. The
served HTML starts on the `restoring` screen: one centered card. The
operations shell (`#shell`, which holds the navigation, every data panel, and
the mutation controls) ships hidden, and the login screen ships hidden.

The transitions are fixed:

- Boot reads `GET /auth/config`. In OIDC mode it then probes
  `GET /auth/session`. A valid session moves straight to `authenticated` and
  loads the dashboard data, so a reload with a live session cookie never
  asks for a second action. No `/admin/*` route is fetched before identity
  is proven.
- Any other outcome lands on `unauthenticated`: one login card that names
  the available method. OIDC mode offers a "Sign in" action to `/auth/login`.
  Token mode shows the bearer-token field as the login form, not as a header
  control above an unusable dashboard.
- Submitting the token moves to `authenticating` (button and field disabled,
  credential removed from the field). The shell opens only on proof: at least
  one admin data route answering `2xx`. A `401`/`403` returns to the login
  card with "The token was rejected."; any other non-proving outcome — `5xx`
  answers (an unconfigured controller answers `503` before it ever checks a
  credential), proxy failures, or network failures — returns to the login card
  with an unavailable reason and forgets the token. No combination of failures
  can show a signed-in shell without one authenticated response.
- A `401` or `403` from any data route while authenticated is a lost session:
  the script forgets the token and CSRF value, clears every data panel, the
  rereview feedback, PR-key and reason inputs, the header identity, and the
  runs pagination and navigation state, and returns to the login card. No
  stale operational data, prior-session job ID, or operator-entered reason
  keeps a current look or resurfaces after the next sign-in, and no credential
  or identity material stays in the DOM. Signing out performs the same
  transition on purpose. A proven session (restored OIDC, or a token that
  already produced a `2xx`) is never pulled back to login by ordinary data
  errors.
- Each request carries the number of the session that issued it. When a
  session ends, the number changes, and a late response from the dead
  session neither renders nor reports a denial: it stays silent, so it can
  never tear down a sign-in that replaced it. Only an authenticated session
  fires a mutation, so a control inside the hidden shell never posts.

Cards inside the authenticated shell answer only with real states: loading
while a request is in flight, then data, a semantic empty state ("No runs
yet.", "No recent failures."), or an error. The unauthenticated view never
renders a data-panel placeholder, and the old "Connect to load ..." strings
are gone from the shell.

## Why the shell is unauthenticated but carries no data

The dashboard paths sit OUTSIDE the `/admin/` namespace. This is what
keeps the normative rule intact: every `/admin/*` route requires the
bearer token, and the dashboard mount does not change that rule or add an
exception to it. The shell itself needs no auth because it carries nothing: it is static structure,
styles, and rendering code.

The operator enters the admin bearer token on the login card. The script
reads the field once when sign-in starts, clears the field, and keeps the
token in one in-memory JavaScript variable: it is never written to browser
storage, never set as a cookie, never placed in a URL, and forgotten when
the session ends. All data access uses `fetch` calls under `/admin/` with
the token in the `Authorization` header, so the browser only ever talks to
the same listener the shell came from.

The client is path-prefix aware (#1892). The script derives the deployment
prefix from its own document URL (`BASE`, the document's parent directory):
the shell is served only at the deployment root or its `dashboard` alias,
so that directory is the deployment root even behind a path-stripping
ingress whose prefix the listener never sees. Every navigation and request
is built on `BASE`, so a shell loaded at `https://host/<prefix>/` keeps all
of its traffic under `<prefix>/`. The `<script>` tag in the HTML is
document-relative for the same reason. The served bytes stay
compile-time constants, so zero dynamic data and the CSP fence are
untouched.

The operator must route the prefix with its trailing slash
(`/<prefix>/`). At a bare `/<prefix>` the client cannot tell the prefix
from an ordinary path segment, so its requests resolve against the
origin root; `controller-admin-api.md` states the same requirement for
the OIDC redirect base. The client also collapses leading slashes in
the derived base: a document URL like `https://host//<prefix>/dashboard`
is a network-path reference to another host, and without the collapse
every `BASE`-relative URL would leave the deployment's own origin
instead of staying same-origin under the prefix.

## The CSP fence

Every dashboard response carries:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'sha256-Hvb17l2MdSoB3hdL1AJf85N24DZCm5J4CEBvi+DYMzk='; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
```

`style-src` names the SHA-256 hash of the style block in the shell, and
nothing else. The browser applies that one block and refuses every other
inline style. The hash is computed from the same constant that the shell
serves, so the served text and the hash never drift apart. The test and
this page both carry the pinned value. If you change the style block, you
must change both.

A browser that predates CSP3 ignores the hash source. It then applies no
style at all, because `default-src 'none'` covers `style-src`. The shell
renders without its styles. No browser applies an inline style that the
hash does not name.

`connect-src 'self'` is the structural guarantee: the UI can only
send requests to the controller API on the same origin. It can never
reach a database, the Kubernetes API, or a forge API directly.
`frame-ancestors 'none'` and `X-Frame-Options: DENY` keep the shell out
of any framing host (clickjacking). The responses also carry
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and
`Cache-Control: no-store`.

## Misospace UI design system (#1977)

The dashboard adopts the shared Misospace UI design system (misospace/ui,
pinned at v0.1.0, AGPL-3.0-only — the same license as this repository).
Three upstream files are vendored as module constants in
`src/admin/dashboard.ts`:

- `design/tokens.css` → `MISOSPACE_UI_TOKENS_CSS`: the `--ms-*`
  custom-property surface (colors, typography, spacing, radii, control
  metrics, status and priority colors). Light palette in `:root`, dark
  overrides through the `ms-dark` class. No element selectors.
- `design/primitives.css` → `MISOSPACE_UI_PRIMITIVES_CSS`: the `ms-`
  prefixed component classes (button, badge, card, input, table). No
  element selectors.
- `design/theme.js` → `MISOSPACE_UI_THEME_JS`: the shared light/dark/
  system theme controller (`window.msTheme`). It is served at
  `/dashboard/theme.js` and loaded in `<head>` before the style block, so
  the resolved theme applies before first paint.

The served stylesheet is the concatenation of tokens, primitives, and the
dashboard's own rules. The dashboard rules keep the class vocabulary the
script emits (`card`, `chip`, `topbar`, and so on — the script's fixed
class whitelists are unchanged) and consume only `--ms-*` tokens. Status
chips map onto the token status/priority families: done states to
`--ms-status-done`, active states to `--ms-status-in-progress`, failed and
cancelled states to `--ms-status-blocked`, degraded and warning states to
`--ms-priority-p1`. The vendored files live inside the hash-pinned style
block, so changing any of them changes the `style-src` hash; the test and
this page both pin the value.

The shell layout is fluid. The header, the main area, and the footer are
full width, and their edges stay aligned at every width. The horizontal
gutters are 16px below 640px, 24px from 640px, and 32px from 1024px, and
the footer rides the same gutter rules as the header and the main area.
Readable width limits apply only to forms, dialogs, and prose. The footer
closes the authenticated shell (`#shell`) and carries static caption text
only; it holds no data and no controls.

The only browser persistence is the theme preference, stored by theme.js
in `localStorage` under `misospace-ui-theme`. That value is a display
preference, not a credential or identity material; the bearer token, CSRF
value, and session data stay in memory only. Re-vendoring means replacing
the three constants with the upstream files at a new tag and recomputing
both digests — the `style-src` hash covers the stylesheet, and a separate
`THEME_JS_HASH` pin covers the separately-served theme controller. The
#1977 archive-verification workflow covers the rest: the pinned archive
digest (`MISOSPACE_UI_MANIFEST.archiveDigest`) is verified before
extraction, the upstream `manifest.json` is validated per file, and the
extracted bytes must equal the vendored constants. Enforcement lives in
`src/admin/misospace-ui-integrity.ts`, with the release archive fixture at
`tests/fixtures/misospace-ui/v0.1.0/` and the maintainer script
`scripts/verify-misospace-ui-vendored.mjs`; a wrong digest or drift fails
the dashboard test suite.

## Operator console

The header implements the shared Misospace shell contract (misospace/ui#42):
the product mark and name form one root link, followed by the
overview/runs/diagnostics navigation, the stamped build version (unstamped
builds collapse it away), and the connection state. The right side carries
the signed-in identity with a Sign out control, then the system/dark/light
theme cycle; the contract's GitHub repository action is unavailable in this
repository-agnostic console and stays omitted. The
header exists only inside the authenticated
shell; before authentication the operator sees the login card, which also
carries a theme control. Theme
preference is owned by the shared Misospace UI theme controller
(`window.msTheme`, #1977): the buttons cycle the preference and the
controller applies the `ms-dark` class and persists the choice under its
`misospace-ui-theme` storage key. That stored value is a theme preference,
not a credential; the bearer token still stays in memory only. The overview
composes readiness,
queue counters, workers, adoption, recent runs, actionable failures, and a
rereview action. Runs use a horizontally scrollable table with status chips,
relative ages, short head SHAs, and cursor pagination backed by an in-memory
cursor stack; an empty list has an explicit state. Run detail presents metadata,
a lifecycle timeline, usage and cost provenance, publication status, and a
danger-zoned cancel action. Diagnostics classify severity and place technical
values in expandable native details.

## Rendering rule

Every dynamic value inserted into the page goes through
`document.createTextNode` (via the `text()` helper). Markup-injection DOM
APIs are not used. Runtime class names come only from fixed whitelist
vocabularies; API values cannot choose classes. Diagnostics are rendered as
returned by the API, with redaction remaining in `src/admin/routes.ts`.

## Actions

A non-terminal run detail calls `POST /admin/runs/{id}/cancel` only after a
`confirm()` dialog. The rereview form calls `POST /admin/rereview`, also behind
`confirm()`. Both render human feedback with technical failure detail. Control-
plane logic remains in the controller.

The rereview form's own gate runs BEFORE the request: the PR key must match
the controller's grammar (`owner/repo#123` — an owner, a repository, a `#`,
and a positive PR number with no leading zero). The reason is OPTIONAL
(#1774): the field says so, and a blank one is sent trimmed as `""`. An
invalid key NEVER reaches the controller: the feedback element names the
field that was wrong, and no request is made.

A refused mutation renders the CONTROLLER's reason, not a bare status: the
response body is read as JSON and its `detail` (or its `error`) becomes the
feedback text. The headline separates the two failure classes, so the
operator can tell "I typed it wrong" from "the controller said no" without
reading the status code: a `400` is the request's own shape ("Rereview was
not requested." / "The request was invalid."), a `409` is the controller's
refusal ("Rereview was refused." / "Cancellation was refused."). Every
dynamic value — the server's reason included — reaches the page as a text
node, never as markup.

## Testing posture

`tests-v3/admin-dashboard.test.ts` covers route/auth/CSP pins, method and raw
path discipline, inert shell behavior, structural fences, and the
admin-API-compatibility pin. Its hostile execution fence runs the script in a
`node:vm` DOM harness and proves one hostile marker per render path reaches only
text nodes: readiness, adoption, queue workers key, runs rows, failures list,
run-detail publication/usage, diagnostics, and mutation error bodies. The #1771
state-machine pins walk the full transition chain: boot shows the restore
screen, an unauthenticated token boot renders only the login card (no `/admin/*`
request, hidden shell, and a fired rereview handler posts nothing), token sign-in
passes through `authenticating` with the field credential cleared and the field
disabled, a rejected token returns to the login card with its reason, and a live
OIDC session restores, auto-loads the data, then a mid-session 401 clears the
panels and returns to login. Proof pins keep failure from impersonating identity:
all-`503` and mixed `5xx`/network sign-in answers return to login with an
unavailable reason and a forgotten token, one authenticated `2xx` opens the shell
and a proven session survives later data errors, and session loss additionally
clears the rereview feedback/inputs and the pagination and navigation state. UI-state
coverage pins the `confirm()` refusal gate (no mutation request), asserts the
cancel call, and exercises empty runs, denied/offline responses, pagination, and
accepted/refused mutation feedback. The mutation coverage pins the refusal
REASON: a `409` carries the controller's `detail` into the feedback element,
a malformed PR key names the offending field and posts nothing, and a blank
reason still posts as `""` (#1774). A whitelist-completeness pin covers all
lifecycle chip states, while the CSP/style-hash test, served header, and this
documentation line must agree exactly. Prefix pins (#1892) set the harness
document path and prove the document-derived base keeps every boot, data,
mutation, and OIDC sign-in request inside the deployment prefix, that the
served script reference resolves inside it, and that no client path literal
escapes the base. Redaction coverage confirms sensitive diagnostics remain
filtered by the API. The #1977 pins verify the vendored misospace/ui
v0.1.0 assets carry the expected token, class, and API surface, that the
served stylesheet is built from them, that `/dashboard/theme.js` is served
with the fixed headers, that the theme controller's storage use stays
limited to the theme preference, and that the pinned release archive
verifies end to end — archive digest before extraction, per-file upstream
manifest validation, and wrong-digest or vendored-drift refusal. The #1977
visual acceptance criteria are established by computation against the served
CSS and the vendored tokens rather than a committed browser harness (the
issue forbids frontend tooling): status-chip text meets WCAG AA on every
surface it renders on, stat-tile labels, readiness and error-state detail
text meet WCAG AA on the secondary surfaces they render on, danger-zone
feedback and the danger button's card-based tint meet WCAG AA in both
themes, input placeholder text meets WCAG AA on the input surface in both
themes, the login card text meets WCAG AA in both themes, the focus ring
clears non-text contrast in both themes, the shared
header/main/footer gutter resolves to the aligned 16/24/32px ladder at the
issue's seven widths, the login view resolves fluidly at those same seven
widths (a `min(440px,100%)` card centered on `clamp(16px,6vw,64px)` screen
padding, so it cannot overflow), and every fixed pixel width in the
dashboard's own rules is contained — a scrollable wrapper, a media-query
release, or a document floor below the 390px issue minimum — so continuous
resizing cannot widen the document. A new uncontained fixed width fails the
suite.

## Out of scope

The UI holds no control-plane logic, no websocket live state, and no
persistence beyond the theme preference (#1977), and no roles or
authorization beyond the bearer token. An
optional read-only role would be a follow-up. The dashboard is a
product-quality operator console over the admin API, not a product with its
own backend.

## Deployment notes

The shipped Helm chart exposes the flag as `controller.admin.dashboard`
(`deploy/charts/pr-reviewer`). The default is `false`, and the chart
then leaves `PR_REVIEWER_ADMIN_DASHBOARD` unset, which is the controller's
OFF state. Setting it to `true` renders
`PR_REVIEWER_ADMIN_DASHBOARD=true`, one of the accepted ON spellings. The
knob requires `controller.admin.enabled`, because the flag means nothing
without the admin listener: with the listener disabled the chart fails
the render instead of silently dropping the setting. Operators outside
the chart still set the environment variable directly. Because the shell
itself is served unauthenticated, network-level access control is the
operator's remaining control for who can REACH the shell: the admin bind
address (`PR_REVIEWER_ADMIN_BIND`, loopback by default) and network
policy. All data stays bearer-protected regardless.

Reaching the shell from outside the pod is a separate step from turning
the flag on. The chart's standard mode (#1768) derives the whole public
surface from exposure intent: `dashboard.enabled: true` plus
`route.enabled: true` (with operator-owned hostnames and Gateway
`parentRefs`) renders the admin Service and an HTTPRoute that sends
`/hook` to the webhook intake, `/admin` and `/auth` to the bearer-guarded
admin API, and both `/` (native, no URLRewrite) and the `/dashboard`
compatibility prefix to the admin listener — one origin, as the script's
`connect-src 'self'` requires. `/metrics` and `/healthz` are never routed,
and there is no catch-all rule, so unmatched paths 404 at the listener.
Advanced deployments keep the manual shape instead: add a Service port for
the admin listener and route the dashboard and admin paths to it, keeping
`/admin` on the same origin as the shell and never routing `/dashboard*`
or `/admin*` as the forge intake path. The chart README ("Reaching the
dashboard from outside the pod") and `docs/self-hosted-deployment.md`
carry the verified Gateway values.
