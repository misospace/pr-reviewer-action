/**
 * Static operations dashboard shell (#742), redesigned for #1717, with the
 * explicit login state machine from #1771.
 * The shell carries zero dynamic data and lives outside `/admin/`, preserving
 * the rule that every admin route remains authenticated. The script has one
 * fetch site, constrained by `connect-src 'self'`, and keeps the token only in
 * memory. Every dynamic value is rendered through `document.createTextNode`;
 * runtime classes come only from fixed whitelist vocabularies so API data can
 * never choose a class. Mutations are gated by `confirm()`.
 * The visible surface is one of three screens driven by a single state
 * variable: `restoring` (session probe), `unauthenticated`/`authenticating`
 * (the login screen), and `authenticated` (the operations shell). The shell
 * and its mutation controls stay hidden until identity is proven by a
 * successful authenticated response (never a 5xx or a network failure), a
 * 401/403 from any data route returns the operator to the login screen with
 * every data panel, mutation feedback, and pagination state cleared, and no
 * unauthenticated view ever renders a data-panel placeholder.
 * #1892: the client derives the deployment's path prefix from its own
 * document URL (`BASE`), so every navigation and request resolves under that
 * prefix behind a path-stripping ingress. The served bytes stay compile-time
 * constants, so the zero-dynamic-data and CSP properties are untouched.
 * #1977: the visual layer is the vendored Misospace UI design system
 * (misospace/ui v0.1.0): tokens and primitives inline in the style block,
 * and the shared theme controller served at `/dashboard/theme.js`. The
 * stored theme preference is not a credential; the bearer token stays in
 * memory only. The authenticated header implements the shared Misospace
 * shell contract (misospace/ui#42): brand root link, version after the
 * navigation, right-side actions ending with the theme control.
 */
import { createHash } from "node:crypto";
import { ACTION_VERSION } from "../version.js";

/** #1977: the dashboard adopts the shared Misospace UI design system
 * (misospace/ui v0.1.0, AGPL-3.0-only — the same license as this
 * repository). The three constants below are the vendored upstream
 * files: design/tokens.css, design/primitives.css, and design/theme.js,
 * pinned at v0.1.0. Re-vendor by replacing them with the upstream files
 * at a new tag and recomputing the style hash and the theme.js hash below. */

/** Vendored verbatim from misospace/ui v0.1.0 design/tokens.css (AGPL-3.0-only). The runtime value is byte-identical
 * to the upstream file; only template-literal escaping differs at the source level. */
const MISOSPACE_UI_TOKENS_CSS = `/*
 * Misospace UI — design tokens
 *
 * The shared visual language for Misospace applications, extracted from
 * Dispatch's production palette (misospace/dispatch src/app/globals.css) and
 * its status/priority label colors (misospace/dispatch src/types/index.ts,
 * LABEL_COLORS). Values are deliberately identical to Dispatch so adopting
 * apps keep their existing appearance.
 *
 * Contract:
 *   - Every custom property is prefixed \`--ms-\`. No element selectors live in
 *     this file, so loading it cannot restyle a consumer's page on its own.
 *   - Color tokens are full \`hsl(...)\` values — usable directly
 *     (\`background: var(--ms-primary)\`) — and composable for alpha variants
 *     via \`color-mix(in srgb, var(--ms-primary) 90%, transparent)\`.
 *   - The dark palette applies through the \`ms-dark\` class (on <html> or any
 *     wrapper element) and overrides the light values below inside its scope.
 *   - Status and priority colors render as saturated text on a low-alpha
 *     tint of themselves, like Dispatch. The tinted treatment is
 *     theme-invariant; the text values are tuned per theme so every token
 *     meets WCAG AA contrast on its tint (tests/contrast.test.js enforces
 *     this). Always pair them with a text label; never use color alone.
 *
 * Part of misospace/ui — AGPL-3.0-only. See LICENSE and docs/integration.md.
 */

:root {
  color-scheme: light;

  /* ------------------------------------------------------------------ */
  /* Color — light palette (HSL, identical to Dispatch :root)           */
  /* ------------------------------------------------------------------ */
  --ms-background: hsl(0 0% 100%);
  --ms-foreground: hsl(222.2 84% 4.9%);

  --ms-card: hsl(0 0% 100%);
  --ms-card-foreground: hsl(222.2 84% 4.9%);

  --ms-popover: hsl(0 0% 100%);
  --ms-popover-foreground: hsl(222.2 84% 4.9%);

  --ms-primary: hsl(222.2 47.4% 11.2%);
  --ms-primary-foreground: hsl(210 40% 98%);

  --ms-secondary: hsl(210 40% 96.1%);
  --ms-secondary-foreground: hsl(222.2 47.4% 11.2%);

  --ms-muted: hsl(210 40% 96.1%);
  --ms-muted-foreground: hsl(215.4 16.3% 46.9%);

  --ms-accent: hsl(210 40% 96.1%);
  --ms-accent-foreground: hsl(222.2 47.4% 11.2%);

  --ms-destructive: hsl(0 84.2% 60.2%);
  --ms-destructive-foreground: hsl(210 40% 98%);

  --ms-border: hsl(214.3 31.8% 91.4%);
  --ms-input: hsl(214.3 31.8% 91.4%);
  --ms-ring: hsl(222.2 84% 4.9%);

  /* ------------------------------------------------------------------ */
  /* Typography                                                          */
  /* ------------------------------------------------------------------ */
  /* Inter is Dispatch's typeface. It is NOT bundled here: consumers that
     want it self-host the Inter files and keep this stack as the fallback
     order. Never load fonts from a network CDN. */
  --ms-font-sans: "Inter", ui-sans-serif, system-ui, sans-serif,
    "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji";

  --ms-text-xs: 0.75rem;
  --ms-leading-xs: 1rem;
  --ms-text-sm: 0.875rem;
  --ms-leading-sm: 1.25rem;
  --ms-text-base: 1rem;
  --ms-leading-base: 1.5rem;
  --ms-text-lg: 1.125rem;
  --ms-leading-lg: 1.75rem;
  --ms-text-2xl: 1.5rem;
  --ms-leading-2xl: 2rem;

  --ms-font-medium: 500;
  --ms-font-semibold: 600;
  --ms-font-bold: 700;
  --ms-tracking-tight: -0.025em;

  /* ------------------------------------------------------------------ */
  /* Spacing — 4px grid, half steps named for the values Dispatch uses  */
  /* ------------------------------------------------------------------ */
  --ms-space-0_5: 0.125rem; /*  2px */
  --ms-space-1: 0.25rem;    /*  4px — base grid unit */
  --ms-space-1_5: 0.375rem; /*  6px */
  --ms-space-2: 0.5rem;     /*  8px */
  --ms-space-2_5: 0.625rem; /* 10px */
  --ms-space-3: 0.75rem;    /* 12px */
  --ms-space-4: 1rem;       /* 16px */
  --ms-space-6: 1.5rem;     /* 24px */
  --ms-space-8: 2rem;       /* 32px */

  /* ------------------------------------------------------------------ */
  /* Radii — Dispatch base radius is 0.5rem                             */
  /* ------------------------------------------------------------------ */
  --ms-radius: 0.5rem;
  --ms-radius-sm: calc(var(--ms-radius) - 4px);
  --ms-radius-md: calc(var(--ms-radius) - 2px);
  --ms-radius-lg: var(--ms-radius);

  /* ------------------------------------------------------------------ */
  /* Control metrics                                                     */
  /* ------------------------------------------------------------------ */
  --ms-control-height: 2.5rem;       /* default buttons and inputs */
  --ms-control-height-sm: 2.25rem;   /* small buttons */
  --ms-control-height-lg: 2.75rem;   /* large buttons */
  --ms-table-header-height: 3rem;    /* table header cells */

  /* ------------------------------------------------------------------ */
  /* Elevation                                                           */
  /* ------------------------------------------------------------------ */
  --ms-shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);

  /* ------------------------------------------------------------------ */
  /* Semantic status colors — light theme                               */
  /* Hue families and the tinted treatment come from Dispatch           */
  /* LABEL_COLORS (src/types/index.ts). Rendered as saturated text on a */
  /* ~12% tint of the same color, e.g.                                  */
  /*   background: color-mix(in srgb, var(--ms-status-ready) 12%,       */
  /*                       transparent);                                */
  /*   color: var(--ms-status-ready);                                   */
  /* These intentionally differ from the GitHub label colors in         */
  /* .github/labels.yaml, which style GitHub's own UI.                  */
  /*                                                                    */
  /* WCAG AA audit (tests/contrast.test.js enforces the result): the    */
  /* original Dispatch values fail 4.5:1 as badge text on the 12% tint  */
  /* in the light theme (e.g. ready 1.96:1, p2 1.77:1). Each failing    */
  /* hue keeps its exact hue and saturation and shifts only lightness   */
  /* until the text reaches 4.5:1 on its tinted background. The audit   */
  /* table and derivation are recorded in the PR that introduced them.  */
  /* ------------------------------------------------------------------ */
  --ms-status-backlog: #656c79;
  --ms-status-ready: #956006;
  --ms-status-in-progress: #0b60eb;
  --ms-status-in-review: #9129f5;
  --ms-status-done: #157b3b;
  --ms-status-blocked: #cc2121;

  --ms-priority-p0: #d01212;
  --ms-priority-p1: #b24c05;
  --ms-priority-p2: #866705;
  --ms-priority-p3: #157b3b;
}

/*
 * Dark palette — identical to Dispatch's \`.dark\` block. Apply by adding the
 * \`ms-dark\` class to <html> (whole document) or to any wrapper element
 * (scoped subtree). design/theme.js manages this for you.
 */
.ms-dark {
  color-scheme: dark;

  --ms-background: hsl(222.2 84% 4.9%);
  --ms-foreground: hsl(210 40% 98%);

  --ms-card: hsl(222.2 84% 4.9%);
  --ms-card-foreground: hsl(210 40% 98%);

  --ms-popover: hsl(222.2 84% 4.9%);
  --ms-popover-foreground: hsl(210 40% 98%);

  --ms-primary: hsl(210 40% 98%);
  --ms-primary-foreground: hsl(210 47.4% 11.2%);

  --ms-secondary: hsl(217.2 32.6% 17.5%);
  --ms-secondary-foreground: hsl(210 40% 98%);

  --ms-muted: hsl(217.2 32.6% 17.5%);
  --ms-muted-foreground: hsl(215 20.2% 65.1%);

  --ms-accent: hsl(217.2 32.6% 17.5%);
  --ms-accent-foreground: hsl(210 40% 98%);

  --ms-destructive: hsl(0 62.8% 30.6%);
  --ms-destructive-foreground: hsl(210 40% 98%);

  --ms-border: hsl(217.2 32.6% 17.5%);
  --ms-input: hsl(217.2 32.6% 17.5%);
  --ms-ring: hsl(212.7 26.8% 83.9%);

  /* The dark tinted background is much darker than the light one, so the
     light-theme values above do not transfer: most drop below 4.5:1 here.
     The dark theme therefore keeps Dispatch's original LABEL_COLORS values,
     which already pass AA on the dark tint. Only backlog and blocked need
     lightness shifts (hue and saturation preserved) to reach 4.5:1.
     See tests/contrast.test.js. */
  --ms-status-backlog: #79808f;
  --ms-status-ready: #f59e0b;
  --ms-status-in-progress: #3b82f6;
  --ms-status-in-review: #a855f7;
  --ms-status-done: #22c55e;
  --ms-status-blocked: #e14545;

  --ms-priority-p0: #ef4444;
  --ms-priority-p1: #f97316;
  --ms-priority-p2: #eab308;
  --ms-priority-p3: #22c55e;
}
`;

/** Vendored verbatim from misospace/ui v0.1.0 design/primitives.css (AGPL-3.0-only). The runtime value is byte-identical
 * to the upstream file; only template-literal escaping differs at the source level. */
const MISOSPACE_UI_PRIMITIVES_CSS = `/*
 * Misospace UI — primitives
 *
 * Plain-CSS implementations of Dispatch's core UI components (button, badge,
 * card, input, table), rendered with the tokens from design/tokens.css.
 * Load tokens.css first.
 *
 * Contract:
 *   - Every selector is an \`ms-\` prefixed class. No element selectors, no
 *     global resets — these rules only apply where you put the classes.
 *   - Variants and sizes are additional classes on the same element
 *     (e.g. \`class="ms-btn ms-btn-outline ms-btn-sm"\`), mirroring how
 *     Dispatch composes its component props.
 *   - Focus styling uses the --ms-ring token with a --ms-background offset,
 *     matching Dispatch's focus-visible rings.
 *   - Hover states that soften a color (Dispatch's \`/90\`, \`/80\`, \`/50\`
 *     modifiers) are expressed with color-mix.
 *
 * Part of misospace/ui — AGPL-3.0-only. See LICENSE and docs/integration.md.
 */

/* -------------------------------------------------------------------- */
/* Button                                                                */
/* -------------------------------------------------------------------- */

.ms-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--ms-space-2);
  height: var(--ms-control-height);
  padding: 0 var(--ms-space-4);
  border: 1px solid transparent;
  border-radius: var(--ms-radius-md);
  background-color: var(--ms-primary);
  color: var(--ms-primary-foreground);
  font-family: inherit;
  font-size: var(--ms-text-sm);
  line-height: var(--ms-leading-sm);
  font-weight: var(--ms-font-medium);
  white-space: nowrap;
  cursor: pointer;
  transition:
    color 150ms ease,
    background-color 150ms ease,
    border-color 150ms ease;
}

.ms-btn:hover {
  background-color: color-mix(in srgb, var(--ms-primary) 90%, transparent);
}

.ms-btn:focus-visible {
  outline: none;
  box-shadow:
    0 0 0 2px var(--ms-background),
    0 0 0 4px var(--ms-ring);
}

.ms-btn:disabled {
  pointer-events: none;
  opacity: 0.5;
}

.ms-btn-secondary {
  background-color: var(--ms-secondary);
  color: var(--ms-secondary-foreground);
}

.ms-btn-secondary:hover {
  background-color: color-mix(in srgb, var(--ms-secondary) 80%, transparent);
}

.ms-btn-destructive {
  background-color: var(--ms-destructive);
  color: var(--ms-destructive-foreground);
}

.ms-btn-destructive:hover {
  background-color: color-mix(in srgb, var(--ms-destructive) 90%, transparent);
}

.ms-btn-outline {
  background-color: var(--ms-background);
  border-color: var(--ms-input);
  color: inherit;
}

.ms-btn-outline:hover {
  background-color: var(--ms-accent);
  color: var(--ms-accent-foreground);
}

.ms-btn-ghost {
  background-color: transparent;
  color: inherit;
}

.ms-btn-ghost:hover {
  background-color: var(--ms-accent);
  color: var(--ms-accent-foreground);
}

.ms-btn-link {
  background-color: transparent;
  border-color: transparent;
  color: var(--ms-primary);
  text-underline-offset: 4px;
}

.ms-btn-link:hover {
  background-color: transparent;
  text-decoration: underline;
}

/* Sizes */

.ms-btn-sm {
  height: var(--ms-control-height-sm);
  padding: 0 var(--ms-space-3);
}

.ms-btn-lg {
  height: var(--ms-control-height-lg);
  padding: 0 var(--ms-space-8);
}

.ms-btn-icon {
  width: var(--ms-control-height);
  padding: 0;
}

/* -------------------------------------------------------------------- */
/* Badge                                                                 */
/* -------------------------------------------------------------------- */

.ms-badge {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: 9999px;
  padding: var(--ms-space-0_5) var(--ms-space-2_5);
  background-color: var(--ms-primary);
  color: var(--ms-primary-foreground);
  font-size: var(--ms-text-xs);
  line-height: var(--ms-leading-xs);
  font-weight: var(--ms-font-semibold);
  white-space: nowrap;
}

.ms-badge-secondary {
  background-color: var(--ms-secondary);
  color: var(--ms-secondary-foreground);
}

.ms-badge-destructive {
  background-color: var(--ms-destructive);
  color: var(--ms-destructive-foreground);
}

.ms-badge-outline {
  background-color: transparent;
  border-color: var(--ms-border);
  color: var(--ms-foreground);
}

/* -------------------------------------------------------------------- */
/* Card                                                                  */
/* -------------------------------------------------------------------- */

.ms-card {
  box-sizing: border-box;
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-lg);
  background-color: var(--ms-card);
  color: var(--ms-card-foreground);
  box-shadow: var(--ms-shadow-sm);
}

.ms-card-header {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-1_5);
  padding: var(--ms-space-4);
}

.ms-card-title {
  margin: 0;
  font-size: var(--ms-text-2xl);
  line-height: var(--ms-leading-2xl);
  font-weight: var(--ms-font-semibold);
  letter-spacing: var(--ms-tracking-tight);
}

.ms-card-content {
  padding: var(--ms-space-4);
  padding-top: 0;
}

/* -------------------------------------------------------------------- */
/* Input                                                                 */
/* -------------------------------------------------------------------- */

.ms-input {
  box-sizing: border-box;
  display: block;
  width: 100%;
  height: var(--ms-control-height);
  border: 1px solid var(--ms-input);
  border-radius: var(--ms-radius-md);
  background-color: var(--ms-background);
  padding: var(--ms-space-2) var(--ms-space-3);
  color: var(--ms-foreground);
  font-family: inherit;
  font-size: var(--ms-text-sm);
  line-height: var(--ms-leading-sm);
}

.ms-input::placeholder {
  color: var(--ms-muted-foreground);
}

.ms-input:focus-visible {
  outline: none;
  box-shadow:
    0 0 0 2px var(--ms-background),
    0 0 0 4px var(--ms-ring);
}

.ms-input:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* -------------------------------------------------------------------- */
/* Table                                                                 */
/* -------------------------------------------------------------------- */

/* Scroll container for wide tables; pair with <table class="ms-table">. */
.ms-table-scroll {
  position: relative;
  width: 100%;
  overflow: auto;
}

.ms-table {
  width: 100%;
  caption-side: bottom;
  border-collapse: collapse;
  font-size: var(--ms-text-sm);
  line-height: var(--ms-leading-sm);
}

.ms-table thead tr {
  border-bottom: 1px solid var(--ms-border);
}

.ms-table th {
  height: var(--ms-table-header-height);
  padding: 0 var(--ms-space-4);
  text-align: left;
  vertical-align: middle;
  font-weight: var(--ms-font-medium);
  color: var(--ms-muted-foreground);
}

.ms-table td {
  padding: var(--ms-space-4);
  vertical-align: middle;
}

.ms-table tbody tr {
  border-bottom: 1px solid var(--ms-border);
  transition: background-color 150ms ease;
}

.ms-table tbody tr:last-child {
  border-bottom: 0;
}

.ms-table tbody tr:hover {
  background-color: color-mix(in srgb, var(--ms-muted) 50%, transparent);
}

/* -------------------------------------------------------------------- */
/* Motion preference                                                     */
/* -------------------------------------------------------------------- */

@media (prefers-reduced-motion: reduce) {
  .ms-btn,
  .ms-badge,
  .ms-input,
  .ms-table tbody tr {
    transition: none;
  }
}
`;

/** Vendored verbatim from misospace/ui v0.1.0 design/theme.js (AGPL-3.0-only). The runtime value is byte-identical
 * to the upstream file; only template-literal escaping differs at the source level. */
const MISOSPACE_UI_THEME_JS = `/*
 * Misospace UI — theme
 *
 * Dependency-free light/dark/system theme handling for the shared design
 * system. Mirrors the conventions Dispatch uses (class on <html>, persisted
 * user choice, prefers-color-scheme fallback) under namespaced identifiers:
 *
 *   - dark palette class: \`ms-dark\` (from design/tokens.css)
 *   - storage key:        \`misospace-ui-theme\`
 *   - stored values:      "light" | "dark" | "system" (canonical)
 *
 * Preference vs resolution:
 *   - The *preference* is what the user chose: "light", "dark", or "system".
 *     "system" is the canonical representation of "no override": it follows
 *     the OS, including changes made while the page is open.
 *   - The *resolution* is the effective light/dark: the preference when it is
 *     explicit, otherwise the OS setting. Explicit preferences ignore OS
 *     changes.
 *
 * Load this script synchronously in <head>, before first paint, so the dark
 * class is applied before the page renders and there is no flash of the wrong
 * theme. It runs immediately when loaded from <head> (document.documentElement
 * already exists); if loaded deferred it initializes on DOMContentLoaded.
 *
 * Storage rules:
 *   - A stored value outside the three canonical ones is treated as absent
 *     (system), so corrupt storage never breaks theming.
 *   - localStorage access is wrapped: private-browsing modes that throw are
 *     treated as "no stored preference" for reads and as "apply for this page
 *     view only" for writes.
 *   - The media-query change listener is registered at most once per page.
 *
 * API (window.msTheme):
 *   init()               apply the resolved theme to <html>
 *   getPreference()      "light" | "dark" | "system" — the selected preference
 *   resolve()            "light" | "dark" — the effective theme
 *   set(pref)            persist and apply a preference ("light"|"dark"|"system")
 *   toggle()             flip the resolved theme, persist it as an explicit
 *                        preference, apply; returns the new resolved theme
 *   STORAGE_KEY, DARK_CLASS, PREFERENCES
 *
 * Part of misospace/ui — AGPL-3.0-only. See LICENSE and docs/integration.md.
 */
(function () {
  "use strict";

  var STORAGE_KEY = "misospace-ui-theme";
  var DARK_CLASS = "ms-dark";
  var PREFERENCES = ["light", "dark", "system"];

  var preference = null; // in-memory selected preference, hydrated from storage
  var mediaQuery = null; // shared matchMedia object for OS changes
  var listening = false; // guards against duplicate media-query listeners

  function readStored() {
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return PREFERENCES.indexOf(value) !== -1 ? value : null;
    } catch (err) {
      return null;
    }
  }

  function writeStored(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (err) {
      /* storage unavailable: apply for this page view only */
    }
  }

  function systemPrefersDark() {
    return Boolean(mediaQuery && mediaQuery.matches);
  }

  function applyResolved() {
    document.documentElement.classList.toggle(DARK_CLASS, resolve() === "dark");
  }

  function onSystemChange() {
    // Explicit preferences are unaffected by OS changes; resolve() already
    // ignores the OS for them, so re-applying is a no-op in that case.
    applyResolved();
  }

  function ensureListener() {
    if (listening || !mediaQuery) {
      return;
    }
    listening = true;
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", onSystemChange);
    } else if (typeof mediaQuery.addListener === "function") {
      /* deprecated fallback for older engines */
      mediaQuery.addListener(onSystemChange);
    }
  }

  function getPreference() {
    if (preference) {
      return preference;
    }
    var stored = readStored();
    if (stored) {
      preference = stored;
      return stored;
    }
    return "system";
  }

  function resolve() {
    var pref = getPreference();
    if (pref === "light") {
      return "light";
    }
    if (pref === "dark") {
      return "dark";
    }
    return systemPrefersDark() ? "dark" : "light";
  }

  function init() {
    mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    getPreference();
    ensureListener();
    applyResolved();
  }

  function set(pref) {
    if (PREFERENCES.indexOf(pref) === -1) {
      throw new Error("msTheme.set: preference must be 'light', 'dark', or 'system'");
    }
    preference = pref;
    writeStored(pref);
    ensureListener();
    applyResolved();
  }

  function toggle() {
    var next = resolve() === "dark" ? "light" : "dark";
    set(next);
    return next;
  }

  window.msTheme = {
    init: init,
    getPreference: getPreference,
    resolve: resolve,
    set: set,
    toggle: toggle,
    STORAGE_KEY: STORAGE_KEY,
    DARK_CLASS: DARK_CLASS,
    PREFERENCES: PREFERENCES,
  };

  if (document.documentElement) {
    init();
  } else {
    document.addEventListener("DOMContentLoaded", init);
  }
})();
`;

/** The served stylesheet: the vendored Misospace UI token and primitive
 * layers, then the dashboard's own rules. The dashboard rules keep the
 * class vocabulary the script emits and consume only --ms-* tokens, so
 * the vendored layers own color, radius, and spacing. */
const DASHBOARD_CSS = MISOSPACE_UI_TOKENS_CSS + "\n" + MISOSPACE_UI_PRIMITIVES_CSS + "\n" + `
* { box-sizing:border-box; }
body { margin:0; min-width:320px; background:var(--ms-background); color:var(--ms-foreground); font:var(--ms-text-base)/var(--ms-leading-base) var(--ms-font-sans); }
button,input { font:inherit; }
button { border:1px solid var(--ms-border); border-radius:var(--ms-radius-md); padding:8px 12px; background:var(--ms-secondary); color:var(--ms-secondary-foreground); cursor:pointer; transition:background .16s,border-color .16s,transform .16s; }
button:hover { border-color:var(--ms-primary); transform:translateY(-1px); }
button:focus-visible,input:focus-visible,summary:focus-visible,a:focus-visible,.table-scroll:focus-visible { outline:3px solid var(--ms-ring); outline-offset:2px; }
a { overflow-wrap:anywhere; }
button.primary { color:var(--ms-primary-foreground); background:var(--ms-primary); border-color:var(--ms-primary); font-weight:var(--ms-font-bold); }
/* Opaque card-mix tint: a transparent one stacks over the danger-zone tint and drops below WCAG AA 4.5:1. */
button.danger { color:var(--ms-status-blocked); border-color:var(--ms-status-blocked); background:color-mix(in srgb,var(--ms-status-blocked) 12%,var(--ms-card)); }
button.disabled { opacity:.45; cursor:not-allowed; transform:none; }
input { min-width:0; color:var(--ms-foreground); background:var(--ms-background); border:1px solid var(--ms-input); border-radius:var(--ms-radius-md); padding:8px 10px; }
/* The UA placeholder gray lands 4.34:1 on the dark input surface; muted-foreground clears AA 4.5:1 in both themes. */
input::placeholder { color:var(--ms-muted-foreground); }
.topbar { display:flex; align-items:center; gap:24px; flex-wrap:wrap; padding:14px 16px; border-bottom:1px solid var(--ms-border); background:var(--ms-card); }
.brand { display:flex; align-items:center; gap:12px; min-width:180px; color:var(--ms-foreground); font-weight:var(--ms-font-bold); letter-spacing:.02em; text-decoration:none; }
.brand-mark { display:flex; align-items:center; justify-content:center; flex-shrink:0; width:28px; height:28px; border-radius:var(--ms-radius-md); background:var(--ms-primary); color:var(--ms-primary-foreground); font-size:var(--ms-text-sm); font-weight:var(--ms-font-bold); }
.brand-name { font-size:var(--ms-text-lg); line-height:var(--ms-leading-lg); }
.brand small { display:block; color:var(--ms-muted-foreground); font-size:var(--ms-text-xs); font-weight:var(--ms-font-medium); letter-spacing:.04em; }
.version { color:var(--ms-muted-foreground); font-size:var(--ms-text-xs); }
/* Unstamped builds carry ""; the empty version span collapses out of the topbar. */
.version:empty { display:none; }
nav { display:flex; gap:4px; }
nav button { background:transparent; border-color:transparent; }
nav button.active { background:var(--ms-secondary); border-color:var(--ms-border); }
.grow { flex:1; }
.auth { display:flex; align-items:center; gap:7px; }
.auth input { width:180px; }
main { padding:28px 16px 60px; }
.foot { display:flex; align-items:center; gap:12px; flex-wrap:wrap; padding:14px 16px; border-top:1px solid var(--ms-border); background:var(--ms-card); color:var(--ms-muted-foreground); }
.view { display:none; animation:appear .22s ease-out; }
.view-active { display:block; }
.hidden { display:none; }
.screen { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:clamp(16px,6vw,64px); }
.screen.hidden { display:none; }
.login-card { width:min(440px,100%); display:grid; gap:12px; }
@keyframes appear { from { opacity:0; transform:translateY(5px); }
to { opacity:1; transform:none; }
} .grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--ms-space-4); }
.card { padding:20px; border:1px solid var(--ms-border); border-radius:var(--ms-radius-lg); background:var(--ms-card); color:var(--ms-card-foreground); min-width:0; box-shadow:var(--ms-shadow-sm); }
.card-wide { grid-column:1/-1; }
h1,h2,h3,p { margin-top:0; }
h1 { font-size:clamp(24px,3vw,34px); line-height:1.15; letter-spacing:-.035em; }
h2 { font-size:18px; letter-spacing:-.02em; }
h3 { margin-bottom:9px; font-size:14px; }
.muted,.caption { color:var(--ms-muted-foreground); overflow-wrap:anywhere; }
.caption { font-size:var(--ms-text-xs); }
.chip { display:inline-flex; align-items:center; border:1px solid var(--ms-border); border-radius:99px; padding:2px 9px; font-size:var(--ms-text-xs); font-weight:var(--ms-font-bold); white-space:nowrap; }
.chip-ok,.chip-completed,.chip-published { color:var(--ms-status-done); }
.chip-running,.chip-starting,.chip-publishing { color:var(--ms-status-in-progress); }
.chip-queued,.chip-pending,.chip-none,.chip-info { color:var(--ms-muted-foreground); }
.chip-degraded,.chip-warn { color:var(--ms-priority-p1); }
.chip-failed,.chip-cancelled,.chip-superseded,.chip-error { color:var(--ms-status-blocked); }
.readiness { padding:15px 18px; margin-bottom:16px; border:1px solid var(--ms-border); border-left:4px solid var(--ms-priority-p1); background:var(--ms-secondary); border-radius:10px; }
.readiness.ready { border-left-color:var(--ms-status-done); }
/* Readiness and error-state detail text render on secondary surfaces, where muted-foreground misses WCAG AA 4.5:1 in the light theme. */
.readiness .muted,.error-state .muted { color:var(--ms-secondary-foreground); }
.stats { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
.stat { padding:13px; border-radius:10px; background:var(--ms-secondary); }
.stat strong { display:block; font-size:25px; line-height:1.2; font-variant-numeric:tabular-nums; }
/* 12px tile text must clear WCAG AA 4.5:1 on the secondary surface; the muted-foreground pairing does not. */
.stat span { color:var(--ms-secondary-foreground); font-size:var(--ms-text-xs); }
.stat .caption { color:var(--ms-secondary-foreground); }
.stack { display:grid; gap:10px; }
.list-row { display:flex; justify-content:space-between; align-items:center; gap:12px; border-bottom:1px solid var(--ms-border); padding:9px 0; overflow-wrap:anywhere; }
.list-row:last-child { border-bottom:0; }
.table-scroll { overflow-x:auto; }
table { border-collapse:collapse; width:100%; min-width:980px; text-align:left; }
th,td { padding:10px 12px; border-bottom:1px solid var(--ms-border); vertical-align:top; }
th { color:var(--ms-muted-foreground); font-size:11px; text-transform:uppercase; letter-spacing:.08em; }
td { font-size:var(--ms-text-sm); }
.truncate { display:block; max-width:170px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.empty,.loading,.error-state { padding:18px; border:1px dashed var(--ms-border); border-radius:10px; background:var(--ms-secondary); }
.error-state { border-style:solid; border-left:4px solid var(--ms-status-blocked); }
.error-state strong { display:block; margin-bottom:3px; }
.definition { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 22px; }
.definition div { padding:9px 0; border-bottom:1px solid var(--ms-border); min-width:0; }
.definition dt { color:var(--ms-muted-foreground); font-size:var(--ms-text-xs); }
.definition dd { margin:3px 0 0; overflow-wrap:anywhere; }
.steps { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.steps span { padding:5px 10px; border:1px solid var(--ms-border); border-radius:99px; color:var(--ms-muted-foreground); font-size:var(--ms-text-xs); }
.steps .current { border-color:var(--ms-status-in-progress); color:var(--ms-status-in-progress); font-weight:var(--ms-font-bold); }
.toolbar { display:flex; align-items:center; gap:9px; flex-wrap:wrap; margin-bottom:12px; }
.feedback { margin-top:10px; }
details summary { cursor:pointer; color:var(--ms-muted-foreground); }
.danger-zone { border-color:color-mix(in srgb,var(--ms-status-blocked) 55%,var(--ms-border)); background:color-mix(in srgb,var(--ms-status-blocked) 8%,var(--ms-card)); }
/* The danger-zone tint drops muted feedback text below WCAG AA 4.5:1 in the light theme; the card foreground clears it. */
.danger-zone .feedback,.danger-zone .feedback .muted { color:var(--ms-card-foreground); }
.failure { color:var(--ms-status-blocked); overflow-wrap:anywhere; }
.rereview-form { display:grid; grid-template-columns:1fr 1fr auto; gap:8px; }
@media (min-width:640px) { .topbar, main, .foot { padding-left:24px; padding-right:24px; } }
@media (min-width:1024px) { .topbar, main, .foot { padding-left:32px; padding-right:32px; } }
@media (max-width:720px) { .topbar { gap:10px; }
.brand { min-width:0; }
nav { order:3; width:100%; }
.grow { display:none; }
.auth { width:100%; }
.auth input { flex:1; }
main { padding-top:20px; }
.grid { grid-template-columns:1fr; }
.card-wide { grid-column:auto; }
.stats { grid-template-columns:repeat(2,minmax(0,1fr)); }
.rereview-form { grid-template-columns:1fr; }
.definition { grid-template-columns:1fr; }
}
`;
/** The browser hashes the exact text between the served style tags. */
const STYLE_HASH = `sha256-${createHash("sha256").update(DASHBOARD_CSS, "utf8").digest("base64")}`;
/** #1977: theme.js is served outside the hashed style block, so its drift
 * is pinned by its own digest instead of the CSP. */
const THEME_JS_HASH = `sha256-${createHash("sha256").update(MISOSPACE_UI_THEME_JS, "utf8").digest("base64")}`;
/** Self-only API connections and no framing preserve the shell boundary. */
const CSP = `default-src 'none'; script-src 'self'; connect-src 'self'; style-src '${STYLE_HASH}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
/** X-Frame-Options complements frame-ancestors for older browsers. */
const DASHBOARD_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
});
export interface AdminDashboardOptions {}
export interface DashboardResponse {
  readonly status: number;
  readonly body: string;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Kanmon · controller console</title>
  <script src="dashboard/theme.js"><\/script>
  <style>${DASHBOARD_CSS}</style>
</head>
<body>
  <section id="screen-restoring" class="screen" aria-label="Session status">
    <div class="card login-card">
      <h1>Kanmon</h1>
      <p class="caption">controller console</p>
      <div class="loading" role="status">Restoring session…</div>
    </div>
  </section>
  <section id="screen-login" class="screen hidden">
    <div class="card login-card">
      <h1>Kanmon</h1>
      <p class="caption">controller console</p>
      <p class="muted">Sign in to reach the controller operations console.</p>
      <div id="login-form" class="stack"></div>
      <span id="login-msg" role="status"></span>
      <button id="theme-login">Theme: system</button>
    </div>
  </section>
  <div id="shell" class="hidden">
  <header class="topbar">
    <a class="brand" href="./">
      <span class="brand-mark" aria-hidden="true">K</span>
      <span class="brand-name">Kanmon<small>controller console</small></span>
    </a>
    <nav aria-label="Main navigation">
      <button id="nav-overview" class="active">Overview</button>
      <button id="nav-runs">Runs</button>
      <button id="nav-diagnostics">Diagnostics</button>
    </nav>
    <span class="version">${ACTION_VERSION}</span>
    <span id="conn" class="chip chip-none" role="status">disconnected</span>
    <span class="grow"></span>
    <div class="auth" id="auth"></div>
    <button id="theme">Theme: system</button>
  </header>
  <main>
    <section id="view-overview" class="view view-active">
      <h1>Operations overview</h1>
      <div id="source-offer" class="card"></div>
      <div id="status" class="grid"></div>
      <div id="overview-runs" class="card"></div>
      <div id="overview-failures" class="card"></div>
      <section id="actions">
        <h2>Force rereview</h2>
        <div class="rereview-form">
          <input id="rereview-key" placeholder="owner&#47;repo#123" aria-label="owner&#47;repo#123" autocomplete="off">
          <input id="rereview-reason" placeholder="Reason (optional)" aria-label="Reason (optional)" autocomplete="off">
          <button id="rereview" class="danger">Force rereview</button>
        </div>
        <span id="rereview-msg" class="feedback muted" role="status"></span>
      </section>
    </section>
    <section id="view-runs" class="view">
      <div class="toolbar"><h1>Runs</h1><span class="grow"></span><button id="runs-refresh">Refresh</button></div>
      <div id="runs" class="card"></div>
      <div class="toolbar"><button id="runs-prev">Previous</button><span id="runs-page" class="muted" aria-live="polite"></span><button id="runs-next">Next</button></div>
    </section>
    <section id="view-run" class="view"><div id="run-detail" class="stack"></div></section>
    <section id="view-diagnostics" class="view">
      <h1>Diagnostics</h1>
      <div id="diagnostics" class="card"></div>
    </section>
  </main>
  <footer class="foot">
    <span class="caption">Kanmon · controller console</span>
    <span class="grow"></span>
    <span class="caption">design system: misospace/ui v0.1.0</span>
  </footer>
  </div>
  <script src="dashboard/app.js"><\/script>
</body>
</html>`;
const DASHBOARD_JS = `"use strict";
  // #1892: the deployment's path prefix, derived from the document's own URL.
  // The shell is served only at the deployment root or its "dashboard" alias,
  // so the document's parent directory is always the deployment root, even
  // behind a prefix-stripping ingress whose prefix the server never sees.
  // Every navigation and request is built on it, so a prefixed deployment
  // works end to end while the served shell stays a constant.
  // Leading slashes are collapsed: a document path starting with two slashes
  // is a network-path reference, and an uncollapsed base would resolve every
  // BASE-relative URL against another origin. The CSP blocks the fetches; the
  // sign-in navigation is the escape its guard cannot catch.
  const BASE = window.location.pathname.replace(/[^/]*$/, "").replace(/^\\/+/, "/");
  let token = "";
  let authMode = "token";
  let csrfToken = "";
  let cursorStack = [];
  let currentCursor = "";
  let nextCursor = "";
  // #1771: exactly one screen is visible, chosen by uiState. "restoring"
  // probes a session; "authenticating" is a sign-in request in flight;
  // "authenticated" is the operations shell; anything else is the login screen.
  let uiState = "restoring";
  let oidcIdentity = "Signed in";
  // Identity is only proven by a successful authenticated response: a proven
  // OIDC session, or one 2xx from an admin data route under the bearer token.
  // 5xx, rejections, and network failures prove nothing, so the shell stays
  // behind this flag until proof exists.
  let authProven = false;
  // Bumped whenever a session ends: every request carries the epoch it was
  // issued under, and a response from a dead session never renders, denies,
  // or clears anything in the one that replaced it.
  let sessionEpoch = 0;
  // The PR key grammar the controller enforces: an owner, a repository, a
  // "#", and a positive PR number, and never a dot-only segment ("." or
  // "..") — the platform's repo-ref rule the controller applies at its
  // shape gate. The form refuses a key the controller would reject, so the
  // operator learns the shape without a round trip.
  const PR_KEY_PATTERN = /^((?!\\.\\.?\\/)[A-Za-z0-9._-]+)\\/((?!\\.\\.?#)[A-Za-z0-9._-]+)#([1-9][0-9]{0,9})$/;
  // The example is spelled with an escaped separator, exactly like the
  // field's placeholder: the served shell carries no raw repository
  // identity, while the operator still reads the real shape.
  const PR_KEY_EXAMPLE = "owner\\u002Frepo#123";
  const views = ["overview", "runs", "run", "diagnostics"];
  function text(parent, value) {
    parent.appendChild(document.createTextNode(value === undefined || value === null ? "" : String(value)));
  }
  function el(tag, className, parent) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (parent) parent.appendChild(node);
    return node;
  }
  function chip(parent, label, className) {
    const node = el("span", className, parent);
    text(node, label);
    return node;
  }
  // Property writes must never carry API-derived values; map state to fixed classes.
  function stateChipClass(state) {
    const map = {
      queued: "chip chip-queued",
      starting: "chip chip-starting",
      running: "chip chip-running",
      publishing: "chip chip-publishing",
      completed: "chip chip-completed",
      failed: "chip chip-failed",
      cancelled: "chip chip-cancelled",
      superseded: "chip chip-superseded",
      ok: "chip chip-ok",
      degraded: "chip chip-degraded",
      pending: "chip chip-pending",
      published: "chip chip-published",
      none: "chip chip-none"
    };
    return Object.prototype.hasOwnProperty.call(map, state) ? map[state] : "chip";
  }
  function severity(value) {
    const s = String(value).toLowerCase();
    if (value === false || s.includes("error") || s.includes("fail") || s.includes("denied") || s.includes("refused")) return "chip chip-error";
    if (s.includes("warn") || s.includes("degrad")) return "chip chip-warn";
    return "chip chip-info";
  }
  function card(parent, title, wide) {
    const box = el("section", "card" + (wide ? " card-wide" : ""), parent);
    const h = el("h2", "", box);
    text(h, title);
    return box;
  }
  function empty(parent, message) {
    const box = el("div", "empty", parent);
    text(box, message);
  }
  function loading(parent) {
    parent.replaceChildren();
    const box = el("div", "loading", parent);
    text(box, "Loading controller data…");
  }
  function errorState(parent, result) {
    parent.replaceChildren();
    const box = el("div", "error-state", parent);
    const h = el("strong", "", box);
    text(h, result.status === 0 ? "Can't reach the controller" : "Controller request failed");
    const detail = el("span", "muted", box);
    // A 401/403 never renders here: handleSessionLost returns the operator to
    // the login screen instead of a stale error card.
    text(detail, result.status === 0 ? "Check the controller connection and try again." : "HTTP " + result.status + (result.body ? ": " + result.body : ""));
  }
  // The only fetch site. Rejections become a synthetic offline result.
  async function api(path, options) {
    const epoch = sessionEpoch;
    let response;
    try {
      const requestOptions = Object.assign({}, options || {});
      const headers = Object.assign({}, requestOptions.headers || {});
      if (authMode === "token") headers.Authorization = "Bearer " + token;
      else { delete headers.Authorization; if (requestOptions.method === "POST") headers["X-CSRF-Token"] = csrfToken; }
      requestOptions.headers = headers;
      response = await fetch(path, requestOptions);
    } catch {
      return { ok: false, status: 0, body: "network error", epoch: epoch };
    }
    // 401/403 handling lives with the callers: every data-route caller answers
    // a denial with handleSessionLost, so no stale authenticated panel remains.
    // /auth/* answers 401 itself and is judged by the session logic, not here.
    let body = "";
    try {
      body = await response.text();
    } catch {
    }
    return { ok: response.ok, status: response.status, body, epoch: epoch };
  }
  function isStale(result) {
    return result.epoch !== sessionEpoch;
  }
  async function apiJson(path, options) {
    const result = await api(path, options);
    try {
      result.parsed = JSON.parse(result.body);
    } catch {
      result.parsed = null;
    }
    return result;
  }
  // The controller's own reason for a refused mutation: the "detail" it
  // supplied when present, else its "error", else a fixed phrase. The value
  // reaches the page as text, never as markup.
  function refusalDetail(result, fallback) {
    const parsed = result.parsed;
    let reason = "";
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.detail === "string" && parsed.detail !== "") reason = parsed.detail;
      else if (typeof parsed.error === "string" && parsed.error !== "") reason = parsed.error;
    }
    if (reason === "") reason = fallback;
    return "HTTP " + result.status + ": " + reason;
  }
  // The failure class the operator sees: a 400 is the request's own shape,
  // a 409 is the controller's refusal, anything else is an unknown failure.
  // The headlines are per action, so each button says what happened to its
  // OWN request.
  function mutationFailure(status, headlines) {
    if (status === 400) return { headline: headlines.invalid, fallback: "The request was invalid." };
    if (status === 409) return { headline: headlines.refused, fallback: "The request was refused." };
    return { headline: headlines.unknown, fallback: "The request did not succeed." };
  }
  // The #1771 screen machine. One state owns which screen is visible, so an
  // unauthenticated operator never sees the operations shell or a data-panel
  // placeholder, and a lost session always lands back on the same login card.
  function isDenied(result) {
    return result.status === 401 || result.status === 403;
  }
  function setUiState(state) {
    uiState = state;
    document.getElementById("screen-restoring").className = state === "restoring" ? "screen" : "screen hidden";
    document.getElementById("screen-login").className = state === "unauthenticated" || state === "authenticating" ? "screen" : "screen hidden";
    document.getElementById("shell").className = state === "authenticated" ? "" : "hidden";
  }
  function loginMessage(reason) {
    const message = document.getElementById("login-msg");
    message.replaceChildren();
    if (reason) {
      const note = el("span", "failure", message);
      text(note, reason);
    }
  }
  function showLogin(reason) {
    // The login card is by definition an unproven session.
    authProven = false;
    setUiState("unauthenticated");
    const box = document.getElementById("login-form");
    box.replaceChildren();
    loginMessage("");
    if (authMode === "oidc") {
      const hint = el("p", "muted", box);
      text(hint, "Sign in with your configured identity provider.");
      const login = el("button", "primary", box);
      text(login, "Sign in");
      login.addEventListener("click", () => { window.location.href = BASE + "auth/login"; });
    } else {
      const hint = el("p", "muted", box);
      text(hint, "Enter the admin bearer token for this controller.");
      const input = el("input", "", box);
      input.type = "password"; input.id = "token"; input.autocomplete = "new-password"; input.ariaLabel = "Admin bearer token"; input.placeholder = "Bearer token";
      const button = el("button", "primary", box);
      button.id = "load";
      text(button, "Sign in");
      button.addEventListener("click", submitToken);
      input.addEventListener("keydown", (event) => { if (event.key === "Enter") submitToken(); });
    }
    if (reason) loginMessage(reason);
    else if (new URLSearchParams(window.location.search).get("login") === "failed") loginMessage("Sign in failed.");
  }
  async function submitToken() {
    if (uiState === "authenticating") return;
    const input = document.getElementById("token");
    const value = input ? input.value || "" : "";
    if (value === "") { loginMessage("Enter the admin bearer token."); return; }
    token = value;
    // The credential lives only in the in-memory variable: drop it from the
    // field the moment the sign-in request starts.
    if (input) input.value = "";
    setUiState("authenticating");
    // No second credential can be typed into the field while its fate is
    // undecided; a failure rebuilds the card with a fresh, enabled field.
    if (input) input.disabled = true;
    const button = document.getElementById("load");
    if (button) {
      button.disabled = true;
      button.className = "primary disabled";
      button.replaceChildren();
      text(button, "Signing in…");
    }
    await loadAll();
  }
  function deniedReason() {
    if (uiState === "authenticating") return "The token was rejected.";
    if (authMode === "oidc") return "Your session expired. Sign in again.";
    return "The controller rejected the credentials. Sign in again.";
  }
  function forgetCredentials() {
    token = "";
    csrfToken = "";
    oidcIdentity = "Signed in";
    authProven = false;
  }
  function clearOperationalPanels() {
    for (const id of ["status", "overview-runs", "overview-failures", "source-offer", "runs", "run-detail", "diagnostics", "runs-page", "rereview-msg"]) {
      const panel = document.getElementById(id);
      if (panel) panel.replaceChildren();
    }
    // A prior session's mutation receipt and typed inputs must not resurface
    // after the next sign-in: they are session data like the panels.
    const prKey = document.getElementById("rereview-key");
    if (prKey) prKey.value = "";
    const prReason = document.getElementById("rereview-reason");
    if (prReason) prReason.value = "";
    cursorStack = [];
    currentCursor = "";
    disablePagination();
    showView("overview");
  }
  function handleSessionLost(reason) {
    if (uiState === "unauthenticated") return;
    // Retire this session first: any request still in flight under it may
    // land after the operator has signed in again, and must stay silent.
    sessionEpoch += 1;
    forgetCredentials();
    clearOperationalPanels();
    document.getElementById("auth").replaceChildren();
    setConnection("disconnected", "chip chip-none");
    showLogin(reason);
  }
  function enterAuthenticated() {
    setUiState("authenticated");
    renderHeaderAuth();
  }
  // The signed-in header names the identity and how to leave it. Token mode
  // has no server session, so signing out forgets the in-memory credential.
  function renderHeaderAuth() {
    const box = document.getElementById("auth");
    box.replaceChildren();
    const who = el("span", "", box);
    text(who, authMode === "oidc" ? oidcIdentity : "Signed in with a bearer token");
    const logout = el("button", "", box);
    text(logout, "Sign out");
    logout.addEventListener("click", async () => {
      if (authMode !== "oidc") { handleSessionLost("You are signed out."); return; }
      const result = await api(BASE + "auth/logout", { method: "POST" });
      if (result.ok || result.status === 401) { handleSessionLost("You are signed out."); return; }
      const error = el("span", "failure", box);
      text(error, "Sign out failed. The session is still signed in.");
    });
  }
  async function restoreOidcSession() {
    const result = await apiJson(BASE + "auth/session");
    if (!result.ok || !result.parsed || result.parsed.authenticated !== true || typeof result.parsed.csrfToken !== "string") { csrfToken = ""; return false; }
    csrfToken = result.parsed.csrfToken;
    oidcIdentity = result.parsed.email || result.parsed.subject || "Signed in";
    return true;
  }
  // Boot is the whole startup story: read the mode, restore a live OIDC
  // session straight into the shell, and otherwise land on the login screen.
  // No data route is fetched before identity is proven.
  async function boot() {
    setUiState("restoring");
    const config = await apiJson(BASE + "auth/config");
    authMode = config.parsed && config.parsed.mode === "oidc" ? "oidc" : "token";
    if (authMode === "oidc" && await restoreOidcSession()) {
      authProven = true;
      enterAuthenticated();
      void loadAll();
      return;
    }
    // A sign-in already in flight must not be pulled back to the login card
    // when boot settles: only the initial screens hand control over.
    if (uiState === "restoring" || uiState === "unauthenticated") showLogin("");
  }
  function relative(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return String(ms === undefined || ms === null ? "" : ms);
    const delta = Math.max(0, Date.now() - n);
    if (delta < 60000) return Math.floor(delta / 1000) + "s ago";
    if (delta < 3600000) return Math.floor(delta / 60000) + "m ago";
    if (delta < 86400000) return Math.floor(delta / 3600000) + "h ago";
    return Math.floor(delta / 86400000) + "d ago";
  }
  function timeText(value) {
    if (value === undefined || value === null || value === "") return "";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
  }
  // Connection and authentication state.
  function setConnection(label, cls) {
    const conn = document.getElementById("conn");
    conn.className = cls;
    conn.replaceChildren();
    text(conn, label);
  }
  function showView(name) {
    for (const view of views) {
      document.getElementById("view-" + view).className = view === name ? "view view-active" : "view";
    }
    for (const nav of ["overview", "runs", "diagnostics"]) {
      const button = document.getElementById("nav-" + nav);
      button.className = nav === name ? "active" : "";
      button.ariaCurrent = nav === name ? "page" : null;
    }
  }
  function table(parent, headings) {
    const wrap = el("div", "table-scroll", parent);
    wrap.tabIndex = 0;
    const tbl = el("table", "", wrap);
    const head = el("tr", "", el("thead", "", tbl));
    for (const label of headings) {
      const th = el("th", "", head);
      th.scope = "col";
      text(th, label);
    }
    return el("tbody", "", tbl);
  }
  function cell(row, value, className) {
    const td = el("td", className || "", row);
    text(td, value);
    return td;
  }
  function stat(parent, label, value, caption) {
    const tile = el("div", "stat", parent);
    const strong = el("strong", "", tile);
    text(strong, value);
    const name = el("span", "", tile);
    text(name, label);
    if (caption) {
      const small = el("div", "caption", tile);
      text(small, caption);
    }
  }
  function appendRunRow(body, run) {
    const row = el("tr", "", body);
    const runCell = cell(row, "");
    text(runCell, String(run.kind || "run") + " · " + String(run.jobId || run.runId || "").slice(0, 12));
    const status = cell(row, "");
    chip(status, run.state, stateChipClass(run.state));
    const executor = cell(row, "", "");
    const span = el("span", "truncate", executor);
    text(span, run.executorIdentity || "");
    cell(row, run.attempt);
    cell(row, typeof run.headSha === "string" && run.headSha ? run.headSha.slice(0, 7) : "");
    const failure = cell(row, run.failureReason || run.supersededByJobId || "");
    if (run.failureReason || run.supersededByJobId) failure.className = "failure";
    cell(row, relative(run.createdAtMs));
    cell(row, relative(run.updatedAtMs));
    const action = cell(row, "");
    if (run.runId) {
      const button = el("button", "", action);
      text(button, "View");
      button.addEventListener("click", () => loadRunDetail(run.runId));
    }
  }
  function renderRuns(parent, data) {
    parent.replaceChildren();
    const runs = data.runs;
    if (!Array.isArray(runs)) throw new Error("invalid runs");
    if (!runs.length) empty(parent, "No runs yet.");
    else {
      const body = table(parent, ["Run", "Status", "Executor", "Attempt", "Head", "Failure", "Age", "Updated", ""]);
      for (const run of runs) {
        if (!run || typeof run !== "object") continue;
        appendRunRow(body, run);
      }
    }
  }
  // Overview and recent-failure rendering.
  function renderOverview(data) {
    const parent = document.getElementById("status");
    parent.replaceChildren();
    const readiness = data.readiness;
    const queue = data.queue;
    const adoption = data.adoption;
    if (!readiness || !Array.isArray(readiness.components) || !queue || !queue.depthByState || !adoption || !Array.isArray(adoption.repositories)) throw new Error("invalid status");
    const ready = el("section", "readiness card-wide", parent);
    const verdict = readiness.components.length > 0 && readiness.components.every((item) => item && item.ok && !item.degraded);
    ready.className = verdict ? "readiness card-wide ready" : "readiness card-wide";
    const title = el("h2", "", ready);
    text(title, verdict ? "Controller ready" : "Controller readiness needs attention");
    for (const item of readiness.components) {
      if (!item) continue;
      const row = el("div", "list-row", ready);
      const name = el("strong", "", row);
      text(name, item.name);
      chip(row, item.ok && !item.degraded ? "ok" : "degraded", stateChipClass(item.ok && !item.degraded ? "ok" : "degraded"));
      const detail = el("span", "muted", row);
      text(detail, item.detail || "");
    }
    const queueCard = card(parent, "Queue", false);
    const stats = el("div", "stats", queueCard);
    const depths = queue.depthByState;
    stat(stats, "Active", Number(depths.starting || 0) + Number(depths.running || 0) + Number(depths.publishing || 0));
    stat(stats, "Queued", depths.queued || 0);
    stat(stats, "Failed", depths.failed || 0);
    stat(stats, "Superseded", depths.superseded || 0, queue.oldestAgeMs ? "Oldest: " + relative(Date.now() - Number(queue.oldestAgeMs)) : "");
    const workerCard = card(parent, "Workers", false);
    const workers = queue.activeWorkersByExecutor || {};
    const workerKeys = Object.keys(workers);
    if (!workerKeys.length) empty(workerCard, "No active workers.");
    for (const key of workerKeys) {
      if (!key) continue;
      const item = el("div", "list-row", workerCard);
      text(item, key + ": " + workers[key] + " active");
    }
    const adoptionCard = card(parent, "Adopted repositories", false);
    if (!adoption.repositories.length) empty(adoptionCard, "No adopted repositories.");
    for (const repo of adoption.repositories) {
      if (!repo) continue;
      const item = el("div", "list-row", adoptionCard);
      const left = el("span", "", item);
      text(left, String(repo.platform || "") + " · " + String(repo.repository || ""));
      chip(item, repo.enabled ? "enabled" : "disabled", stateChipClass(repo.enabled ? "ok" : "degraded"));
      if (repo.configFingerprint) {
        const cap = el("span", "caption", item);
        text(cap, repo.configFingerprint);
      }
    }
  }
  function disablePagination() {
    const previous = document.getElementById("runs-prev");
    const next = document.getElementById("runs-next");
    previous.disabled = cursorStack.length === 0;
    previous.className = previous.disabled ? "disabled" : "";
    next.disabled = true;
    next.className = "disabled";
    nextCursor = "";
  }
  // Runs and the in-memory pagination cursor stack.
  async function loadRuns(cursor) {
    const parent = document.getElementById("runs");
    loading(parent);
    const path = cursor ? BASE + "admin/runs?limit=50&cursor=" + encodeURIComponent(cursor) : BASE + "admin/runs?limit=50";
    const result = await apiJson(path);
    if (isStale(result)) return null;
    if (isDenied(result)) { handleSessionLost(deniedReason()); return null; }
    if (!result.ok || !result.parsed) {
      errorState(parent, result);
      disablePagination();
      document.getElementById("runs-page").replaceChildren();
      if (result.status === 0) setConnection("offline", "chip chip-failed");
      return null;
    }
    try {
      renderRuns(parent, result.parsed);
    } catch {
      errorState(parent, { status: 500, body: "Runs data could not be rendered." });
      disablePagination();
      document.getElementById("runs-page").replaceChildren();
      return null;
    }
    currentCursor = cursor || "";
    const next = result.parsed.nextCursor || "";
    const count = Array.isArray(result.parsed.runs) ? result.parsed.runs.length : 0;
    const page = document.getElementById("runs-page");
    page.replaceChildren();
    if (count) text(page, "runs " + (cursorStack.length * 50 + 1) + "–" + (cursorStack.length * 50 + count));
    document.getElementById("runs-prev").className = cursorStack.length ? "" : "disabled";
    document.getElementById("runs-next").className = next ? "" : "disabled";
    document.getElementById("runs-prev").disabled = !cursorStack.length;
    document.getElementById("runs-next").disabled = !next;
    nextCursor = next;
    return result.parsed;
  }
  function renderFailures(runs) {
    const parent = document.getElementById("overview-failures");
    parent.replaceChildren();
    const title = el("h2", "", parent);
    text(title, "Actionable failures");
    const failed = runs.filter((run) => run && typeof run === "object").filter((run) => run.state === "failed" || (run.state === "superseded" && (run.failureReason || run.supersededByJobId)));
    if (!failed.length) {
      empty(parent, "No recent failures.");
      return;
    }
    for (const run of failed) {
      const item = el("div", "list-row", parent);
      text(item, String(run.jobId || run.runId) + " · " + String(run.failureReason || run.supersededByJobId || ""));
    }
  }
  // #1911: the AGPL §13 corresponding-source offer — prominent at the top of
  // the overview and honest when unconfigured: a deployment never advertises
  // the upstream source in place of the version it deploys. The URL is
  // startup-validated (http/https, no credentials); the link is still only
  // built for an http(s) shape, and the value reaches the page as text.
  function renderSourceOffer(node, result) {
    node.replaceChildren();
    if (!result.ok) { errorState(node, result); return; }
    const parsed = result.parsed && typeof result.parsed === "object" ? result.parsed : null;
    const url = parsed && typeof parsed.sourceOfferUrl === "string" ? parsed.sourceOfferUrl : "";
    const title = el("h2", "", node);
    text(title, "Corresponding source (AGPL §13)");
    if (url === "") {
      const note = el("p", "muted", node);
      text(note, "No source offer configured. A modified deployment must offer remote users the corresponding source of the exact version it deploys; the upstream source is never advertised in its place. Configure the controller's source-offer URL to publish it.");
      return;
    }
    if (!/^https?:\\/\\//i.test(url)) {
      const plain = el("p", "muted", node);
      text(plain, url);
      return;
    }
    const link = el("a", "", node);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    text(link, url);
    const note = el("p", "muted", node);
    text(note, "The complete corresponding source of the exact version this deployment runs.");
  }
  async function loadAll() {
    // A data load is also the proof of identity: from the login card (or a
    // probe started before boot settled) it enters "authenticating", so boot
    // can never pull the screen back out from under it.
    if (uiState === "unauthenticated" || uiState === "restoring") setUiState("authenticating");
    // While identity is unproven, this batch IS the sign-in: only a 2xx
    // proves it. 5xx (an unconfigured server answers 503 before any credential
    // check) and network failures prove nothing; a proven session keeps its
    // shell through ordinary data errors.
    const proving = !authProven;
    setConnection("loading", "chip chip-pending");
    const statusNode = document.getElementById("status");
    loading(statusNode);
    const statusPromise = apiJson(BASE + "admin/status");
    const runsPromise = apiJson(BASE + "admin/runs?limit=50");
    const diagnosticsPromise = apiJson(BASE + "admin/diagnostics");
    const sourceOfferPromise = apiJson(BASE + "admin/source-offer");
    const results = await Promise.all([statusPromise, runsPromise, diagnosticsPromise, sourceOfferPromise]);
    const status = results[0];
    const runs = results[1];
    const diagnostics = results[2];
    const sourceOffer = results[3];
    if (isStale(status) || isStale(runs) || isStale(diagnostics) || isStale(sourceOffer)) return;
    if (isDenied(status) || isDenied(runs) || isDenied(diagnostics) || isDenied(sourceOffer)) { handleSessionLost(deniedReason()); return; }
    if (proving && !authProven) {
      if (status.ok || runs.ok || diagnostics.ok) authProven = true;
      else if (status.status === 0 && runs.status === 0 && diagnostics.status === 0) handleSessionLost("The controller could not be reached.");
      else handleSessionLost("The controller could not verify the sign-in. Try again.");
      if (!authProven) return;
    }
    enterAuthenticated();
    if (!status.ok || !status.parsed) errorState(statusNode, status);
    else {
      try {
        renderOverview(status.parsed);
      } catch {
        errorState(statusNode, { status: 500, body: "Status data could not be rendered." });
      }
    }
    try {
      renderRuns(document.getElementById("overview-runs"), { runs: runs.ok && runs.parsed && Array.isArray(runs.parsed.runs) ? runs.parsed.runs.slice(0, 8) : [] });
    } catch {
      errorState(document.getElementById("overview-runs"), { status: 500, body: "Recent runs could not be rendered." });
    }
    try {
      renderFailures(runs.ok && runs.parsed && Array.isArray(runs.parsed.runs) ? runs.parsed.runs : []);
    } catch {
      errorState(document.getElementById("overview-failures"), { status: 500, body: "Recent runs could not be rendered." });
    }
    if (runs.ok && runs.parsed) {
      try {
        renderRuns(document.getElementById("runs"), runs.parsed);
        const page = document.getElementById("runs-page");
        page.replaceChildren();
        if (runs.parsed.runs.length) text(page, "runs 1–" + runs.parsed.runs.length);
        currentCursor = "";
        cursorStack = [];
        document.getElementById("runs-prev").disabled = true;
        document.getElementById("runs-prev").className = "disabled";
        nextCursor = runs.parsed.nextCursor || "";
        document.getElementById("runs-next").disabled = !nextCursor;
        document.getElementById("runs-next").className = nextCursor ? "" : "disabled";
      } catch {
        errorState(document.getElementById("runs"), { status: 500, body: "Runs data could not be rendered." });
        disablePagination();
        document.getElementById("runs-page").replaceChildren();
      }
    } else {
      errorState(document.getElementById("runs"), runs);
      disablePagination();
      document.getElementById("runs-page").replaceChildren();
    }
    if (diagnostics.ok && diagnostics.parsed) {
      try {
        renderDiagnostics(document.getElementById("diagnostics"), diagnostics.parsed);
      } catch {
        errorState(document.getElementById("diagnostics"), { status: 500, body: "Diagnostics data could not be rendered." });
      }
    } else errorState(document.getElementById("diagnostics"), diagnostics);
    try {
      renderSourceOffer(document.getElementById("source-offer"), sourceOffer);
    } catch {
      errorState(document.getElementById("source-offer"), { status: 500, body: "The source offer could not be rendered." });
    }
    if (status.status === 0 || runs.status === 0 || diagnostics.status === 0) setConnection("offline", "chip chip-failed");
    else if (status.ok && runs.ok && diagnostics.ok) setConnection("connected", "chip chip-ok");
    else setConnection("error", "chip chip-failed");
  }
  // Run detail, lifecycle timeline, and confirm-gated danger zone.
  async function loadRunDetail(runId) {
    showView("run");
    const parent = document.getElementById("run-detail");
    loading(parent);
    const result = await apiJson(BASE + "admin/runs/" + encodeURIComponent(runId));
    if (isStale(result)) return;
    if (isDenied(result)) { handleSessionLost(deniedReason()); return; }
    if (!result.ok || !result.parsed) {
      errorState(parent, result);
      return;
    }
    try {
      renderRunDetail(parent, result.parsed);
    } catch {
      errorState(parent, { status: 500, body: "Run detail data could not be rendered." });
    }
  }
  function renderRunDetail(parent, run) {
    parent.replaceChildren();
    const top = el("div", "toolbar", parent);
    const back = el("button", "", top);
    text(back, "Back to runs");
    back.addEventListener("click", () => showView("runs"));
    const heading = el("h1", "", top);
    text(heading, "Run " + run.runId + " ");
    chip(heading, run.state, stateChipClass(run.state));
    const meta = card(parent, "Run metadata", true);
    const dl = el("dl", "definition", meta);
    const fields = [
      ["Job ID", run.jobId],
      ["Kind", run.kind],
      ["Attempt", run.attempt],
      ["Executor", run.executorIdentity],
      ["Head SHA", run.headSha],
      ["Created", timeText(run.createdAtMs)],
      ["Started", timeText(run.startedAtMs)],
      ["Updated", timeText(run.updatedAtMs)],
      ["Finished", timeText(run.finishedAtMs)]
    ];
    if (run.failureReason) fields.push(["Failure", run.failureReason]);
    if (run.supersededByJobId) fields.push(["Superseded by", run.supersededByJobId]);
    for (const field of fields) {
      const wrap = el("div", "", dl);
      const dt = el("dt", "", wrap);
      text(dt, field[0]);
      const dd = el("dd", "", wrap);
      text(dd, field[1]);
    }
    const timeline = card(parent, "Lifecycle", true);
    const steps = ["queued", "starting", "running", "publishing", "completed"];
    const terminal = ["failed", "cancelled", "superseded"];
    const at = steps.indexOf(run.state);
    const end = at >= 0 ? at : 3;
    const list = el("div", "steps", timeline);
    for (let i = 0; i <= end; i++) {
      const step = el("span", run.state === steps[i] ? "current" : "", list);
      text(step, steps[i]);
    }
    if (terminal.includes(run.state)) {
      const step = el("span", "current", list);
      text(step, run.state);
      const stamp = run.finishedAtMs;
      if (stamp) {
        const caption = el("span", "caption", timeline);
        text(caption, timeText(stamp));
      }
    }
    const usage = card(parent, "Usage", true);
    if (!Array.isArray(run.usage) || !run.usage.length) empty(usage, "No usage recorded.");
    else {
      const body = table(usage, ["Role", "Requests", "Tokens", "Cost micros", "Provenance"]);
      for (const item of run.usage) {
        const usageRow = el("tr", "", body);
        cell(usageRow, item.role);
        cell(usageRow, item.requestCount);
        cell(usageRow, item.tokens);
        cell(usageRow, item.costMicros);
        cell(usageRow, item.costProvenance);
      }
    }
    const publication = card(parent, "Publication", false);
    const pub = run.publication || {};
    const row = el("div", "list-row", publication);
    chip(row, pub.state || "none", stateChipClass(["pending", "published", "failed", "none"].includes(pub.state) ? pub.state : "none"));
    text(row, "Attempt " + (pub.attempt === undefined ? "" : pub.attempt) + " · " + (pub.lastOutcome || ""));
    const terminalRun = ["completed", "failed", "cancelled", "superseded"].includes(run.state);
    if (!terminalRun) {
      const danger = card(parent, "Danger zone", true);
      danger.className = "card danger-zone card-wide";
      const feedback = el("div", "feedback muted", danger);
      const cancel = el("button", "danger", danger);
      text(cancel, "Cancel run");
      cancel.addEventListener("click", async () => {
        if (!confirm("Cancel run " + run.runId + "?")) return;
        // Only a proven session mutates: a handler fired while the shell is
        // hidden (restoring, authenticating, or after loss) stops here.
        if (uiState !== "authenticated") return;
        const outcome = await apiJson(BASE + "admin/runs/" + encodeURIComponent(run.runId) + "/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        if (isStale(outcome)) return;
        if (isDenied(outcome)) { handleSessionLost(deniedReason()); return; }
        feedback.replaceChildren();
        if (outcome.ok) {
          // 202: the cancellation is REGISTERED, but the publication was
          // already in flight — the terminal state belongs to the
          // publication, so the run may still end published. The
          // controller's own reason reaches the operator.
          if (outcome.status === 202) {
            setFeedback(feedback, "Cancellation registered; the outcome is undetermined.", refusalDetail(outcome, "The publication is already in flight."));
            return;
          }
          setFeedback(feedback, "Cancellation accepted.", "The controller applied the cancellation.");
          return;
        }
        const failure = mutationFailure(outcome.status, { invalid: "The request was invalid.", refused: "Cancellation was refused.", unknown: "Cancellation was not accepted." });
        const box = el("div", "error-state", feedback);
        const h = el("strong", "", box);
        text(h, failure.headline);
        const detail = el("span", "muted", box);
        text(detail, refusalDetail(outcome, failure.fallback));
      });
    }
  }
  async function loadDiagnostics() {
    const parent = document.getElementById("diagnostics");
    loading(parent);
    const result = await apiJson(BASE + "admin/diagnostics");
    if (isStale(result)) return;
    if (isDenied(result)) { handleSessionLost(deniedReason()); return; }
    if (!result.ok || !result.parsed) {
      errorState(parent, result);
      if (result.status === 0) setConnection("offline", "chip chip-failed");
      return;
    }
    try {
      renderDiagnostics(parent, result.parsed);
    } catch {
      errorState(parent, { status: 500, body: "Diagnostics data could not be rendered." });
    }
  }
  // Diagnostics severity is reduced to fixed labels and whitelisted classes.
  function renderDiagnostics(parent, data) {
    if (!data || typeof data !== "object") throw new Error("invalid diagnostics");
    parent.replaceChildren();
    const entries = Object.entries(data);
    if (!entries.length) {
      empty(parent, "No diagnostics available.");
      return;
    }
    for (const entry of entries) {
      const row = el("div", "list-row", parent);
      const severityClass = severity(entry[1]);
      const severityLabel = severityClass === "chip chip-error" ? "error" : severityClass === "chip chip-warn" ? "warning" : "info";
      chip(row, severityLabel, severityClass);
      const key = el("strong", "", row);
      text(key, entry[0]);
      const details = el("details", "", row);
      const summary = el("summary", "", details);
      text(summary, "Technical detail");
      const value = el("span", "muted", details);
      text(value, entry[1]);
    }
  }
  // Overview, run, and diagnostics view switching.
  function setFeedback(node, headline, detail) {
    node.replaceChildren();
    const strong = el("strong", "", node);
    text(strong, headline);
    if (detail) {
      const small = el("span", "muted", node);
      text(small, detail);
    }
  }
  disablePagination();
  setUiState("restoring");
  void boot();
  document.getElementById("nav-overview").addEventListener("click", () => showView("overview"));
  document.getElementById("nav-runs").addEventListener("click", () => showView("runs"));
  document.getElementById("nav-diagnostics").addEventListener("click", () => {
    showView("diagnostics");
    loadDiagnostics();
  });
  document.getElementById("runs-refresh").addEventListener("click", () => {
    cursorStack = [];
    loadRuns("");
  });
  document.getElementById("runs-prev").addEventListener("click", async () => {
    if (cursorStack.length) {
      const cursor = cursorStack.pop();
      try {
        await loadRuns(cursor);
      } catch {
        const parent = document.getElementById("runs");
        errorState(parent, { status: 500, body: "Runs data could not be rendered." });
        disablePagination();
      }
    }
  });
  document.getElementById("runs-next").addEventListener("click", async () => {
    if (nextCursor) {
      cursorStack.push(currentCursor);
      try {
        await loadRuns(nextCursor);
      } catch {
        const parent = document.getElementById("runs");
        errorState(parent, { status: 500, body: "Runs data could not be rendered." });
        disablePagination();
      }
    }
  });
  // #1977: theming is the shared Misospace UI controller (design/theme.js,
  // served at /dashboard/theme.js and loaded before first paint): it owns
  // the ms-dark class and the stored preference. The buttons cycle the
  // preference system -> dark -> light -> system and mirror it in their
  // text. Only the theme preference is stored — never a credential.
  const THEME_CYCLE = ["system", "dark", "light"];
  const THEME_BUTTON_IDS = ["theme", "theme-login"];
  function renderThemeButtons() {
    if (!window.msTheme) return;
    for (const id of THEME_BUTTON_IDS) {
      const button = document.getElementById(id);
      button.replaceChildren();
      text(button, "Theme: " + window.msTheme.getPreference());
    }
  }
  for (const id of THEME_BUTTON_IDS) {
    document.getElementById(id).addEventListener("click", () => {
      if (!window.msTheme) return;
      const next = THEME_CYCLE[(THEME_CYCLE.indexOf(window.msTheme.getPreference()) + 1) % THEME_CYCLE.length];
      window.msTheme.set(next);
      renderThemeButtons();
    });
  }
  renderThemeButtons();
  document.getElementById("rereview").addEventListener("click", async () => {
    const message = document.getElementById("rereview-msg");
    const prKey = (document.getElementById("rereview-key").value || "").trim();
    const reason = (document.getElementById("rereview-reason").value || "").trim();
    // The client's own gate: an invalid key never reaches the controller,
    // and the operator learns WHICH field was wrong without a round trip.
    // The reason is optional (#1774): a blank one is sent as "".
    if (!PR_KEY_PATTERN.test(prKey)) {
      setFeedback(message, "Rereview was not requested.", "The PR key must look like " + PR_KEY_EXAMPLE + ".");
      return;
    }
    if (!confirm("Force a rereview of " + prKey + "?")) return;
    // Only a proven session mutates: a handler fired while the shell is
    // hidden (restoring, authenticating, or after loss) stops here.
    if (uiState !== "authenticated") return;
    const outcome = await apiJson(BASE + "admin/rereview", { method: "POST", headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ prKey, reason }) });
    if (isStale(outcome)) return;
    if (isDenied(outcome)) { handleSessionLost(deniedReason()); return; }
    if (outcome.ok) {
      const parsed = outcome.parsed;
      const jobId = parsed && typeof parsed === "object" && typeof parsed.jobId === "string" ? parsed.jobId : "";
      setFeedback(message, "Rereview accepted.", jobId === "" ? "The controller accepted the request." : "Job " + jobId + ".");
      return;
    }
    const failure = mutationFailure(outcome.status, { invalid: "Rereview was not requested.", refused: "Rereview was refused.", unknown: "Rereview was not accepted." });
    setFeedback(message, failure.headline, refusalDetail(outcome, failure.fallback));
  });`;
function serveDashboard(pathname: string): DashboardResponse | null {
  // #1768: the dashboard is ALSO the native answer at the bare root — a
  // Gateway HTTPRoute that sends `/` to the admin listener (no URLRewrite)
  // gets the shell directly with 200, never a redirect. The match is EXACT:
  // `/` swallows nothing else, so `/metrics`, `/healthz`, `/admin/*`, and
  // every unknown path keep their own treatment. `/dashboard` stays as the
  // compatibility spelling (and the shell's own asset prefix).
  if (pathname === "/" || pathname === "/dashboard") return { status: 200, body: DASHBOARD_HTML, contentType: "text/html; charset=utf-8", headers: DASHBOARD_HEADERS };
  if (pathname === "/dashboard/app.js") return { status: 200, body: DASHBOARD_JS, contentType: "text/javascript; charset=utf-8", headers: DASHBOARD_HEADERS };
  // #1977: the shared Misospace UI theme controller, vendored at v0.1.0.
  if (pathname === "/dashboard/theme.js") return { status: 200, body: MISOSPACE_UI_THEME_JS, contentType: "text/javascript; charset=utf-8", headers: DASHBOARD_HEADERS };
  return null;
}
export {
  DASHBOARD_HTML,
  DASHBOARD_JS,
  MISOSPACE_UI_TOKENS_CSS,
  MISOSPACE_UI_PRIMITIVES_CSS,
  MISOSPACE_UI_THEME_JS,
  STYLE_HASH,
  THEME_JS_HASH,
  serveDashboard
};
export { MISOSPACE_UI_MANIFEST, verifyVendoredMisospaceUi } from "./misospace-ui-integrity.js";
