<p align="center">
  <img src="./icon.svg" width="104" height="104" alt="OpenCode Mobile Bridge">
</p>

<h1 align="center">OpenCode Mobile Bridge for DeepSeek Harness</h1>

<p align="center">
  <a href="https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/latest"><img src="https://img.shields.io/github/v/release/Leon426/dsh-opencode-mobile-bridge?style=flat-square" alt="Latest release"></a>
  <a href="https://github.com/Leon426/dsh-opencode-mobile-bridge/releases"><img src="https://img.shields.io/github/downloads/Leon426/dsh-opencode-mobile-bridge/total?style=flat-square" alt="Total release downloads"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&amp;logo=deepseek&amp;logoColor=white" width="121" height="20" alt="powered by dsh"></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

Scan a QR code to follow a DeepSeek Harness (DSH) session from the official OpenCode Mobile app. Watch replies stream in, inspect tool calls, send a follow-up, or approve a request while you're away from your desk.

This community plugin implements part of the OpenCode Mobile V2 protocol. It runs inside DSH on your computer. DSH handles model requests and tool execution using your existing configuration. The plugin is independent of DeepSeek and OpenCode. When phone notifications are enabled, notification titles and bodies travel through the official OpenCode notification relay and Apple/Google push services; the full conversation is not uploaded to them.

> [!IMPORTANT]
> Pair only on a trusted network. The default listener uses unencrypted HTTP on all IPv4 interfaces. A paired phone can read conversations, send instructions and approve tools. Keep QR codes and pairing links private.

## Quick start

You'll need a computer running DeepSeek Harness and a phone with OpenCode Mobile on the same trusted Wi-Fi. The plugin was tested with DSH `0.4.0-rc.1`. No build or npm install is required.

1. Open the [latest release](https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/latest). Under **Assets**, download and extract the ZIP whose name starts with `dsh-opencode-mobile-bridge-v`. Skip the auto-generated `Source code` archives. [Download the v0.3.1 plugin ZIP directly](https://github.com/Leon426/dsh-opencode-mobile-bridge/releases/download/v0.3.1/dsh-opencode-mobile-bridge-v0.3.1.zip)
2. In DSH, open **Plugins → Add plugin**. Select the extracted **dsh-opencode-mobile-bridge** folder containing `package.json` and `cordis.patch.yml`. Enable the plugin and restart DSH if prompted.
3. Open **Plugins → OpenCode mobile bridge → Phone pairing**. In OpenCode Mobile, scan the QR code or paste the pairing link. Each code works once and expires after five minutes by default.
4. Open an existing conversation and send a short message. The reply should appear on both devices. If the list is empty, send a message in a root session on the computer first.

The backup pairing page is available at [127.0.0.1:4196](http://127.0.0.1:4196/) **on the computer running DSH**. Keep DSH running while you use the phone.

## What you can do

| Area | Mobile controls |
| --- | --- |
| Conversations | Search, create, rename, fork, archive and restore sessions. Read history, images, tool calls and results. |
| Running tasks | Stream responses, interrupt a turn, queue a message, steer the current turn or withdraw a queued message. |
| Approvals | Allow once, reject or answer a question. Forms support multiple selections and custom answers. |
| Files | Upload attachments, search files and folders with `@`, and read files in authorized directories. PDF interpretation depends on DSH and your model. |
| Models and agents | Switch models, select a reasoning level when available, change the primary agent preset and run supported slash commands. |
| Background work | View session goals and jobs, inspect Bash or PowerShell output, stop a task or detach an eligible foreground task. |
| Notifications | Receive native OpenCode Mobile notifications when a turn finishes, fails or is interrupted, with Always Notify support. An HTTPS connection enables encrypted previews and tap-to-open. |
| Server details | Inspect DSH MCP servers and saved accounts under Settings → Developer → Server Details, and reconnect or sign in to MCP servers. |
| Session export | Export a conversation as Markdown or JSON from the session menu. |

### Where approvals appear

While a phone has a live event connection, the bridge routes root-session approvals and questions to the phone. They won't appear on the desktop at the same time. When the last phone disconnects, pending requests return to DSH. Locking the phone or putting the app in the background can interrupt the connection. Approvals never grant permanent access.

### Which files a phone can read

The bridge checks the `location[directory]` in each file request. Automatic access covers a session directory only when the root session is unarchived, belongs to a registered DSH workspace and sits within its project directory. The grant no longer depends on which session the phone opened most recently. Drive roots and the user's home directory are excluded from automatic grants.

Creating a session on the phone or selecting a folder does not grant file access. The folder picker can still show directory names elsewhere. **Every paired phone can read additional directories listed in `fileRoots`.** These rules apply to direct file access through the bridge. DSH tools follow their own permissions.

Single uploads and reads are limited to 64 MiB. Each message accepts up to 16 attachments or references. Ordinary files share a 64 MiB total limit. JSON requests have a separate 64 MiB limit, including Base64 overhead.

### Notifications

- Once the phone allows notifications, a turn started by a message from the phone sends a native OpenCode Mobile notification when it finishes, fails or is interrupted.
- Turn on **Always Notify** from the session menu to also be notified for turns started on the computer in that session.
- Pairing through an HTTPS address (`publicUrl`) lets the bridge exchange encryption keys with the phone, so the session title and result are end-to-end encrypted and tapping the notification opens the session.
- Over a plain HTTP LAN address OpenCode Mobile cannot exchange notification keys and can only show the generic "OpenCode / New activity" alert. Approvals and questions do not send separate notifications.
- Notification content travels through the official OpenCode notification relay (`opencode-notify-relay.anomalyco.workers.dev`) and Apple/Google push services. Notification key bindings, pending callbacks and Always Notify state live only in this DSH process; after DSH or plugin restart, re-enable Always Notify as needed and the phone re-registers on a later send.

### Server details

MCP Servers under **Settings → Developer → Server Details** comes from DSH's `mcpManager`; Accounts comes from DSH credential records, DeepSeek sign-in state and configured provider environment variables.

- MCP states map as follows: `connected` is connected; `connecting` / `reconnecting` is pending; `waiting-credentials` / `waiting-authorization` needs authorization; `disabled` / `closed` is off; `failed` shows the DSH error.
- Connect / Retry on the phone restarts the MCP server. Servers waiting for OAuth sign in through DSH's authorization URL. Disconnect is available only for OAuth MCP servers. A server disabled in DSH must be enabled in DSH settings on the computer.
- Accounts shows stored credentials (API keys, OAuth grants), DeepSeek sign-in and recognized provider environment variables. Custom providers authenticated only through undeclared environment variables may not appear. A listed account means a credential is stored, not that a model call will succeed.

### Session export

Choose **Markdown** or **JSON** from the session menu. The app calls `GET /api/experimental/session/<id>/export` and builds the file locally. Markdown includes user messages, assistant text and tool calls/output, but not reasoning. JSON contains the complete `{info, messages}` transfer. Files are saved or sent through the system share sheet. Exports contain conversation and tool content, so share them carefully; notification callback URLs are removed from the export data.

## Configuration

Override the plugin's `config` values in DSH. See [cordis.patch.yml](cordis.patch.yml) for the bundle defaults.

| Option | Default | Purpose |
| --- | --- | --- |
| `host` | `0.0.0.0` | Bind address. Use `127.0.0.1` for local-only access behind a proxy. |
| `port` | `4196` | HTTP port on the computer. |
| `publicUrl` | Empty | Advertised origin, such as `https://bridge.example.com`. This setting does not create a tunnel or enable TLS. |
| `pairingTtlSeconds` | `300` | Lifetime of an unused pairing code. |
| `tokenTtlHours` | `720` | Credential lifetime in hours. Restarting DSH clears all credentials. |
| `fileRoots` | `[]` | Additional absolute paths, for example `['D:/Projects/example']`. |

**Remote access.** Use HTTPS and forward only `/auth/connect/*` and `/api/*`, including the SSE stream at `/api/event`. Keep `/` and `/pairing/*` private. Preserve the original Host or forwarding headers. Never forward external requests as headerless loopback requests.

**Lost a phone?** Choose **Disconnect all phones** on the pairing page. This revokes every credential, invalidates unused codes and closes active event streams.

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| Pairing fails | Refresh the code. Check Wi-Fi isolation, the advertised address and inbound firewall access to the configured port. |
| Unauthorized after restart | Scan a new code. Credentials are held in memory. |
| File preview says the device's password was rejected | The mobile app shows this message for both 401 and 403. Make sure the file is inside an unarchived root-session directory of a registered DSH workspace, or add its directory to `fileRoots`. Scan a new code after restarting or reloading DSH. |
| The phone does not receive notifications | Make sure the app allows notifications. Ordinary turns need to be started from the phone; for turns started on the computer, enable Always Notify in that session. A plain HTTP address only allows the generic alert. After reloading DSH, scan a new code and re-enable Always Notify if needed. |
| Accounts in Server Details are incomplete | Accounts maps DSH credential records, DeepSeek sign-in and declared provider environment variables; custom credentials configured another way may not appear. |
| Session export fails | Make sure plugin 0.4.0 is loaded. The app builds the file and saves it through the system share sheet. |
| Delete returns 409 | Archive the session while DSH holds its write handle. Retry deletion after the handle is released. |
| A command or model option is missing | Open a root session in the same directory. Reasoning levels depend on the model provider. |

The bridge cannot start a new shell directly. Compaction requires the DSH compaction service. Session move, undo/redo and voice calls are unsupported. A disabled MCP server must be enabled in DSH on the computer, and non-OAuth MCP servers cannot be disconnected from the phone. Some newer features still need full Android and iOS UI testing.

## Development

To work on the plugin, clone the repository.

```sh
git clone https://github.com/Leon426/dsh-opencode-mobile-bridge.git
cd dsh-opencode-mobile-bridge
```

Run `npm test` from a checkout with Node.js and npm. The six offline checks use temporary folders, mock services and loopback HTTP. They do not need a paired device.

- [Known issues](KNOWN_ISSUES.md) and [verification notes](docs/DETAIL.md) are in Chinese.
- When [reporting a problem](https://github.com/Leon426/dsh-opencode-mobile-bridge/issues), include versions, steps and HTTP status codes. Redact QR codes, links, credentials, file paths and conversation content.

## License

[MIT](LICENSE). The bundled QR encoder is [qrcode-generator 1.4.4](vendor/QRCODE-NOTICE.txt) by Kazuhiko Arase.
