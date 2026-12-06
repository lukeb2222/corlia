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

## Put it online

Parents signing in from their own phones need the server version, because accounts have to live somewhere both devices can reach.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/lukeb2222/corlia)

1. Click the button, sign in to Render with GitHub, and press **Apply**. Render creates the web server and a Postgres database together. Both are on the free plan, so no card is needed.
2. After about 3 minutes your link is `https://corlia-XXXX.onrender.com`. Share it.

Free servers sleep after 15 quiet minutes, and the first visit after that takes about 50 seconds to wake up. Before a demo, open the link a minute early. Free Postgres lasts 30 days. For real use, switch both to paid plans in Render (about $13/month together); nothing else changes.

Data lives in Postgres when `DATABASE_URL` is set, and in `data/corlia.json` otherwise. `TEST_DATABASE_URL=postgres://… npm test` also runs the Postgres restart test.

**Turn on "Continue with Google"**, which signs students in and connects Classroom in one click. This is done once, by whoever runs Corlia:

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project, then enable the **Google Classroom API**.
2. Under **Google Auth Platform → Branding**, fill in the app name and your email. Under **Audience**, choose **External** and press **Publish app**.
3. Under **Clients → Create client**, choose **Web application** and add the redirect URI `https://YOUR-URL/auth/google/callback`.
4. In Render, open the service's **Environment** tab, paste the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and save.

Until Google verifies the app, people see an "unverified app" screen and press **Advanced → Continue**, and the limit is 100 users. Some school Google accounts only allow apps their IT admin has approved. If a student is blocked, the school admin can allow Corlia in the Google Admin console. Blackbaud and typed-in assignments work either way.

**How families use it**

- **Students:** "Continue with school Google" makes the account and brings in Classroom. For Blackbaud, type the school address, username and password on the Connections page. Corlia's agent signs in on its own at every sync. The password is stored encrypted (AES-256-GCM, key in `CORLIA_SECRET`) and never sent back to the browser.
- **Blackbaud sign-in limits:** it works where students sign in to Blackbaud (`yourschool.myschoolapp.com`) with a Blackbaud username and password. Schools that use Google, Microsoft or Blackbaud ID sign-in get a message pointing them to the **Calendar link** tab, which works everywhere.
- **Parents:** the student opens **Family** and sends the invite link, or shows the QR code. The parent opens it on their phone, signs up, and is linked straight away.

## Single-device edition (GitHub Pages)

**https://lukeb2222.github.io/corlia/** runs entirely in one browser with no server. Its data stays on that device, so parents can't sign in from their own phones there. Google needs your own client ID with the origin `https://lukeb2222.github.io`. Blackbaud links the browser can't read can be uploaded as an `.ics` file. Rebuild with `npm run build:pages` and push `pages-dist/` to the `gh-pages` branch.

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
- **Password resets** are emailed through [Resend](https://resend.com) when `RESEND_API_KEY` and `MAIL_FROM` are set (verify your domain in Resend first). Without them, Corlia writes the reset link to the server log.
- Students and parents can change their details and password, or delete their account, from the **Account** page. The privacy notice is at `/privacy`.
- Data lives in `data/corlia.json`. Back it up, or swap `src/db.js` for a real database when you outgrow a single server.
- Set `NODE_ENV=production` and serve over HTTPS so session cookies are marked `Secure`.
- Set `TZ` to the school's time zone so due dates land on the right day.
- Google's Classroom scopes need app verification before people outside your Google Workspace can use them.
