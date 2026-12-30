# Muse Flight Deck
Live telemetry cockpit for long Muse runs. Hook posts sanitized ticks every 20s; Worker + SQLite Durable Object broadcasts to a token-locked dashboard; 90s silence flips VM_SILENT_OR_RECYCLED and checks GitHub.
Secrets: INGEST_SLUG, VIEWER_TOKEN (Worker secrets, never in URL), optional OPTIONAL_ALERT_URL, GITHUB_WATCH_REPO. CI: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID.
License: MITNC-1.1 (LicenseRef-MITNC-1.1), source-available, NOT OSI Open Source.
