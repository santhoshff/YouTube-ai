# Switching on YouTube upload and phone calls

Everything below is off until you do it. Nothing posts without your OK (via tap, in-app Voice Call, or phone call) and the upload safety gates passing.

## 1. YouTube (about 10 minutes, once)
1. console.cloud.google.com: create a project, then APIs and Services > Library > turn on **YouTube Data API v3**.
2. OAuth consent screen: User type **External**, add yourself as a **Test user**. Scopes: `youtube.upload` and `youtube.readonly`.
3. Credentials > Create credentials > **OAuth client ID** > Web application.
   Authorised redirect URI: `https://reelworks-teal.vercel.app/api/youtube`
4. Give the Client ID and Client secret to the server as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, plus `YOUTUBE_UPLOAD=on`.
5. In the app: Approve tab > Connections > **Connect YouTube**, sign in, allow.

Good to know
- **Shorts & Videos**: Mark any item as **Short (9:16)** or **Video (16:9)**. Shorts automatically get `#Shorts` metadata and `youtube.com/shorts/<id>` links. Extracted Shorts from long scripts can be promoted directly with **Queue as Short**.
- **Native YouTube scheduling (`publishAt`)**: With **Auto-schedule** on, approving a video whose planned time is still in the future immediately uploads it to YouTube as `private` with `publishAt` so YouTube publishes it on time even if cron runs only once a day.
- **Live view sync (1M-View Tracker)**: Uses the existing `youtube.readonly` scope to sync `views`, `likes`, `comments`, and publish status on demand (**Report > Sync live YouTube views**) and automatically in `/api/cron`. No app can guarantee 1M views per video, so use the **1M-view readiness** score, Retention Analyzer, and Outlier Analyzer to iterate on hooks and packaging.
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private. Make a video public in YouTube Studio, or get the project audited.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a direct https download link (the file is streamed through the server; the limit is 256 MB and 60 seconds).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or schedules on YouTube right after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts or schedules the video on YouTube in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs every 15 minutes:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Either add the same `CRON_SECRET` (and optional `REELWORKS_URL`) as a GitHub Actions repository secret to activate `.github/workflows/autopilot.yml` automatically, **or** use a free scheduler (like cron-job.org) hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
3. Autopilot syncs live YouTube views, researches topics, drafts scripts/titles/SEO, extracts Shorts from long videos, rings your phone once an edited `.mp4` link is attached, and posts or schedules to YouTube right after your OK.
