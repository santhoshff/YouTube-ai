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
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private — even after a `publishAt` schedule time passes. Make a video public in YouTube Studio, or submit your Google Cloud project for YouTube API audit.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a **direct** `https://` download link with a `Content-Length` header (e.g. Cloudflare R2, S3, CDN, or GitHub release asset — NOT a Google Drive `/view` page). Limits: 256 MB and 60 seconds server execution.
- Optional custom thumbnail URLs (JPEG or PNG, `<= 2 MB`, direct `https://`) are uploaded via `thumbnails.set`. Thumbnail failures are logged as warnings without failing the video upload.
- **Shorts & Videos quota**: YouTube Data API v3 grants 10,000 quota units/day by default. Each upload costs 1,600 units (up to **6 uploads/day**). Daily cap defaults to 2/day and can be raised up to 6/day in **Approve → Autopilot**.
- **Native `publishAt` scheduling**: When enabled in Autopilot settings, approved future-slot videos upload immediately as `private` with `status.publishAt` set so YouTube publishes them automatically at the planned slot (even if Vercel Hobby cron only runs once daily).
- **Live stats sync**: Uses the existing `youtube.readonly` scope (`1` quota unit per 50 videos). Runs automatically every 30 minutes via `/api/cron` or on demand via **Report → Sync YouTube stats**.
- Optional env var: `YOUTUBE_CATEGORY_ID` (defaults to `28`, Science & Technology).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or schedules via `publishAt` after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically uploads or schedules the video to YouTube when all five gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs every 30 minutes at $0 cost:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Either:
   - **GitHub Actions (included)**: in this repo's **Settings → Secrets and variables → Actions**, add `REELWORKS_URL` (e.g. `https://reelworks-teal.vercel.app`) and `CRON_SECRET`. The `.github/workflows/autopilot.yml` workflow triggers `/api/cron` every 30 minutes (and safely skips if secrets are unset).
   - **External scheduler**: add a free cron job (like cron-job.org) hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15–30 minutes.
3. Autopilot syncs live YouTube views, balances Shorts and long-form Videos, drafts scripts/titles/SEO, extracts Shorts from long-form scripts, rings your phone once an edited `.mp4` link is attached, and uploads or natively schedules via `publishAt` right after your OK.

