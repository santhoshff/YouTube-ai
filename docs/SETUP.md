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
- The video must be a **direct public https `.mp4` download link** (the file is streamed through the server; the limit is 256 MB and 60 seconds). Normal Google Drive `/view` share links return an HTML page and fail — use **Cloudflare R2** (free tier), **Supabase Storage** (public bucket), or a **GitHub Release** asset URL instead.
- Shorts (`format: "short"`) automatically get `#Shorts` added to the description (if missing) and `"Shorts"` added to tags on upload, and link to `https://youtube.com/shorts/<id>`.
- Live view counts, likes, and comments are synced via the existing `youtube.readonly` scope (every 3 hours in Autopilot, or anytime from **Report → Sync YouTube views**).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts the video to YouTube when all five gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (free, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs across every posting slot:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. **Option A (GitHub Actions, built in):** Add the same `CRON_SECRET` under GitHub Repo → Settings → Secrets and variables → Actions. `.github/workflows/autopilot.yml` automatically triggers `/api/cron` every 30 minutes.
3. **Option B (cron-job.org):** Hit `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
4. Autopilot automatically syncs live YouTube views, researches topics, drafts format-specific scripts/titles/SEO, extracts Shorts from long-form videos, rings your phone once an edited `.mp4` is attached, and uploads approved Shorts and Videos to YouTube on schedule.

## 5. About the 1,000,000-view target
No tool can guarantee 1 million views on every video — YouTube controls distribution. Reelworks tracks every upload's progress toward your target (editable in **Approve → Autopilot & Growth → Posting cadence & 1M target settings**), scores hooks/titles/SEO/format readiness out of 100 before publishing, and feeds your best-performing format directly back into future AI scripts.

