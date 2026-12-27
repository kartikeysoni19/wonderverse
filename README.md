# WonderVerse AI Voice Connector

A secure, free-first Model Context Protocol (MCP) server for generating MP3 voiceovers using OpenRouter's `fish-audio/s3-pro:free` model.

## What WonderVerse Does

- Connects MCP clients (such as Claude via remote Streamable HTTP or local `stdio`) to OpenRouter's `https://openrouter.ai/api/v1/audio/speech` endpoint.
- Strictly locks generation to `fish-audio/s3-pro:free` (`fish-audio` provider, `mp3` output) and **never** falls back to paid models or paid providers.
- Supports **English**, **Hindi**, and **Hinglish** scripts with 7 approved emotional narration directions (`Curious`, `Suspenseful`, `Inspiring`, `Serious`, `Emotional`, `Calm`, `Excited`) formatted using Fish Audio S3 Pro square-bracket cues (`[curious]`, `[calm]`, etc.).
- Enforces application-level free-tier rate limits (`5` requests/minute, `40` requests/day, `1` concurrent job), SQLite job persistence (`node:sqlite`), idempotency deduplication, MP3 structural verification (+ `ffprobe` when available), and quarantine for corrupt/suspicious payloads.

## Prerequisites (Windows)

- **Windows 10/11**
- **Node.js 22+** (verified on `v25.6.1`, includes built-in `node:sqlite`)
- **npm**
- **FFmpeg / FFprobe** (optional, recommended for deep MP3 codec & duration verification)
- An **OpenRouter API key** (`https://openrouter.ai/keys`)

## Installation

Open PowerShell in `D:\WonderVerse`:

```powershell
npm install
npm run build
```

## Environment Configuration

Copy `.env.example` to `.env` if you do not already have one (never overwrite an existing `.env`):

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Edit `.env` and set at minimum:
- `OPENROUTER_API_KEY`: Your OpenRouter API key.
- `MCP_AUTH_TOKEN`: A strong random bearer token for authenticating remote HTTP MCP clients (e.g., generate one in PowerShell):

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
```

See [docs/INSTALLATION.md](docs/INSTALLATION.md) for all configuration options.

## Running Locally (Windows PowerShell)

Start the compiled HTTP Streamable MCP server:

```powershell
npm start
```

Or run in development mode with `tsx`:

```powershell
npm run dev
```

For local `stdio` MCP clients (such as Claude Desktop):

```powershell
npm run dev:stdio
```

## Generating a Test Voiceover

1. Test OpenRouter connectivity without spending TTS quota:

```powershell
npm run test-tts
```

2. Generate a single live free-tier MP3 voiceover:

```powershell
npm run test-tts -- --generate
```

## Running Tests

Run all automated unit, integration, security, and failure-case tests (mocked provider, zero API quota spent):

```powershell
npm test
```

## Connecting Claude (Free & Android)

Claude Android **cannot** connect to a local `127.0.0.1` Windows server directly; it requires a publicly reachable **HTTPS** remote MCP endpoint added via `https://claude.ai` on the web (which syncs to the Android app). See [docs/CLAUDE_SETUP.md](docs/CLAUDE_SETUP.md) for exact setup steps, free-tier hosting options, and limitations.

## Documentation

- [Installation Guide](docs/INSTALLATION.md)
- [Security Architecture](docs/SECURITY.md)
- [API & Free-Tier Limits](docs/API_LIMITS.md)
- [Claude & Android Setup](docs/CLAUDE_SETUP.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
