# ViewportWitness ready-to-run client

Published client **0.4.0** adds specific safe doctor input diagnostics. We recommend Node.js
22.13.0 or newer for the setup guide. The release tag is `client-v0.4.0` and asset is
`viewport-witness-client-0.4.0.tgz`; earlier assets remain unchanged.

Published [client 0.4.0](https://github.com/Baffles78/viewport-witness/releases/tag/client-v0.4.0) includes read-only `doctor` and secure Windows `setup`.
See the [setup guide](../docs/CLIENT-SETUP.md) for commands and limits. Earlier assets remain unchanged.

The standalone package declares Node.js 22.12.0 or newer and needs npm. The 0.2.0 update removed
the Coinbase SDK and affected Zod 3 dependency. The older client-v0.1.0 archive is preserved
unchanged. Each new publication requires a fresh version, tag and asset; never overwrite a release.

The published client needs no checkout, TypeScript build or local browser installation.
This package calls the hosted service; it does not run a server or browser worker.

Preview one public HTTPS page without loading a wallet or paying:

```sh
npx --yes --package=https://github.com/Baffles78/viewport-witness/releases/download/client-v0.4.0/viewport-witness-client-0.4.0.tgz -- viewport-witness --url https://example.com --run-id my-deployment-001 --output out/my-deployment-001 --network base --wallet cdp
```

The versioned GitHub release tarball is the distribution. It is not an npm registry listing.
For repeated use, install that same tarball with `npm install --global <tarball-URL>` and
run `viewport-witness` with the same arguments. Runtime dependencies are locked by the
included npm shrinkwrap. No install/build scripts are included in this client package.

A complete three-viewport report is $0.08 USDC; the preview shows current terms but no report.
Only public HTTPS pages are supported. Review price, network, token and recipient and grant
explicit spending authority before adding `--recipient APPROVED_RECIPIENT --execute` to the
same command. Do not substitute the displayed recipient for independent approval.
`--wallet cdp` reuses an existing CDP Base account; configure CDP_API_KEY_ID,
CDP_API_KEY_SECRET, CDP_WALLET_SECRET and VW_PAYER_ADDRESS locally. Never paste credentials
into commands, this service, feedback or reports. Account creation/funding is not provided.
An existing custom connector can use `--wallet-module /absolute/path/to/connector.mjs`.
The CDP connector completed a controlled $0.08 native-USDC purchase on Base, a three-viewport
report and unpaid recovery. See [funded proof and limits](https://github.com/Baffles78/viewport-witness/blob/main/docs/CDP-FUNDED-PROOF-20261122.md).

Retrieve an already accepted job without a wallet or a permitted new payment:

```sh
npx --yes --package=https://github.com/Baffles78/viewport-witness/releases/download/client-v0.4.0/viewport-witness-client-0.4.0.tgz -- viewport-witness --resume --output out/my-deployment-001
```

Keep the output/checkpoint for recovery. Uncertain payment attempts require reconciliation;
never change a checkpoint/run ID to bypass that stop. Review saved report evidence before
sharing; API reports expire after seven days by default.

A random local `quickstart-usage.json` links setup and purchase measurement. The service
stores its hash, not the raw ID. Set `VW_DISABLE_USAGE_TRACKING=1` to omit it. Operator tests
must set `VW_USAGE_SOURCE=test-client` before preview and execution. See
[privacy](https://qa.honeygate.app/privacy) and the
[full quickstart](https://qa.honeygate.app/quickstart).

## Next deployment

Eligible reports provide nextComparison: a preview-only command with an unexpired baseline ID.
Use --baseline-job-id BASELINE_UUID with your public --url and a new run ID/output. The default
comparison ceiling is 0.12 USDC. Inspect the quote and obtain fresh spending approval before
--execute with the existing connector. Preserve checkpoints and reconcile uncertain payments.
Optional --journey UUID links a server-issued quickstart to this run; set
VW_DISABLE_USAGE_TRACKING=1 to omit it. IDs never authorize access or spending.
