# Stable local Ollama configuration

The local MoM extractor is designed to send short, agenda-specific transcript passages to one local model request at a time. A 32K context is unnecessary for this retrieval-first flow and can consume several gigabytes of RAM in the KV cache.

## Recommended profile for a 16 GB CPU-only host

Use these settings for the Ollama systemd service:

```ini
[Service]
Environment="OLLAMA_HOST=127.0.0.1:11434"
Environment="OLLAMA_CONTEXT_LENGTH=8192"
Environment="OLLAMA_NUM_PARALLEL=1"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_KV_CACHE_TYPE=q8_0"
Environment="OLLAMA_KEEP_ALIVE=-1"
```

- Keep Ollama bound to loopback. Do not expose port 11434 to the LAN or internet.
- One parallel request avoids multiplying context/KV-cache memory on a CPU-only host.
- 8K context is ample for the bounded 6,000-character agenda passages plus the extraction prompt.
- Q8 KV cache reduces cache memory compared with the default full-precision cache.
- Keep the model loaded between agenda items to avoid repeated model-load delays.

## Apply the systemd drop-in

Back up the existing drop-in before editing. If the service already has a drop-in, merge these values into it rather than replacing unrelated settings.

```bash
sudo mkdir -p /etc/systemd/system/ollama.service.d
sudo cp -a /etc/systemd/system/ollama.service.d/override.conf \
  /etc/systemd/system/ollama.service.d/override.conf.bak.$(date +%Y%m%d-%H%M%S) 2>/dev/null || true
sudoedit /etc/systemd/system/ollama.service.d/override.conf
```

Add the `[Service]` block above, save, then apply:

```bash
sudo systemctl daemon-reload
sudo systemctl restart ollama
systemctl show ollama --property=Environment
ollama ps
free -h
```

Do not run a second MoM conversion until Ollama is healthy and `ollama ps` shows the expected model after it is loaded.

## Validate before a full meeting

1. Run the same meeting with the revised `config.json`.
2. Confirm the result contains all agenda rows; items without relevant transcript evidence should be marked `Not defined`, not filled from another topic.
3. Check `journalctl -u ollama --since "10 minutes ago"` for OOM kills and HTTP 500 errors.
4. Compare the generated minutes against the transcript. The software cannot guarantee factual correctness from an imperfect transcript; review decisions, dates and assigned owners before circulation.

## Current MoM extraction defaults

The repository config uses the locally installed `qwen3:8b`, temperature 0, 384 output tokens per item, a 6,000-character passage limit, and a 10-minute request timeout. Change the model only to a model actually installed on this host (`ollama list`).
