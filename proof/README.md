# Browser proof notes

`browser-proof.pdf` — print-to-PDF capture of the live Flight Deck page,
committed as rendered-browser evidence (not a data-render). Screenshots
`fd-round*-1440.png` / `fd-round*-390.png` pair desktop + mobile widths;
`round*-ticks.json` hold the sanitized tick payloads behind them;
`soak.md` records hook poll soak counts.

Limits, plain: PDF/screenshots prove layout at capture time only. Live
truth checks: `node scripts/proof-live.mjs` (GitHub head == CI head ==
live `/healthz` version), `POST /alert-test/<admin>` (webhook channel
proof), `npm run ci` (unit + DO integration incl. multi-run isolation).
