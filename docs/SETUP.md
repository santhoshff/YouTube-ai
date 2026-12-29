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
- Instant uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. Google also keeps uploads from unaudited projects private. Make a video public in YouTube Studio, or get the project audited.
- **Native YouTube scheduling (`publishAt`)**: when Auto-schedule is ON and an approved video's slot is in the future, Reelworks uploads it immediately as `private` with `status.publishAt` so YouTube publishes at the exact slot without waiting for Vercel's once-daily cron.
- **Shorts & Long-form**: Shorts automatically append `#Shorts` and the `Shorts` tag on upload (use a 9:16 vertical `.mp4`). Long-form videos extract Short cuts automatically in Autopilot; tap **Queue as Short** in Scripts to turn any extracted clip into a queueable upload.
- **Category ID**: defaults to `28` (Science & Technology). Override with `YOUTUBE_CATEGORY_ID` (e.g. `27` Education, `22` People & Blogs, `24` Entertainment).
- **Live stats sync & 1M-view target**: uses your existing `youtube.readonly` scope (no reconnect needed) to sync `views`, `likes`, `comments`, and publish status every 30 min in Autopilot (or via **Sync stats** in Connections / Report). Winning formats and best hours feed straight back into script and title prompts. Note: no tool can guarantee 1M views per video—Reelworks optimizes every controllable lever (hook, title/thumbnail pairing, SEO, `#Shorts`, cadence, and peak `publishAt` timing), while reach depends on audience CTR, retention, and shares.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The video must be a direct https download link (the file is streamed through the server; the limit is 256 MB and 60 seconds).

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

What a call can do: give your OK (which automatically uploads or schedules the video to YouTube when Autopilot is on), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot every 15 minutes (free)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). This repo includes `.github/workflows/autopilot.yml` to run every 15 minutes for free:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Add the same `CRON_SECRET` in GitHub → Settings → Secrets and variables → Actions (optionally set `REELWORKS_URL` if your domain differs from `https://reelworks-teal.vercel.app`).
3. Until `CRON_SECRET` is set, the workflow safely skips without failing. (You can also point `cron-job.org` at `/api/cron` with `Authorization: Bearer <CRON_SECRET>`.)
4. Autopilot will research topics, draft Short/Video scripts, titles, SEO, and Shorts cuts, ring your phone once an edited `.mp4` link is attached, upload/schedule to YouTube via `publishAt` right after your OK, and sync live views every 30 minutes.
