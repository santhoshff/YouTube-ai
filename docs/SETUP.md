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
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. When **Auto-schedule (`publishAt`)** is on, approved Shorts and Videos upload ahead of their slot as `private` with `publishAt` set so YouTube automatically publishes them at the exact planned time (even on Vercel Hobby's once-daily cron).
- **YouTube API quota:** Google's default daily quota is 10,000 units/day. Each `videos.insert` upload costs 1,600 units (up to **6 uploads/day** max without a quota increase); live stats sync (`videos.list`) costs only **1 unit per 50 videos**.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a direct https download link (the file is streamed through the server; the limit is 256 MB and 60 seconds). Custom thumbnails (optional) must be direct JPEG/PNG https links under 2 MB.
- **1M-view readiness & stats sync:** Reelworks scores every Short and Video (0–100) across hook strength, title/thumbnail pairing, SEO/`#Shorts`/chapters, `[CHECK]` fact grounding, and media links, and syncs live views/likes/comments into the Report tab and agent prompts. Automation improves packaging, consistency, and feedback loops, though no tool can guarantee 1M views on every upload.

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts/schedules after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically uploads or `publishAt`-schedules the Short/Video to YouTube when all five gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs every 30 minutes (free):
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. **Option A (GitHub Actions — included in `.github/workflows/autopilot.yml`):** In GitHub → Settings → Secrets and variables → Actions, add `REELWORKS_URL` (`https://reelworks-teal.vercel.app`) and `CRON_SECRET`. The workflow skips safely until both secrets exist.
3. **Option B (cron-job.org):** Hit `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
4. Autopilot researches topics, balances Shorts and long-form Videos, drafts scripts/titles/SEO, extracts Shorts from long-form scripts, rings your phone once media is attached, uploads/schedules approved videos with YouTube `publishAt`, and syncs live view stats every 30 minutes.
