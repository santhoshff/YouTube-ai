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
- The video must be a direct https download link (the file is streamed through the server; the limit is 256 MB and 60 seconds). Use **Cloudflare R2**, **GitHub Releases**, **S3**, **Supabase Storage**, or **Dropbox (`?dl=1`)**. Do **not** use Google Drive `/view` share links (they return HTML, not video bytes).
- **Shorts (`9:16`)** automatically get `#Shorts`, the `shorts` tag, and a `youtube.com/shorts/...` URL.
- **Live view sync** uses the existing `youtube.readonly` scope (`1` API quota unit per 50 videos). Views automatically sync every 6 hours via Autopilot or on demand via **Sync YouTube views**.
- Default daily cap is `2` posts/day (adjustable from `1` to `6` in **Approve → Autopilot → Upload limit & 1M-view target**; 6 matches YouTube's default 10,000-unit daily API quota).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video or Short is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks. Tap **Yes, Approve & Post Now** to move its slot to now (outside quiet hours) and upload immediately, or **Approve for Planned Slot**.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts the video to YouTube when all five gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot every 15 minutes (recommended)
Vercel Hobby runs `/api/cron` only once per day (`0 3 * * *` UTC). To auto-post Shorts and videos reliably at every planned slot (`9am`, `12pm`, `3pm`, `7pm`, `9pm` IST) and keep view counts fresh:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. **Option A (built-in GitHub Actions, $0):** In GitHub repo **Settings → Secrets and variables → Actions**, add `CRON_SECRET` (same value as Vercel) and optionally `REELWORKS_URL` (defaults to `https://reelworks-teal.vercel.app`). The included `.github/workflows/autopilot.yml` workflow triggers `/api/cron` every 15 minutes.
3. **Option B (external scheduler):** Add a free job on cron-job.org hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
4. Autopilot will automatically research topics, draft scripts/titles/SEO, extract & queue the top Shorts (9:16), ring your phone once an edited `.mp4` link is attached, upload to YouTube right after your OK, and sync live view counts toward your 1M-view target.
