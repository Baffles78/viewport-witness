# MCP Installation and Discovery Guide

For your first deployed-page check, start with the [quickstart](QUICKSTART.md): see a sample,
preview a budget without a wallet, then authorize execution through your existing connector.

ViewportWitness exposes a [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) endpoint at the following address:

```
https://qa.honeygate.app/mcp
```

Transport: **Streamable HTTP** (stateless JSON-RPC over HTTP POST).

---

## Connecting vs paying

**Connecting** means pointing an MCP-capable client at the endpoint URL. Any MCP client that supports streamable-http transport can connect and call `tools/list` to discover what tools are available.

**Paying** for a tool call requires a separate capability: an x402-aware client that can sign a crypto payment and attach it to the tool call via the standard x402 MCP `_meta` payment exchange. Standard AI assistants (ChatGPT, Claude, Cursor, Codex, VS Code, etc.) can connect and discover the tools, but **cannot automatically sign x402 payments**. You need an x402-enabled client or script to actually run paid tools.

---

## Available tools

| Tool               | Cost        | Read-only?                            |
| ------------------ | ----------- | ------------------------------------- |
| `check_page`       | $0.08 USDC  | No (enqueues a paid job)              |
| `verify_page`      | $0.10 USDC  | No (enqueues a paid job)              |
| `compare_page`     | $0.12 USDC  | No (enqueues a paid job)              |
| `extract_page`     | $0.005 USDC | No (creates a paid extraction report) |
| `web_release_gate` | $0.05 USDC  | No (creates a paid security report)   |
| `get_report`       | Free        | Yes                                   |

Payment is via x402 on Base (or Solana if advertised). See `GET https://qa.honeygate.app/.well-known/x402` for current payment options and rail details.

Paid tools inspect the target website without modifying it. Paid calls verify an authorized USDC payment first and settle it only if the check completes and its report is stored; a failed check is not charged, and neither is a completed check that reached no conclusion (an `INCONCLUSIVE` browser-check result (its overall verdict is undetermined, even when one viewport showed a problem); that report is delivered free). A definite answer is charged when its payment settles: `PASS`, `FAIL`, and a `web_release_gate` scan that confirmed any finding, including one with `INCONCLUSIVE` status (medium or low findings only). The service sends the payment for settlement if it can before the settlement deadline; if it cannot, nothing is charged, and if settlement cannot be confirmed the job stays unresolved and the report is held (do not pay again). Settlement reduces the payer's balance and cannot be undone by these tools; `compare_page` also leaves the existing baseline report unchanged.

The paid tools retain `readOnlyHint: false` and `destructiveHint: true` to warn clients about that irreversible payment effect, not website deletion or modification. These annotations are hints, not payment authorization: the x402 payment exchange still requires a valid client-authorized payment. Test mode does not settle a payment. `get_report` remains free and read-only.

---

## ChatGPT

1. Enable Developer mode under **Settings > Security and login**.
2. Open **ChatGPT Plugins**, select the plus button, and create a connection.
3. Enter `https://qa.honeygate.app/mcp` as the public MCP server URL.
4. Review the six discovered tools before enabling the connection in a chat.

Discovery works without payment. Paid calls still require an x402-capable payment path.

## Claude

In Claude or Claude Desktop, add a custom connector under **Settings > Connectors** and use:

```
https://qa.honeygate.app/mcp
```

For Claude Code:

```bash
claude mcp add --transport http --scope user viewport-witness https://qa.honeygate.app/mcp
```

## Codex

```bash
codex mcp add viewport-witness --url https://qa.honeygate.app/mcp
```

## Cursor

Add this to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "viewport-witness": {
      "url": "https://qa.honeygate.app/mcp"
    }
  }
}
```

## VS Code

Add this to `.vscode/mcp.json`:

```json
{
  "servers": {
    "viewport-witness": {
      "type": "http",
      "url": "https://qa.honeygate.app/mcp"
    }
  }
}
```

After connecting, call `tools/list` (or the equivalent discovery command) to see the six tools and their input schemas.

---

## Using paid tools

To call `check_page`, `verify_page`, or `compare_page`, your client must send a valid x402 payment in `_meta`. The flow is:

1. Client calls `tools/list` — discovers the tool and that it is paid.
2. Client sends a tool call without payment — server returns a 402 challenge with payment requirements (network, payTo address, amount).
3. Client signs a payment transaction using a funded wallet and resends the tool call with the payment in `_meta[x402]`.
4. Server verifies the payment (nothing is charged yet) and enqueues the browser job.
5. Server returns `{ id, status: "queued", pollUrl, paymentOutcome: "authorized" }`.
6. The check runs. Only if it completes with a definite answer, its report is stored and verified, and the service can send the payment for settlement before the settlement deadline is the payment settled; the report is released once settlement is confirmed. A failed check is never charged. A check that completes without reaching a conclusion (an `INCONCLUSIVE` browser-check result (its overall verdict is undetermined, even when one viewport showed a problem)) is not charged either: its payment is released uncollected and the report is delivered free. A `web_release_gate` scan with `INCONCLUSIVE` status because it confirmed medium or low findings is a definite answer and is charged when its payment settles (if settlement cannot be confirmed the job stays unresolved with `paymentOutcome: "unresolved"` and the report is held; do not pay again).
7. Client polls `get_report` with the job ID until `jobStatus` is `"complete"`. The completed report's `status` is `PASS`, `FAIL`, or `INCONCLUSIVE`. While the payment settles, `paymentOutcome` is `settling`. A report that reached no conclusion arrives with `paymentOutcome: "not_charged"` and a `paymentDetail` saying you were not charged; keep the job ID: `get_report` with it returns the same free report. Repeating the submission with the original signed payment returns the same job, not a new one. A job `status` of `failed` with `nextAction: "stop"` is terminal; only an explicit `paymentOutcome: "not_charged"` proves you were not charged (a failed job without that field, for example one charged up front by an older service version, is not proof: do not pay again until you have confirmed it); with `paymentOutcome: "releasing"` keep polling briefly. `retryable` means the worker will retry.

An x402-aware SDK is required for steps 2–4. See [x402.org](https://x402.org) for client libraries.

---

## Self-hosted (test mode)

A local instance started with `PAYMENT_MODE=test` (the default) runs without payment:

```bash
npm install
npx playwright install chromium
npm run dev
```

Configure your MCP client to use `http://localhost:3000/mcp` instead. In test mode all tools run without x402 payment and results are labeled `paymentMode: "test"` — these do not represent real payment settlements.

---

## Registry entry

The official MCP Registry manifest is `server.json` at the repository root and uses the verified GitHub namespace `io.github.Baffles78/viewport-witness`. Check the registry itself for current publication status; a prepared manifest or workflow run is not evidence that publication has completed.

---

## Privacy and terms

- Privacy policy: `GET https://qa.honeygate.app/privacy`
- Terms of service: `GET https://qa.honeygate.app/terms`
