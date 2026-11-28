# Browser coverage and error attribution

Issue: [#95](https://github.com/Baffles78/viewport-witness/issues/95).

The browser previously aborted requests after its 100-request limit without recording that restriction. An uncaught JavaScript exception also set the renderer-crash flag. Together these could produce target-repair advice from evidence affected by the scanner itself.

Each new viewport result records `scanCoverage` and `javascriptErrorCount`. `pageCrash` now means an actual Playwright renderer `crash` event. Restrictions preserve bounded raw observations, make the overall check inconclusive, and replace repair advice for affected viewports with coverage-review guidance. Assertions become unavailable. Repair verification cannot claim a fix from restricted observations or changed/unknown final rendered origins. Briefs expose only final HTTPS origins, with redirect context.

The existing request, response, redirect, URL-policy and worker limits remain enforced. Retained reports without the new fields remain readable; saturated legacy request/response counters are treated conservatively. Legacy crash flags cannot establish crash repair because they also represented script exceptions.

## Verification

- The original three browser reproductions failed before implementation and pass afterward: more than 100 public-origin requests, an uncaught script exception, and a private-address subrequest.
- Six additional regression cases cover explicit/legacy restrictions, assertions, final-origin changes, ambiguous legacy crashes, genuine HTTP errors, actual crash events, and response-ceiling enforcement.
- Full local validation: 735 unit/integration tests passed; 35 browser tests passed and two were skipped; TypeScript build/type checking, lint, and file-size checks passed.
- CI caught the shared coverage helper entering the client package through a worker path. It now lives in the shared report layer; the client archive must continue to exclude browser worker modules. No client version is published by this application change.
- An unpaid local worker rehearsal against the real public quickstart URL preserved its redirect to GitHub. All three viewports hit the unchanged request ceiling. The corrected brief was inconclusive with incomplete evidence, retained scanner-blocked requests, and no target-repair advice. Script exceptions were counted without claiming renderer crashes. This is operator quality evidence, not customer demand or a funded delivery test.

The Peer Review plugin was unavailable during preparation. Exact-source independent review and the coordinator release gate remain required before public deployment. This note does not establish a deployed release.
