# Troubleshooting

## `OPENROUTER_API_KEY is missing`
- Ensure `.env` exists in `D:\WonderVerse` and contains `OPENROUTER_API_KEY=sk-or-v1-...`.
- Restart the server after editing `.env`.

## `HTTP 401 Unauthorized` from `/mcp`
- Ensure `MCP_AUTH_TOKEN` is set in `.env`.
- Ensure your MCP client sends `Authorization: Bearer <MCP_AUTH_TOKEN>`.

## `HTTP 404` / `MODEL_UNAVAILABLE` from OpenRouter
- `fish-audio/s3-pro:free` may be temporarily unavailable or deprecated on OpenRouter.
- WonderVerse intentionally **fails closed** and will not switch to `fish-audio/s3-pro` (paid).

## `UNKNOWN_OUTCOME` after timeout or restart
- A request timed out or the server restarted mid-generation. Because the provider may have already processed the request and consumed free-tier quota, WonderVerse marks it `UNKNOWN_OUTCOME` and refuses to blindly retry.

## `CORRUPT_AUDIO` / files in `data/quarantine/`
- Inspect the `.reason.json` file in `data/quarantine/` to see why the payload was rejected (e.g., JSON error body disguised as MP3, empty response, or `ffprobe` codec mismatch).
