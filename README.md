# Corlia

All of a student's homework from **Blackbaud** and **Google Classroom** on one checklist, with duplicates merged. There's a student dashboard and a parent dashboard, and both can print a branded PDF checklist.

## Run it

```bash
npm install
```

```bash
cp .env.example .env
```

```bash
npm start
```

Open http://localhost:3000 and create a student account. On a second account choose **Parent**, then enter the student's family code (found on the student's **Family** page).

Tests: `npm test`

## Live link (GitHub Pages)

**https://lukeb2222.github.io/corlia/**

This is the no-server edition. It runs entirely in the browser:

- Everything (assignments, connections, settings) is saved in that browser on that device. Use **Family → Save a backup** to move it to another device.
- Student and parent views live on the same device. Switch between them from the **Family** page.
- **Google Classroom:** create an OAuth client ID (type "Web application") in Google Cloud with `https://lukeb2222.github.io` as an authorized JavaScript origin, enable the Classroom API, and paste the client ID on the Connections page.
- **Blackbaud:** paste the Assignment Center calendar link. If the school blocks the browser from reading it, download the `.ics` file and upload it instead.
- **Duplicate checks with Claude (optional):** paste an Anthropic API key on the Connections page. It is stored only in that browser. Without it, rule-based matching still merges clear duplicates.

Rebuild and publish: `npm run build:pages`, then push the `pages-dist/` folder to the `gh-pages` branch.

## Deploy (Render)

1. On https://render.com, sign in with GitHub and give Render access to this repository.
2. Click **New → Blueprint** and pick this repository. Render reads `render.yaml`.
3. Leave the Google and Anthropic keys blank for now if you don't have them yet, then click **Apply**.
4. After a few minutes the app is live at `https://corlia-XXXX.onrender.com`.

The Starter plan (about $7/month) is needed because Corlia stores accounts and assignments on a persistent disk. Free instances lose their data on every restart.
When you add Google sign-in, set the OAuth redirect URI to `https://YOUR-URL/auth/google/callback`.

## How it works

**Sources**
- **Google Classroom**: the student signs in with Google (read-only scopes). Corlia reads active courses, coursework, and whether each item has been turned in.
- **Blackbaud, Assignment Center feed** (recommended): paste the calendar feed link from Assignment Center. This works for students and parents with no developer setup.
- **Blackbaud, SKY API** (optional): OAuth sign-in plus the student's Blackbaud user ID. Blackbaud only lets the student or their parent read a student's assignments. Field names differ between School API versions, so check the mapping in `src/connectors/blackbaud.js` against your school's data before relying on it.
- **Typed in**: students and parents can both add assignments by hand. If a typed-in assignment later appears in Classroom or Blackbaud, it merges with the synced one and keeps its checkmark.

**The agent** (`src/agent.js`) runs every `SYNC_INTERVAL_MINUTES` and whenever someone presses **Sync now**:
1. It pulls every connected source.
2. It updates items it already knows.
3. It scores new items against existing ones by title, class, and due date (`src/dedupe.js`). Clear matches merge automatically. Different numbered work (Problem Set 11 vs 12) never merges.
4. It sends uncertain pairs to Claude in one batched request (`src/ai.js`). Claude sees only titles, class names, due dates, and a short description. Without an API key, uncertain items stay separate, because a duplicate row is better than a hidden assignment.
5. If an item disappears from a source that synced successfully, the agent archives it. A source that fails to sync never removes anything.

**Checklist**: checking an item off on either dashboard updates both. Parents can also mark work as *reviewed*. The PDF (`src/pdf.js`) uses the same fonts and colours as the app. The parent version adds an initials column and a sign-off box.

## Production notes
- Data lives in `data/corlia.json`. Back it up, or swap `src/db.js` for a real database when you outgrow a single server.
- Set `NODE_ENV=production` and serve over HTTPS so session cookies are marked `Secure`.
- Set `TZ` to the school's time zone so due dates land on the right day.
- Google's Classroom scopes need app verification before people outside your Google Workspace can use them.
