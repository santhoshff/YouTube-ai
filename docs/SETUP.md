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
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private until your project passes Google's YouTube API compliance audit.
- Native **YouTube scheduled publishing (`publishAt`)**: set `YOUTUBE_PRIVACY=public` (or `YOUTUBE_SCHEDULE=on`) and toggle **Auto-schedule future approved slots on YouTube** in **Approve → Autopilot → Growth & Shorts settings**. Once you give your OK, Reelworks uploads immediately with `privacyStatus: private` and `publishAt` set to your slot time so YouTube flips it public at the exact peak minute — even if Vercel Hobby cron runs only once a day. (Unaudited projects stay private until audited.)
- YouTube **Shorts** (`format: short`) automatically get `#Shorts` in the description (keeping the 40-char mobile title clean) and a `shorts` tag. Use vertical 9:16 (1080×1920) video — under 60 seconds is best for replay loops and avoiding Content ID blocks on 1–3 min Shorts.
- Live **stats sync** uses the `youtube.readonly` scope already granted here (`videos.list` for views, likes, comments). It runs automatically every hour inside `/api/cron` or on demand from **Report → Sync YouTube stats**.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- Upload quota: YouTube Data API v3 gives `videos.insert` its own daily bucket (100 uploads/day by default as of June 2026). Individual channels may also have separate YouTube Studio daily upload limits.
- Video links: must be a direct public `https://` download link (limit: 256 MB and 60s server runtime). Cloudflare R2, Supabase Storage, or S3 public URLs work best. Smaller Google Drive share links and Dropbox links are auto-converted to direct download links (large Drive files >100 MB trigger an HTML warning page and will be rejected).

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

What a call can do: give your OK (which automatically posts or schedules the video to YouTube when Autopilot is on), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC = 8:30 AM IST). Note: with native YouTube scheduling (`publishAt`) enabled, that single daily run can schedule an entire day's approved Shorts and videos directly on YouTube!

For continuous hands-free runs every 10–15 minutes:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Add a free scheduler (like cron-job.org) hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` (or `?secret=<your CRON_SECRET>`) every 15 minutes.
3. Autopilot will automatically research topics, draft scripts/titles/SEO/Shorts, ring your phone once an edited video file is attached, post or schedule to YouTube right after your OK, and sync live views/likes/comments hourly to feed winning kinds and best posting hours back into future scripts.

