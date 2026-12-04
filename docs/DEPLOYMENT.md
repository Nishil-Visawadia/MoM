# Deployment Guide — the 16 GB host PC

Target: an always-on Ubuntu PC (16 GB RAM, ~2.6 GB used by the OS) running **Ollama (the LLM)
and the MoM server on the same machine**, serving the ERP over the LAN and reachable from the
(dev) PC through a **Cloudflare tunnel**. The server and Ollama talk to each other over
`127.0.0.1` — nothing sensitive crosses the network except what the tunnel explicitly exposes.

```
                        ┌────────────────────────── host PC (Ubuntu, 16 GB) ─────────────────────────┐
 ERP (LAN) ────────────▶│  MoM server :8000 ──── 127.0.0.1 ────▶ Ollama :11434  (qwen2.5:7b)         │
                        │        │  logs/server.jsonl (audit)        ▲                               │
 dev/ERP (internet) ───▶│  cloudflared tunnel (outbound only) ────────┘                               │
                        └─────────────────────────────────────────────────────────────────────────────┘
```

---

## 1. RAM budget — which model fits

| model (Q4) | weights | + 32k ctx | total ≈ | verdict on 16 GB (≈13.4 GB usable) |
|---|---|---|---|---|
| **qwen2.5:7b-instruct** | ~4.7 GB | ~1.5 GB | **~7 GB** | **Recommended** — comfortable, ~5 GB headroom for OS + Node + spikes |
| qwen3:8b | ~5 GB | ~1.5 GB | ~7.5 GB | Equal-size alternative (better instruction following; run it with thinking disabled for speed) |
| qwen2.5:14b-instruct | ~9 GB | ~2.5 GB | ~12 GB | Stretch only — fits but leaves ~1 GB; CPU-speed penalty, context risk |
| qwen3.8:27b | ~29 GB | — | — | **Does not fit** — dev/eval box only |

The task is "extract three short fields from a ~20k-token transcript as strict JSON without
inventing names." 7B is the smallest that clears the bar with headroom; the eval harness
(`node eval/run.ts --engine local --model <m>`) A/Bs models against the gold minutes before
the ERP goes live. **Ship qwen2.5:7b-instruct unless the eval says otherwise.**

## 2. Prepare Ubuntu

```bash
# as your user
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git openssl lsb-release

# firewall (see §6) — allow the whole 192.168.*.* LAN range on 8000; keep 11434 loopback-only
sudo ufw allow from 192.168.0.0/16 to any port 8000 proto tcp
sudo ufw enable
```

## 3. Install Node ≥ 23.6

The server is plain TypeScript run natively by Node's type-stripping — **there is no build
step and no `npm install`**.

```bash
# via NodeSource (Node 24 recommended)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version   # must be >= 23.6
```

## 4. Install Ollama + the model

```bash
curl -fsSL https://ollama.com/install.sh | sh
sudo systemctl enable --now ollama

# Ollama environment (so the model unloads when idle and only one model is resident):
sudo tee /etc/systemd/system/ollama.service.d/mom.conf <<'EOF'
[Service]
Environment="OLLAMA_CONTEXT_LENGTH=32768"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_KEEP_ALIVE=5m"
Environment="OLLAMA_API_KEY=CHANGE_ME_hex_key"
EOF
sudo systemctl daemon-reload && sudo systemctl restart ollama

# the model (~4.7 GB download)
ollama pull qwen2.5:7b-instruct
```

`OLLAMA_API_KEY` makes Ollama require `Authorization: Bearer <key>` on every call — set the
same value as `local.apiKey` in the MoM `config.json` (§5). Once the tunnel's `ollama.…`
route is live (§7) this key is the only thing standing between the internet and the model.

## 5. Install the MoM server

```bash
# on the host PC, as a dedicated user (e.g. mom) — clone the private repo.
# The repo HEAD is exactly the production set (server, src, web, docs, tests,
# eval, config); the local meeting archive and dev artifacts are gitignored, so
# a plain checkout already contains only what the server runs.
git clone --filter=blob:none git@github.com:Nishil-Visawadia/MoM.git /opt/mom
cd /opt/mom
```

Edit `config.json` for the host (LLM is local now — `127.0.0.1`):

```json
{
  "engine": "local",
  "inputDir": ".",
  "outputDir": "out",
  "local": {
    "endpoint": "http://127.0.0.1:11434/v1",
    "model": "qwen2.5:7b-instruct",
    "temperature": 0,
    "maxTokens": 8192,
    "timeoutMs": 1800000,
    "apiKey": "CHANGE_ME_hex_key"
  },
  "server": {
    "apiKeys": ["GENERATE_WITH_openssl_rand_hex_32"],
    "requireApiKey": false
  }
}
```

Notes:
- `local.apiKey` = the `OLLAMA_API_KEY` value from §4.
- `server.apiKeys` = the **ERP's** key. Give it to the ERP once (see `docs/API.md` §2).
- `requireApiKey` starts `false` (LAN-only). Flip it to `true` **when the tunnel route goes
  live** — then a missing/wrong key gets `401` (tunnel §7, step 5).

Smoke test on the host:

```bash
node server.ts        # http://localhost:8000
curl -s localhost:8000/healthz                      # {"status":"ok"}
curl -s localhost:8000/readyz                       # {"status":"ready",...,"llm":{"reachable":true,...}}
curl -s localhost:8000/swagger.json | head -c 200   # the OpenAPI spec
```

Then stop it (`Ctrl-C`) and put it under systemd.

## 6. Run the server as a service

`/etc/systemd/system/mom-server.service`:

```ini
[Unit]
Description=MoM Minutes API server
After=network-online.target ollama.service
Wants=network-online.target

[Service]
WorkingDirectory=/opt/mom
ExecStart=/usr/bin/node server.ts
Restart=always
RestartSec=5
User=mom
Environment=PORT=8000

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mom-server
systemctl status mom-server
journalctl -u mom-server -f        # live logs (every request also lands in logs/server.jsonl)
```

**Firewall posture** (set in §2): any `192.168.*.*` machine reaches `:8000` (the server
binds all interfaces — see the endpoint list it prints at startup); Ollama's `:11434`
stays **loopback-only** (`OLLAMA_HOST=127.0.0.1` is Ollama's default — never change it).
The internet reaches both only through the Cloudflare tunnel, which the OS firewall cannot
bypass.

## 7. Cloudflare tunnel (host PC → out; no inbound ports)

The dev PC (and optionally remote ERP traffic) reach the host through named routes on the
`nishilvisawadia.com` zone. All traffic is HTTPS end to end, initiated from the host, and
the firewall rules from §6 still apply. (The Cloudflare MCP session used to design this is
read-only, so the steps below are manual — they take ~15 minutes.)

1. **Install cloudflared and log in** (on the host):
   ```bash
   sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
   curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /etc/apt/trusted.gpg.d/cloudflare-main.gpg
   echo "deb [signed-by=/etc/apt/trusted.gpg.d/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflare-main $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflare-main.list
   sudo apt update && sudo apt install -y cloudflared
   cloudflared tunnel login    # opens a browser link — approve for the nishilvisawadia.com zone
   ```
2. **Create the named tunnel and its routes:**
   ```bash
   cloudflared tunnel create mom
   # copy the TUNNEL_ID from ~/.cloudflared/<tunnel-id>.json
   cloudflared tunnel route dns mom mom-api.nishilvisawadia.com
   cloudflared tunnel route dns mom ollama.nishilvisawadia.com
   ```
3. **Point both routes at the local services** — `~/.cloudflared/<tunnel-id>.json`:
   ```json
   {
     "ingress": [
       { "hostname": "mom-api.nishilvisawadia.com", "service": "http://127.0.0.1:8000" },
       { "hostname": "ollama.nishilvisawadia.com",  "service": "http://127.0.0.1:11434" },
       { "service": "http_status:404" }
     ]
   }
   ```
4. **Run it as a service:**
   ```bash
   cloudflared tunnel run mom          # one-shot test in a terminal (Ctrl-C to stop)
   sudo cloudflared service install    # permanent (installs the cloudflared systemd unit)
   sudo systemctl enable --now cloudflared
   ```
5. **Lock it down (important, in this order):**
   - `https://mom-api.…` is now public → set `requireApiKey: true` in `/opt/mom/config.json`,
     `sudo systemctl restart mom-server`, and confirm:
     ```bash
     curl -s https://mom-api.nishilvisawadia.com/readyz                 # probe stays open
     curl -s https://mom-api.nishilvisawadia.com/api/v1/minutes -X POST \
       -H 'Content-Type: application/json' -d '{}'                      # → 401 without the key
     ```
   - `https://ollama.…` is now public → Ollama already requires the Bearer key (§4). Test:
     ```bash
     curl -s https://ollama.nishilvisawadia.com/api/tags            # → 401/403 without the key
     ```
     Note: this route exposes the **full Ollama API** (`/api/pull`, `/api/delete`, …), not
     just chat — anyone who holds the key can pull or delete models on the host. Keep that
     key in exactly two places (the host env and the dev PC's `config.json`) and treat it as
     a trusted credential.
   - Never put the key in a URL. Rotate by adding the new key first, switching clients, then
     dropping the old one.
   - **Scalar offline:** `web/scalar.html` loads `@scalar/api-reference` from the jsDelivr
     CDN — the docs page needs internet on the host. If the host goes offline, download the
     two dist files once into `web/vendor/` and point the two `<script>` tags at them.

## 8. The dev PC (outside the network)

Point the dev copy at the **host's 7B through the tunnel** — full production parity:

```jsonc
// dev PC config.json
"local": {
  "endpoint": "https://ollama.nishilvisawadia.com/v1",
  "model": "qwen2.5:7b-instruct",
  "apiKey": "<the OLLAMA_API_KEY from §4>"
}
```

The MoM server calls it with `Authorization: Bearer <apiKey>` automatically. The 27B on the
old dev box (192.168.1.16) stays available for high-quality A/B evals when that box is on the
same network.

## 9. Observability runbook

| question | command |
|---|---|
| Who hit the API, when, and what got back | open `http://<host-ip>:8000/logs` — the observability page: time, calling IP, endpoint, status, duration per request (auto-refreshes; data: `GET /api/logs`) |
| Is the server up / what is it doing | `systemctl status mom-server` · `journalctl -u mom-server -f` |
| What did the ERP ask for | `tail -f /opt/mom/logs/server.jsonl` (one JSON line per request: ip, requestId, meetingId, engine, items, llmMs, status, error) |
| Is the model reachable | `curl -s localhost:8000/readyz` |
| RAM | `free -m` (steady state ≈ 8 GB used with the 7B resident) |
| What is loaded in the model | `ollama ps` (one line while a meeting is being processed) |
| Tunnel health | `systemctl status cloudflared` · Cloudflare dashboard → Networks → Tunnels |

**Log rotation** — `/etc/logrotate.d/mom`:

```
/opt/mom/logs/server.jsonl {
    weekly
    rotate 8
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
```

**Under RAM pressure, drop in this order:**
1. `OLLAMA_KEEP_ALIVE` shorter (model unloads sooner) — the biggest, safest win
2. `OLLAMA_CONTEXT_LENGTH` 32768 → 16384 (cuts KV cache roughly in half)
3. the model: 7B → `qwen3:4b` (last resort; JSON reliability degrades below 7B)
Never drop below the model that the eval suite cleared — the ERP's output quality depends on it.

## 10. Upgrading the code

```bash
cd /opt/mom && git pull
node --test "test/**/*.test.ts"     # suite green before you restart
sudo systemctl restart mom-server
curl -s localhost:8000/readyz
```

## 11. First-boot checklist

- [ ] `node --version` ≥ 23.6
- [ ] `ollama ps` shows qwen2.5:7b-instruct loads; `free -m` leaves ≥ 4 GB free
- [ ] `curl localhost:8000/readyz` → `ready`, `llm.reachable: true`
- [ ] the startup banner lists every endpoint with the host's LAN IP; each one answers from the dev PC
- [ ] `http://<host-ip>:8000/logs` shows the requests with time + calling IP
- [ ] `server.jsonl` gets a line per request
- [ ] tunnel live; `requireApiKey: true`; `401` without the key, `200` with it
- [ ] `ollama.…` refuses calls without the Bearer key
- [ ] one real meeting through `POST /api/v1/minutes` from the ERP (or curl), result matched by `meetingId`
