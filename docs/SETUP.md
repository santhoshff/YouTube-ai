# Switching on YouTube upload and phone calls

Everything below is off until you do it. Nothing posts without the gates, your OK (by tap or voice call), and YouTube connected.

## 1. YouTube (about 10 minutes, once)
1. console.cloud.google.com: create a project, then APIs and Services > Library > turn on **YouTube Data API v3**.
2. OAuth consent screen: User type **External**, add yourself as a **Test user**. Scopes: `youtube.upload` and `youtube.readonly`.
3. Credentials > Create credentials > **OAuth client ID** > Web application.
   Authorised redirect URI: `https://reelworks-teal.vercel.app/api/youtube`
4. Set server variables:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
   - `YOUTUBE_UPLOAD=on`
   - `YOUTUBE_PRIVACY=public` (required for public reach and automatic `publishAt` scheduling ahead; defaults to `private` if unset)
5. In the app: Approve tab > Connections > **Connect YouTube**, sign in, allow.

Good to know
- Google keeps uploads from **unaudited** API projects private until you submit the YouTube API audit (or make each video public in YouTube Studio).
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- **Video links**: Paste a direct `https://` MP4 link — **Google Drive** (`/file/d/.../view`, set to "Anyone with the link", under 100 MB) and **Dropbox** (`dl=0`) share links are automatically converted to direct downloads. Max 256 MB and 60s server timeout.
- **Custom thumbnails**: Optional `https://` JPEG/PNG/WebP link (max 2 MB) on the Scripts tab uploads via `thumbnails.set` (requires a phone-verified YouTube channel).
- **Daily API quota**: Free YouTube Data API v3 gives **10,000 units/day**. Each upload costs **1,600 units**, so Reelworks caps combined daily uploads at **≤ 6/day** (default: **2 long-form Videos + 3 Shorts = 5 uploads / 8,000 units**), leaving room for live stats sync (1 unit per 50 videos).
- **Shorts classification**: Shorts are tagged `#Shorts` automatically; upload vertical 9:16 video (≤ 3 minutes, ideal 20–55s for peak completion and rewatch loops).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video or Short is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, listens for "Yes / Wait / No" (or button tap), and immediately uploads (or schedules via `publishAt` when `YOUTUBE_PRIVACY=public`) after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video/Short is ready for final approval (or you can tap **Call me about this**).

## 4. Free 15-Minute Continuous Autopilot (GitHub Actions, $0)
Vercel Hobby runs `/api/cron` once per day (`0 3 * * *` UTC). This repo includes `.github/workflows/autopilot.yml` to run every 15 minutes for free:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. In GitHub → Repo **Settings → Secrets and variables → Actions**, add:
   - `CRON_SECRET` (same value as Vercel)
   - `AUTOPILOT_URL` (optional; defaults to `https://reelworks-teal.vercel.app`)
3. *(Alternative)* Point cron-job.org at `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.

Each Autopilot tick automatically:
1. **Syncs live YouTube stats** (views, likes, comments, subscriber count, flips newly live `publishAt` uploads to `posted`).
2. **Ships approved items first** (posts immediately if the slot is open, or schedules ahead via YouTube `publishAt` when `YOUTUBE_PRIVACY=public`).
3. **Researches trending niche topics**, drafts high-retention scripts/titles/SEO/pinned comments, **extracts & queues Shorts** from long-form scripts, and **feeds real channel winners** (top format, hook formula, best posting hour) back into every next prompt.
4. **Rings your phone** for final approval on edited videos/Shorts outside quiet hours (10 pm – 7 am IST).

## 5. Reaching 1,000,000 Views Per Video (How the loop works)
No automation tool can guarantee viral views on its own — reach depends on click-through rate (CTR), retention, and audience satisfaction. Reelworks gives every Short and Video the strongest repeatable shot via:
- **Pre-publish Viral Readiness Audit (0–100)**: Scores Hook Power, Title+Thumbnail pairing, Retention Script Hygiene, SEO/Discovery (`#Shorts` + pinned comment), and Peak Slot Timing before approval.
- **Auto-selected winning title**: Picks the highest-linted title+thumbnail pairing instead of the first draft.
- **Closed-loop analytics**: Syncs live views/hr velocity and engagement rate into the **Report · 1M Target** tab and automatically injects winning formats, hook formulas, and peak hours into future drafts and schedules.
- **Post-upload action**: Copy the generated **Pinned Comment** question into YouTube Studio right after publishing to spark early replies, and run the **Audience Retention Analyzer** on your Studio CSV export to fix hook leaks and drop cliffs.

