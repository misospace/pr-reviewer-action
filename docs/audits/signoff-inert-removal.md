# Signoff inert-removal audit

Status: in progress (written early, filled as the removal proceeds).

Scope: configuration and code that the Signoff cutover left inert. Every
removal names the live consumer that was checked first. A piece stays when a
live consumer exists.

## Method

For every contract input id in `contracts/action-v3.yml` (inputs section
only), the trace computed the SCREAMING_SNAKE stage-env name (mechanical
projection in `src/run/env.ts` `stageEnvFromConfig`) and the camelCase
`RuntimeConfig` field name, then searched `src/` outside `src/config/` for
all three forms (env name, `.field` access, bare identifier, and
`INPUT_<id>`). Hits in comments or in code paths the cutover deleted are
noted per input below.

## Inputs removed

(to fill)

## Inputs kept, with the live consumer

(to fill)

## Files deleted

(to fill)

## Code changes

(to fill)

## Docs updated here

(to fill)

## Passages left for the coordinator

(to fill)

## Regeneration needed

`action.yml`, `docs/inputs.md`, and `.v3-generated/*` are generated assets.
They are not hand-edited here. Regenerate them from the updated contract
before the next build.