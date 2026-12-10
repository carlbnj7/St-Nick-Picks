# St. Nick Picks

A Secret Saint Nicholas (gift exchange) web app.

- The organizer makes rooms (Family, Friends, Barkada, Office…). A new room is a draft: add names (paste a whole list), set a budget in pesos and a date, then publish it.
- Everyone opens the invite link, types their name and confirms it's them. That name then opens only on their phone.
- **Who draws?** By default everyone draws their own name: open the link, add a wish list, tap **Draw a name**. The first person to draw makes the whole secret draw at once, so nobody gets themselves, a taken name can't come up again, and the last person is never stuck. The organizer can switch the room to **I draw for everyone** instead (before anyone draws).
- The pairs live only on the server. Nobody, the organizer included, can see who got whom.
- If someone changes phones, the organizer can unlock their name. The person sees how many times their name was unlocked, so nobody can peek quietly.
- No sign-up for anyone. The organizer's rooms are remembered in their browser; the **Organizer key** button gives a backup key to open them on another phone.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The whole page (design and app) |
| `api/santa.js` | The server: rooms, drafts, draw, name locks |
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
