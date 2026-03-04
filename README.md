# Claude Desktop → AWS Bedrock Proxy

> Intercept Claude Desktop's API calls and route them to AWS Bedrock, for use on corporate networks that block `api.anthropic.com`.

## Status: Partially Working

The core API interception **works**. The web UI authentication through the proxy has a remaining issue. See [Current State](#current-state) below.

---

## How It Works (Reverse Engineering Notes)

### Claude Desktop Architecture

Claude Desktop (version 1.1.4498, Electron app) has two distinct network layers:

1. **Electron main process** — uses the bundled Anthropic SDK (`@anthropic-ai/sdk`) for features like Cowork/computer-use, PR generation, and other agentic tasks. This uses Node.js's native `fetch`.

2. **Electron renderer (web view)** — loads `https://claude.ai` in a `WebContentsView`. The claude.ai web app handles chat UI and makes its own API calls through `electron.net.fetch` (Chromium-based).

### Key Discovery: `customDeploymentUrl`

Deep in the minified ASAR (`app.asar`, 13MB, SHA256-integrity-checked) we found an enterprise/MDM config mechanism:

```js
// From /tmp/claude-asar/.vite/build/index.js (extracted):

function bQe() {
  const e = vc().customDeploymentUrl || "" || void 0;
  if (e) {
    try { new URL(e) } catch { return; }
    bI = e.replace(/\/+$/, "");
    globalThis.isUsingCustomGovDeployment = true;
    // "custom deployment enabled, base URL: ..."
  }
}

function Rr() {
  const r = "https://claude.ai";
  return bI || (t.buildType === "dev" && process.env.CLAUDE_AI_URL) || r;
}

function rT(t) {
  if (!vE()) return t;  // vE() = !!globalThis.isUsingCustomGovDeployment
  const e = Rr();
  return { ...t, apiHost: e, domain: `.${new URL(e).hostname}`, redirectUri: `${e}/oauth/code/callback` };
}
```

`vc()` reads from **macOS MDM preferences** (NOT `claude_desktop_config.json`):

```js
function vZe() {
  const plistPath = path.join(homedir(), "Library", "Preferences", "com.anthropic.Claude.plist");
  const a = readCfPrefValue(plistPath, "customDeploymentUrl");
  if (a !== null) config.customDeploymentUrl = a;
  return config;
}
```

### Setting the Override

```bash
defaults write com.anthropic.Claude customDeploymentUrl "http://localhost:3001"
```

This writes to `~/Library/Preferences/com.anthropic.Claude.plist` and is read at startup.

**Effect**: All main process network calls — including `POST /v1/messages` from the Anthropic SDK — are redirected to `http://localhost:3001`.

### What DOESN'T Work: ANTHROPIC_BASE_URL

The Anthropic SDK reads `ANTHROPIC_BASE_URL` as a DEFAULT parameter:
```js
class Anthropic {
  constructor({ baseURL: e = process.env.ANTHROPIC_BASE_URL, ... } = {}) {
```

But the app instantiates it with an explicit value:
```js
new Anthropic({ authToken: token, baseURL: config.apiHost, ... })
```

So the env var is ignored. `customDeploymentUrl` is the only clean override.

### What DOESN'T Work: ASAR Modification

The `Info.plist` contains:
```xml
<key>ElectronAsarIntegrity</key>
<dict>
  <key>Resources/app.asar</key>
  <dict>
    <key>hash</key>
    <string>8bea9e617cec7d98a1588b5e781b30da6f970e5e2f1de8790909257a3e2baa5c</string>
    <key>algorithm</key>
    <string>SHA256</string>
  </dict>
</dict>
```

Electron validates the ASAR hash on startup. Modifying the ASAR or the plist (which is code-signed) will break the app.

### Traffic We Intercept

When `customDeploymentUrl = "http://localhost:3001"` is set, the following hit our proxy on startup:

```
GET  /                              → web view initial load
GET  /api/desktop/features          → main process: feature flags
GET  /api/bootstrap                 → main process: account/session info
POST /api/event_logging/batch       → telemetry
```

And during inference:
```
POST /v1/messages                   → Anthropic SDK (main process)
```

### Side Effect: Web View URL

`customDeploymentUrl` affects **both** the API host AND the web view URL (both use `Rr()`). So the web view also tries to load from `http://localhost:3001` instead of `https://claude.ai`. This breaks the chat UI unless our proxy properly serves the claude.ai web app.

### Session Cookie Issue

The web view's session cookies (`.sessionKey`, `cf_clearance`, etc.) are stored in Electron's Chromium session for the `.claude.ai` domain — not for `localhost`. So cookies aren't forwarded automatically.

Chromium encrypts cookies on macOS using PBKDF2 of a password stored in the keychain:

```bash
# Get the encryption password
security find-generic-password -s 'Claude Safe Storage' -a 'Claude Key' -w
```

```js
// Decrypt cookies
const key = crypto.pbkdf2Sync(keychainPassword, 'saltysalt', 1003, 16, 'sha1');
// v10-prefixed AES-128-CBC with IV = Buffer.alloc(16, ' ')
const decrypted = aes128cbc(key, iv, encryptedValue.slice(3));
```

**Note**: There's a first-block corruption issue (first 16 bytes of decrypted output are garbage due to IV mismatch or format difference). The actual cookie value starts after the first AES block. The `sessionKey` value starts with `sk-ant-sid01-...`.

**Remaining problem**: Even with cookies forwarded, Cloudflare protection on `claude.ai` blocks proxy-originated requests (returns challenge pages instead of content).

---

## Architecture

```
Claude Desktop
├── Main Process (Node.js)
│   ├── Anthropic SDK → http://localhost:3001/v1/messages  ← WE INTERCEPT THIS
│   ├── net.fetch → http://localhost:3001/api/bootstrap    ← proxy to claude.ai
│   └── net.fetch → http://localhost:3001/api/...          ← proxy to claude.ai
│
└── Renderer (WebContentsView)
    └── Loads http://localhost:3001/  ← BROKEN (Cloudflare blocks proxy)
        (normally loads https://claude.ai)
```

```
Our Proxy (localhost:3001)
├── POST /v1/messages → AWS Bedrock ConverseStream/Converse
└── Everything else   → https://claude.ai (transparent proxy)
```

---

## Current State

| Feature | Status | Notes |
|---------|--------|-------|
| Main process API interception | ✅ Working | `customDeploymentUrl` plist key routes calls to proxy |
| Bedrock translation layer | ✅ Working | Streaming + non-streaming, tool use |
| AWS credentials needed | ⚠️ Config required | `aws configure` or `AWS_*` env vars |
| Web view UI | ❌ Broken | Cloudflare blocks transparent proxy; cookie forwarding incomplete |
| Cowork/computer-use | 🔶 Likely works | Uses main process SDK (untested — blocked by web UI issue) |

---

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure the MDM override

```bash
defaults write com.anthropic.Claude customDeploymentUrl "http://localhost:3001"
```

To revert:
```bash
defaults delete com.anthropic.Claude customDeploymentUrl
```

### 3. Configure AWS credentials

```bash
aws configure
# or
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
export AWS_SESSION_TOKEN=...   # if using temporary credentials
```

Make sure you have access to Bedrock and the Claude models. Test:
```bash
aws bedrock list-foundation-models --region us-east-1 --query 'modelSummaries[?contains(modelId,`claude`)].modelId'
```

### 4. Run the proxy

```bash
AWS_REGION=us-east-1 node proxy.js
```

### 5. Launch Claude Desktop

Fully quit Claude Desktop first (it reads the plist at startup):
```bash
pkill -9 -f Claude
open -a Claude
```

---

## Model Mapping

The proxy maps Anthropic model IDs to Bedrock model IDs:

| Anthropic | Bedrock |
|-----------|---------|
| `claude-opus-4-20250514` | `us.anthropic.claude-opus-4-20250514-v1:0` |
| `claude-sonnet-4-5-20250929` | `us.anthropic.claude-sonnet-4-5-20250929-v1:0` |
| `claude-haiku-4-5-20251001` | `us.anthropic.claude-haiku-4-5-20251001-v1:0` |
| `claude-3-7-sonnet-20250219` | `us.anthropic.claude-3-7-sonnet-20250219-v1:0` |
| `claude-3-5-sonnet-20241022` | `us.anthropic.claude-3-5-sonnet-20241022-v2:0` |

Override the default fallback model:
```bash
BEDROCK_MODEL=us.anthropic.claude-opus-4-20250514-v1:0 node proxy.js
```

---

## What Needs Fixing

### Web View UI

The main open problem. Options:

1. **Serve a minimal local UI** instead of proxying claude.ai — build a lightweight chat interface that talks to our Bedrock proxy. Sidesteps Cloudflare entirely.

2. **Fix cookie forwarding** — decrypt session cookies properly and rewrite `Set-Cookie` domain headers so the Electron session stays authenticated.

3. **Use `--proxy-server` Electron flag** — launch with `open -a Claude --args --proxy-server=http://localhost:8080` and run mitmproxy for the renderer layer. Main process SDK calls still need `customDeploymentUrl`.

4. **Two-layer approach** — keep the web view connecting to real `claude.ai` (chat works through claude.ai's backend), only intercept main process SDK calls via `customDeploymentUrl`. This requires finding a way to NOT have `customDeploymentUrl` affect the web view URL.

---

## Files

- `proxy.js` — main proxy server (Bedrock translation + transparent claude.ai passthrough)
- `server.js` — minimal logging server used during initial investigation

---

## Investigation Notes

### How We Found This

```bash
# Extract the ASAR
npx asar extract /Applications/Claude.app/Contents/Resources/app.asar /tmp/claude-asar

# Key files
/tmp/claude-asar/.vite/build/index.js  # main process, ~4MB minified
/tmp/claude-asar/.vite/build/mainView.js
/tmp/claude-asar/.vite/renderer/main_window/assets/MainWindowPage-*.js
```

Key searches that led to the discovery:
```bash
# Find all env vars the app reads
grep -o 'U\$("[A-Z_]+")'  # → ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN

# Find the API base URL
grep -o '"https://[^"]*anthropic[^"]*"'  # → "https://api.anthropic.com"

# Find the config override
grep -A5 'customDeploymentUrl'  # → reads from vc() = macOS MDM prefs
```

### What `vE()` Does

```js
function vE() { return !!globalThis.isUsingCustomGovDeployment; }
```

This is the "custom government deployment" flag, used for US federal deployments (claude.fedstart.com). We're repurposing it for our Bedrock proxy.

### The `buildType` is Hardcoded

```js
function iW() {
  return JSON.parse('{"commitHash":"24f7682cc400dec8d91fc28e444aa02743ab79dd","isNestBuild":false,"commitTimestamp":"2026-02-26T19:47:09.000Z","buildType":"prod","appVersion":"1.1.4498"}');
}
```

`buildType: "prod"` means dev-mode URL overrides (like `CLAUDE_AI_URL` env var) don't apply.
