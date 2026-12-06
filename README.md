# IPL Arena V3 — Express API

This is the backend repository. Upload its contents to the root of a GitHub repository. The frontend is distributed separately as a single `index.html`.

## Render deployment
1. Connect the backend repository to a new Render Web Service (Node runtime). Use a single instance.
2. Build command: `npm install`; start command: `npm start`; health check: `/healthz`.
3. Set `NODE_VERSION=22.16.0` and `ALLOWED_ORIGINS=https://YOUR-GITHUB-USERNAME.github.io` in Environment. For a Pages custom domain, use that domain's exact origin. For multiple origins, use comma-separated values. No repository path or trailing slash.
4. Render assigns PORT; do not hard-code it. Optionally set `DATABASE_PATH=./data/arena.sqlite`. On a paid service with a persistent disk mounted at `/var/data`, set `DATABASE_PATH=/var/data/arena.sqlite`.
5. Deploy and check `https://YOUR-SERVICE.onrender.com/healthz`. Expect `{ "status": "ok", "rooms": 0 }` (room count varies).
6. Edit the separate HTML frontend: replace the `CONFIGURED_BACKEND` placeholder with the exact HTTPS Render origin. Publish that HTML to GitHub Pages.

`render.yaml` is an optional Blueprint for a repository containing only this backend. For a monorepo, set Render's Root Directory to `backend` and configure the service manually. The free plan may sleep or lose SQLite data on restart/redeploy. Use a persistent disk for durable games. This architecture is single-instance, not horizontally scalable.

## Local development
Use Node.js 22.16+; Node's built-in SQLite module is experimental in Node 22. Run `npm install` then `npm start`. In the complete project layout, Express serves `../frontend/index.html` at `http://localhost:8080`. The HTML automatically uses that origin for this local preview. On an HTTPS GitHub Pages site it uses the configured Render backend instead.

`npm test` runs five dependency-free core tests. `node tests/smoke-live.mjs` runs a separate live integration check against a running local Express instance (optional `ARENA_TEST_URL` for another deployment). The test creates a room and leaves it paused. Actual Express/WS dependency installation could not be completed in the authoring environment because npm DNS was unavailable; the live test was not executed there.

## Architecture
- Express HTTP API, `ws` WebSockets, server-authoritative 3-second timer, exact integer lakh prices.
- Node SQLite room snapshots, reconnectable browser credentials (hashed on the server), one active socket per team. On recovery, active auctions pause for the host. Browser data deletion or switching browsers can invalidate access. Browser credentials are not hardware attestation.
- Disjoint squad-completion witness with budget reservation. This conservative greedy planner may reject some mathematically feasible bids; every accepted bid has an actual completion plan. Final mandatory players are allocated at base price, not bought using a competitive final round. Five bowling options, two Indian bowling options required to ensure valid XIs.
- Distinct local AI franchise valuation profiles using supplied ratings and available historical sale prices (around ±30% valuation target where historical data exists). No external AI service or API key required. No real money.
- Main sets, accelerated unsold re-auction, nominations, final completion, XI selection, scorecards, 70 league games + 4 playoffs, seeded ball outcomes and NRR. Impact nomination is saved but not substituted. Pitch and historical data influence the simplified model; no advanced tactical or venue-specific model, weather/no-results, complete awards or real IPL schedule. Retired players remain in the custom database. Historical stats/prices are partial and inherited from the earlier dataset, not independently re-verified here. Unknown fields remain null. No licensed photos included.

## Security and hosting notes
Never embed secret credentials in HTML or commit them to GitHub. This version uses local AI and does not integrate Gemini. The previously shared API credential should be revoked. Use HTTPS, allowed origins, and private room IDs. This is a prototype with no independent production security audit, no physical-device/browser validation, and no cloud deployment performed here. SQLite state is local to the instance. Public apps need further abuse controls, quotas, monitoring, retention and secure account management before production use.
