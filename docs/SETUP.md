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
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a direct https download link (the file is streamed through the server; the limit is 256 MB and 60 seconds). Standard Google Drive share links (`https://drive.google.com/file/d/<ID>/view`) are automatically converted to direct download links.
- **Shorts & Videos**: Queue Shorts directly via **+ Quick add Short or Video** or click **Queue as Short** on any extracted Short. Shorts automatically get `#Shorts` metadata and `youtube.com/shorts/...` URLs.
- **Live stats sync & 1M target**: Using the existing `youtube.readonly` scope, Reelworks syncs views, likes, comments, and duration from YouTube into the **Report** tab, tracks progress toward your target (default `1,000,000` views/video), and feeds top-performing scripts and winning formats back into new scripts automatically. (No software can guarantee 1M views per video; YouTube controls distribution based on CTR and retention.)

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts (or schedules via YouTube `publishAt`) after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts or schedules the video to YouTube when Autopilot mode is on), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (free, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). You have two free ways to publish every 15 minutes at exact slots:
1. **Option A — Built-in GitHub Actions cron** (`docs/autopilot.yml.example`): Copy it to `.github/workflows/autopilot.yml`, set `CRON_SECRET` in Vercel Environment Variables AND add the same `CRON_SECRET` (plus optional `REELWORKS_URL`) under GitHub Repo **Settings > Secrets and variables > Actions**. It calls `/api/cron` every 15 minutes for free.
2. **Option B — Native YouTube `publishAt` scheduling**: Turn **YouTube publishAt: ON** in the Approve tab under Autopilot & Growth Target. The moment you approve a Video or Short whose slot is in the future, it uploads immediately to YouTube scheduled for that exact slot time.
3. Autopilot automatically syncs live YouTube views, researches topics, drafts scripts/titles/SEO/Shorts, rings your phone once an edited file is attached, and posts/schedules to YouTube right after your OK.
