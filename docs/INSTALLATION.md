# Installation & Configuration Guide (Windows PowerShell)

## 1. Verify Prerequisites

```powershell
node --version
npm --version
ffprobe -version
```

`ffprobe` is optional; if unavailable, WonderVerse falls back to its built-in pure-TypeScript MPEG Layer III frame parser.

## 2. Install & Build

```powershell
cd D:\WonderVerse
npm install
npm run typecheck
npm run build
```

## 3. Configure `.env`

Create `.env` from `.env.example` if needed:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

### Key Variables

| Variable | Default | Description |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | *(required)* | OpenRouter API key. Never commit or log. |
| `MCP_TRANSPORT` | `http` | `http` (Streamable HTTP) or `stdio`. |
| `PORT` | `3000` | HTTP server port. |
| `HOST` | `127.0.0.1` | Bind address (`127.0.0.1` for local/tunnel). |
| `MCP_AUTH_TOKEN` | *(required for HTTP)* | Bearer token required on `/mcp`. |
| `DAILY_REQUEST_LIMIT` | `40` | Max provider requests per UTC day (hard-capped at 40). |
| `PER_MINUTE_REQUEST_LIMIT` | `5` | Max provider requests per minute (hard-capped at 5). |
| `MAX_CONCURRENT_JOBS` | `1` | Max simultaneous generations (locked to 1). |
| `MAX_TEXT_LENGTH` | `1000` | Max script character length. |
| `DEFAULT_VOICE` | `default` | Narrator voice profile sent to OpenRouter. |
| `AUDIO_RETENTION_DAYS` | `30` | Days before verified MP3s are pruned on startup. |
| `QUARANTINE_RETENTION_DAYS` | `7` | Days before quarantined files are pruned on startup. |
