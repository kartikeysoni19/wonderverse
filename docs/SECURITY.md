# Security Architecture

## 1. Secret Management
- `OPENROUTER_API_KEY` and `MCP_AUTH_TOKEN` are read solely from environment variables.
- All logs and MCP tool responses pass through `redactSecrets()` and `sanitizeLogMeta()` in `src/security/logger.ts`, stripping `Bearer` tokens, `sk-or-...` keys, and `Authorization` headers.
- `.env` is excluded in `.gitignore`.

## 2. Network & SSRF Controls
- `assertSafeOpenRouterUrl()` in `src/security/auth.ts` strictly allows only:
  - `https://openrouter.ai/api/v1/audio/speech`
  - `https://openrouter.ai/api/v1/models?output_modalities=speech`
- User-supplied URLs, HTTP (non-TLS), embedded credentials, non-443 ports, and HTTP redirects (`redirect: 'error'`) are rejected.
- TLS verification is never disabled.
- All outbound requests enforce `AbortSignal.timeout(REQUEST_TIMEOUT_MS)`.

## 3. MCP Transport & Tool Hardening
- HTTP `/mcp` requests require `Authorization: Bearer <MCP_AUTH_TOKEN>` verified with `crypto.timingSafeEqual` over SHA-256 digests.
- `Origin` header validation mitigates DNS rebinding attacks.
- Request body size is capped at 64 KB.
- No shell execution, arbitrary filesystem access, or arbitrary HTTP tools are exposed.

## 4. Input & Path Traversal Controls
- All MCP tool inputs are validated with strict Zod schemas (`src/validation/schemas.ts`).
- Empty scripts, oversized scripts, unapproved emotions, and non-MP3 formats are rejected.
- Any inline `[tag]` or `<tag>` in user text is stripped before prepending the approved `[emotion]` cue.
- Output filenames are internally generated (`wv_<timestamp>_<uuid>.mp3`) and validated against `SafeAudioFilenameSchema` + `path.resolve` prefix checks.

## 5. Audio Verification & Quarantine
- HTTP status must be `200` before saving.
- `Content-Type` is checked to reject `application/json`, `text/html`, and `text/plain`.
- Leading bytes are sniffed to reject JSON/HTML error bodies even when disguised as `audio/mpeg`.
- Pure-TS MP3 frame parsing + optional `ffprobe` (invoked via `execFile` without a shell) verify valid MPEG Layer III audio.
- Invalid payloads are moved to `data/quarantine/` with a `.reason.json` metadata sidecar.
- Atomic writes (`.tmp` + `rename`) prevent partial files or overwriting existing audio.
