# API Limits, Free-Tier Protection & Voice Identity

## 1. Locked Free-Tier Model
WonderVerse is permanently locked to:
- **Endpoint:** `https://openrouter.ai/api/v1/audio/speech`
- **Model:** `fish-audio/s3-pro:free`
- **Provider:** `fish-audio` (`allow_fallbacks: false`)
- **Format:** `mp3`

It will **never** fall back to `fish-audio/s3-pro` (paid) or any other paid TTS model. If the free model returns `404` or `403`, WonderVerse fails closed.

## 2. Application-Level Rate Limits
- **5 requests / minute** (sliding 60-second window)
- **40 requests / day** (UTC day, persisted in SQLite)
- **1 active generation** at a time
- **At most 1 automatic retry** only on safe transient errors (`5xx` or short `429` with `Retry-After <= 10s`). Timeouts (`UNKNOWN_OUTCOME`), `400`, `401`, `403`, `404`, and daily quota exhaustion are **never** retried automatically.
- **Every dispatched request** (including failed or timed-out attempts) is counted in `provider_requests` so failed calls are never assumed quota-free.

## 3. Voice Identity & Emotion Controls
- **Languages:** `English`, `Hindi`, `Hinglish`
- **Emotions:** `Curious`, `Suspenseful`, `Inspiring`, `Serious`, `Emotional`, `Calm`, `Excited` (prepended as `[curious]`, `[suspenseful]`, etc. per Fish Audio S3 Pro syntax).
- **Voice IDs & Narrator Consistency:** OpenRouter's `GET /api/v1/models?output_modalities=speech` can be inspected via `voice_list_voices`. If OpenRouter does not publish a `supported_voices` list for `fish-audio/s3-pro:free`, WonderVerse uses `"default"` (or `DEFAULT_VOICE`) without inventing voice IDs and **does not guarantee** consistent narrator identity across independent requests.
