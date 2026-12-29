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
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private until audited.
- **Native YouTube scheduling (`publishAt`)**: when Auto-schedule is ON, approving a Short or Video before its planned slot immediately uploads it to YouTube as `private` with `publishAt`, so YouTube publishes it automatically at the peak IST slot even if Vercel Hobby only runs `/api/cron` once a day.
- **Shorts & Long Videos**: pick `Make Short` or `Make Video` on any topic, promote extracted Shorts with `Queue as Short`, or use **Quick add a finished Short or Video** on the Scripts tab. Shorts automatically receive `#Shorts` and the `shorts` tag.
- **Video links**: paste a direct HTTPS `.mp4` link, a Google Drive share link (`/file/d/<id>/view`), or a Dropbox share link (automatically converted to direct download; 256 MB / 60s server ceiling).
- **Live stats sync & 1M-View Tracker**: the Report tab syncs real views, likes, comments, and views/hr from YouTube Data API v3 (`videos.list`, 1 quota unit per 50 videos) using your existing `youtube.readonly` scope. Readiness scores optimize hook, packaging, SEO, and timing signals — YouTube controls distribution, so no tool can guarantee 1M views per video.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or auto-schedules after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts or schedules the Short/Video on YouTube when all gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs every 15 minutes (including Shorts extraction, auto-ring, posting/scheduling, and live YouTube view sync):
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Either:
   - Add `REELWORKS_URL` (e.g. `https://reelworks-teal.vercel.app`) and `CRON_SECRET` as GitHub repository secrets so `.github/workflows/autopilot.yml` triggers `/api/cron` every 15 minutes for free, OR
   - Add a free scheduler (like cron-job.org) hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
3. Configure your daily post cap (1–10), YouTube category, optional **Min 1M readiness gate**, and `publishAt` auto-scheduling under **Approve → Autopilot → Auto-post & 1M gate settings**.
