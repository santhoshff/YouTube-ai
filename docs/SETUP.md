# Switching on YouTube upload and phone calls

Everything below is off until you do it. Nothing posts without all five gates, your OK and a tap on Post now.

## 1. YouTube (about 10 minutes, once)
1. console.cloud.google.com: create a project, then APIs and Services > Library > turn on **YouTube Data API v3**.
2. OAuth consent screen: User type **External**, add yourself as a **Test user**. Scopes: `youtube.upload` and `youtube.readonly`.
3. Credentials > Create credentials > **OAuth client ID** > Web application.
   Authorised redirect URI: `https://reelworks-teal.vercel.app/api/youtube`
4. Give the Client ID and Client secret to the server as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, plus `YOUTUBE_UPLOAD=on`.
5. In the app: Approve tab > Connections > **Connect YouTube**, sign in, allow.

Good to know
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private. Make a video public in YouTube Studio, or get the project audited.
- **Native YouTube scheduling (`publishAt`)** is on by default (`YOUTUBE_SCHEDULE=on`). When a Short or Video has your OK and a future peak slot, Reelworks uploads it privately with `publishAt` so YouTube itself publishes it on time even if the server is idle.
- **Live view sync** uses your existing `youtube.readonly` permission (1 quota unit per 50 videos). Autopilot syncs views automatically every 30 minutes and tracks progress toward your 1,000,000-view target on the **Report** tab.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a **direct** https `.mp4` download link (the file is streamed through the server; limit is 256 MB and 60 seconds). Google Drive `/view` share links return an HTML page and fail upload — use Cloudflare R2, S3, GitHub Release assets, Vercel Blob, or Supabase Storage.

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a Short or Video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or auto-schedules via `publishAt` after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited Short or Video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically uploads or schedules the Short/Video on YouTube when all non-time gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the item unapproved.

## 4. Continuous 15-Minute Autopilot (free, 2 options)
Vercel Hobby runs `/api/cron` only once per day (`0 3 * * *` UTC = 08:30 IST). For hands-free runs every 15 minutes across every peak Shorts & Video slot:

**Option A — GitHub Actions (already included in `.github/workflows/autopilot.yml`)**
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Add the same `CRON_SECRET` under GitHub → **Settings → Secrets and variables → Actions → Repository secrets** (optionally set variable `PUBLIC_URL` if your Vercel URL differs).
3. Every 15 minutes, Autopilot researches topics, drafts scripts/titles/SEO, auto-extracts & queues Shorts from long-form videos, syncs live YouTube views, rings your phone for approval, and auto-posts/schedules approved Shorts & Videos.

**Option B — External cron (cron-job.org)**
Add a job hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.

> Note: No automation can guarantee 1,000,000 views on every upload. Reelworks maximizes the controllable factors: scored hooks (21 formulas), mobile-first title+thumbnail linting, `#Shorts` metadata, peak IST slots, live retention/outlier diagnostics, and feedback loops from real synced YouTube views.
