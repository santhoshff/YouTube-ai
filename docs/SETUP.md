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
- When `YOUTUBE_PRIVACY=public` and **Scheduling mode** is set to `YouTube publishAt`, approved Videos and Shorts are uploaded right away as scheduled private videos that YouTube flips to public at their exact planned slot — even if `/api/cron` only runs once per day.
- Vertical Shorts automatically receive `#Shorts` in their description (if not already present) and the `shorts` tag on upload.
- Supported video links: direct `https://...mp4` downloads, public Google Drive share links ("Anyone with the link"), and Dropbox share links (streamed through the server; limit is 256 MB and 60 seconds).
- Optional **Custom thumbnail URL** (`JPG`/`PNG`, recommended `1280×720`, max `2 MB`): uploaded via `thumbnails.set` (uses the existing `youtube.upload` scope; for Shorts, YouTube applies custom thumbnails reliably only after video processing completes).
- You can pick a custom publish date/time when creating a Short or Video, or adjust it anytime under **Approve → Change publish slot**.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- **Live View Target Tracker**: uses the existing `youtube.readonly` scope (no reconnect needed) to sync views, likes, comments, and views/hour from YouTube Data API v3 on **Report → Sync YouTube stats** and automatically inside Autopilot every 30 minutes. Top-performing scripts and live format/hook lessons are fed back into the script agent automatically.
- **Quota note**: YouTube Data API v3 gives `videos.insert` its own default bucket (100 uploads/day per project since June 2026); `thumbnails.set` costs 50 units from the separate 10,000-unit daily bucket.

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video or Short is attached (or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or schedules after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts or schedules the video to YouTube when all gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot & Optional Auto-Approve (5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous hands-free runs every 30 minutes (free, no external service needed):
1. Set `CRON_SECRET` to a random password in **Vercel Environment Variables**.
2. Add the same `CRON_SECRET` as a **GitHub repository secret** (`Settings → Secrets and variables → Actions → New repository secret`). The included `.github/workflows/autopilot.yml` workflow triggers `/api/cron` every 30 minutes automatically (and safely skips until `CRON_SECRET` is set). Alternatively, point cron-job.org at `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` every 15 minutes.
3. Under **Approve → Autopilot & 1M Target → Posting & 1M target settings**, you can adjust **Max posts per day** (1–10), **View target** (default `1,000,000`), **Scheduling mode** (`publishAt` vs cron slot), and optionally toggle **Auto-approve uploads** (off by default; only auto-approves when a Short or Video clears the readiness score, has zero `[CHECK]` flags, and has a valid `https://` file link).
4. Autopilot researches topics, drafts format-aware scripts/titles/SEO, extracts Shorts with loop lines, syncs live YouTube stats back into the script prompt, auto-approves or rings your phone, and uploads/schedules Videos and Shorts to YouTube.

Note on the 1M-view target: software automates production, packaging checks, scheduling, and live feedback loops, while YouTube's algorithm ultimately decides distribution based on viewer satisfaction (CTR, retention, rewatches, and topic demand). No tool can guarantee 1,000,000 views on every video.
