# PeerSync micro-relay

Optional. Off by default. Direct LAN / Tailscale stays primary.

The process forwards opaque Noise frames between two desktops that cannot open a direct LAN or Tailscale socket. It does not create accounts, does not hold a vault, and does not write messages to disk.

## Modes

Settings → **中转** shows one **连接线路** card shared by computer link and phone remote access:

- **Link 官方中转** — the default. Computer link uses `wss://link.cn.com/peer-sync-relay/v1`; phone remote access opens an outbound WebSocket tunnel to `wss://link.cn.com/mobile-relay/v1` and advertises a session path such as `https://link.cn.com/m/<session>` in the pairing QR. No local SSH alias is required, and multiple desktops can connect at once. Neither address is editable in the UI.
- **这台电脑当中转** — starts the same opaque relay inside Link on port `38472` by default (configurable from `1024` to `65535`, excluding the mobile sync port `19472` and direct PeerSync port `38471`) and advertises this computer's LAN or Tailscale address. Phone remote access then uses a direct connection only.
- **我的服务器** — appears after a successful deployment and routes both computer link and phone remote access through the deployed HTTPS server.

**部署到我的服务器** opens a three-step dialog: choose a server, deploy, then finish. The server list comes from `~/.ssh/config`; a manual `user@host` is also available. Selecting a server runs a read-only preflight check (Linux, x64/arm64, systemd, root or passwordless sudo, Caddy or a supported package manager). Deployment then asks for a public domain already pointed at the server, installs a private Node.js runtime, the relay systemd service, and Caddy with automatic HTTPS, configures both `/peer-sync-relay/v1` and `/api/mobile/v1/*`, verifies the endpoint, and switches the active line. The server needs TCP 80/443 open.

Relay is only used when direct LAN / Tailscale dialing cannot reach the other desktop.

## Mobile relay service

`npm run build:mobile-relay` builds `out/resources/mobile-relay-server.mjs`. On the official host it runs behind Caddy on loopback port `19490` (see `website/mobile-relay.service`), with Caddy forwarding:

- `/m/*` to `127.0.0.1:19490` — phone HTTP/WebSocket traffic for a session.
- `/mobile-relay/v1` to `127.0.0.1:19490` — desktop outbound tunnel upgrades. Each tunnel authenticates with a private token whose SHA-256 is the public session id in the QR path, so knowing the QR URL alone cannot hijack the tunnel.

The legacy `/api/mobile/v1/*` route to `127.0.0.1:19480` and `website/mobile-relay.sh` remain only for older single-user SSH tunnels.

## Run

```bash
HOST=127.0.0.1 PORT=38472 npm run peer-sync-relay
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `38472` | Bind port |
| `RELAY_MAX_PAYLOAD` | `65580` | WebSocket `maxPayload`, set before any frame is buffered |
| `RELAY_RECIPIENT_FRAME_CAP` | `192` | Frames per recipient per 10s window |
| `RELAY_RECIPIENT_BYTE_CAP` | `524288` | Bytes per recipient per 10s window |
| `RELAY_SENDER_FRAME_CAP` | `192` | Frames per sender per 10s window |
| `RELAY_IP_FRAME_CAP` | `256` | Frames per IP per 10s window |
| `RELAY_IP_CONNECTION_CAP` | `8` | Concurrent connections per IP |
| `RELAY_HANDSHAKE_TIMEOUT_MS` | `10000` | Registration timeout |
| `RELAY_IDLE_TIMEOUT_MS` | `120000` | Idle disconnect |
| `RELAY_TRUST_PROXY` | off | Trust `X-Forwarded-For` from a loopback reverse proxy |

`--host` and `--port` override the environment. `--help` prints this list. The npm script loads the TypeScript sources through Node's strip-only TypeScript support so the relay can run without a separate compile step.

Put TLS in front of a remote relay (`wss://`). Plain `ws://` is accepted by the desktop only for loopback, RFC1918 LAN, and Tailscale CGNAT.

## Desktop

Settings → **中转**. Selecting a line applies it immediately. Both desktops need to reach the same relay if direct dialing cannot reach the other side. Direct LAN / Tailscale stays primary.

The mode and last self-hosted URL are stored in `userData/peer-sync/relay.json` with mode `0600`. Clearing the setting turns the relay off. Existing v1 relay files migrate automatically.

## What the relay sees

1. A WebSocket upgrade to `/peer-sync-relay/v1`.
2. A challenge nonce.
3. A registration signed by the peer's Ed25519 key.
4. Binary frames: destination `peerId` plus an opaque payload.

The payload is the same Noise handshake or transport frame the direct socket would have carried. The relay cannot decrypt it.
