# Claude Free & Android Setup Guide

## Compatibility Summary

- **Claude Android** cannot execute local `stdio` servers and cannot reach `http://127.0.0.1:3000` on your Windows PC.
- **Claude Free** accounts allow **one** custom remote MCP connector, which must be configured via the web UI at **[claude.ai](https://claude.ai)** (not directly inside the Android app) and then synced to the Android app.
- Remote MCP connectors require a publicly accessible **HTTPS** endpoint using **Streamable HTTP** (`https://<your-domain>/mcp`).

## Step 1: Local Testing (Windows)

1. Start WonderVerse locally:
   ```powershell
   npm start
   ```
2. Verify `/health`:
   ```powershell
   Invoke-RestMethod http://127.0.0.1:3000/health
   ```

## Step 2: Exposing Over HTTPS (Free Options)

Because Claude's cloud infrastructure connects to your MCP server over HTTPS:
- **Option A (Temporary / Testing from Windows):** Use a free HTTPS tunnel such as **Cloudflare Quick Tunnel** (`cloudflared tunnel --url http://127.0.0.1:3000`) or **ngrok** to get a temporary `https://...` URL pointing to your local server. Keep `MCP_AUTH_TOKEN` set in `.env`!
- **Option B (Persistent Free Hosting):** Deploy to a free-tier HTTPS container host (such as Render Free Web Service, Fly.io free allowance, or Oracle Cloud Always Free VM behind Caddy/Nginx TLS) with a persistent volume for `data/`. Note: free tiers that sleep or use ephemeral disks may lose SQLite job history and generated MP3s on restart.

## Step 3: Add Custom Connector on Claude Web (Syncs to Android)

1. Open **[claude.ai](https://claude.ai)** in a desktop or mobile browser.
2. Go to **Settings -> Connectors** and click **Add Custom Connector**.
3. Enter:
   - **Name:** `WonderVerse Voice`
   - **Remote MCP Server URL:** `https://<your-https-domain>/mcp`
4. Configure authentication with your `MCP_AUTH_TOKEN` Bearer token (note: if Claude's Custom Connector UI requires OAuth 2.1 dynamic client registration rather than a static Bearer header for your account tier, a reverse-proxy OAuth wrapper or Claude Desktop local `stdio` is required—see Troubleshooting).
5. Open the **Claude Android app**, refresh/reopen, and tap the **tools (`+`)** button in a chat to enable **WonderVerse Voice**.

## Note on Current Verification Status

Local HTTP Streamable MCP and `stdio` transports are implemented and tested locally. Live Claude Android cloud-to-remote connection has **not** been tested here because it requires your public HTTPS deployment/tunnel and your Claude account.
