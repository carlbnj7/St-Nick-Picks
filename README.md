# St. Nick Picks

A Secret Saint Nicholas (gift exchange) web app.

- The organizer makes rooms (Family, Friends, Barkada, Office…), adds names, sets a budget in pesos and draws.
- Everyone opens the link, enters the room code, types their name and creates a 4-digit PIN to see their person.
- The pairs live only on the server. Nobody, the organizer included, can see who got whom.
- PINs are stored hashed. Easy PINs (0000, 1234, 1212, 2580…) are refused, and 5 wrong tries lock that name for 15 minutes.
- No sign-up for anyone. The organizer's rooms are remembered in their browser; the **Organizer key** button gives a backup key to open them on another phone.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The whole page (design and app) |
| `api/santa.js` | The server: rooms, draw, PINs |
| `package.json` | Needs `@upstash/redis` and `redis` |

## Deploy on Vercel (free)

1. Put these files in a GitHub repo.
2. On [vercel.com](https://vercel.com), click **Add New… → Project**, pick the repo, and press **Deploy**. No settings to change.
3. Add the database: in the project, open the **Storage** tab and create a free Redis database. Either **Upstash for Redis** or **Redis** works. When asked, connect it to this project (keep all environments ticked). Vercel adds the database keys for you.
4. Go to **Deployments**, open the menu on the latest one and press **Redeploy** so the app picks up the database.
5. Open your `*.vercel.app` link and make your first room.

The app finds the keys whatever prefix Vercel gives them: `UPSTASH_REDIS_REST_URL` + `_TOKEN`, `KV_REST_API_URL` + `_TOKEN`, or a `REDIS_URL`.

## Run it on your computer

```
npm install
npx vercel dev
```

Without database keys it keeps everything in memory, which is fine for trying it out (data disappears when it stops).
