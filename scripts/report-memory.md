# Local retained memory check

Validated baseline 92299aab7c2eff1d04f52c201f58ecbc01bbdc2a

From /agents open Inspect free sample report in a new tab, decode all three bundled screenshots, sample the open report and close it. Index 0 is the surviving overview. openReports records separate pre-close measurements. No claim about disposed renderer processes, worker scans, payments or report API. Control also leaves a tab open every third cycle.

From the project root run `node scripts/report-memory.mjs` with an existing Playwright 1.63.0 and Chromium. For a separate installation set MEMORY_PLAYWRIGHT to its absolute playwright package directory.

Run this optional diagnostic when changing agents.html or the bundled samples/example report.

Add --soak for an optional separate 60-cycle run or --control for a deliberate retention failure in a disposable browser. The control retains a node, listener and array every cycle. Verify the failures list, not just exit 1. Never point this at live data. No release job or status change.

Ignore six warmups. Compare four window medians after forced GC, using 12 measured cycles by default. All three increases must exceed pooled median absolute deviation within windows. Heap includes browser automation caches. Compare median increments against their median absolute deviation overall and in each half, using single cycles or five-cycle medians for soak. Rising heap below this test is listed in watch. Inspect watch and repeat with --soak, since sparse or irregular leaks can escape this heuristic. No absolute memory cap.

Exit 1 indicates a failed action, control or growth signal. Inspect raw samples, errors and the failing page index. Reproduce with the same revision, browser and viewport. Compare counters at matching points. A signal does not identify the cause. A flat run cannot rule out native, GPU or process leaks.
