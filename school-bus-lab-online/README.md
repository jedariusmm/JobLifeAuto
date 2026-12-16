# School Bus Lab — open online world

Anyone who opens your server's URL joins the same world and sees everyone else's bus and walking character live, plus chat (Enter).

## Run it
    npm install
    npm start            # http://localhost:3000

## Put it online (pick one)
- **Render** (free tier): push this folder to a GitHub repo, then New → Blueprint → select the repo (uses render.yaml).
- **Railway / Fly.io / any VPS**: deploy the Dockerfile, or run `npm start` behind HTTPS. The server needs WebSocket support (all of these have it). The page connects to `/ws` on the same host automatically.

Share the URL. `?world=3` at the end of the URL puts a group of friends in the same private-ish world number.

## Settings (environment variables)
| name | default | meaning |
|---|---|---|
| PORT | 3000 | port to listen on |
| MAX_PER_WORLD | 40 | players per world; the next arrival starts World 2, 3, … |
| MAX_WORLDS | 25 | cap on worlds |
| AOI | 2500 | metres; you only receive players this close (saves bandwidth) |
| MAX_PER_IP | 6 | connections per IP |

`/status` shows players per world; `/healthz` is for hosting health checks.

## How it works / limits
- The game is simulated in each player's browser. The server relays state (about 10 updates a second) and never runs the game itself.
- The shared town (the 18 AI bus drivers, the clock, the train) is run by one driver, the lowest player id among those driving, and relayed to everyone. If that player leaves, the next one takes over.
- Saves (cash, homes, outfit) stay in each player's own browser.
- Because the browsers are trusted, a determined player could send fake positions. Fine for friends and the public; not suitable for competitive play without server-side checks.
- Free hosting tiers sleep when idle, so the first visitor may wait about a minute.
