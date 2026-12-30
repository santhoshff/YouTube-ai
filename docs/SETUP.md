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
- **Shorts & Videos**: Mark any item as **Short (9:16)** or **Video (16:9)**, or use **+ Quick-add Short or Video** on the Approve tab. YouTube automatically classifies vertical (`9:16`) or square uploads up to **3 minutes (180s)** as Shorts (25–60s loops retain best); there is no Short flag in the API. Reelworks automatically adds `#Shorts`, `Shorts`, and `YouTube Shorts` tags and links to `youtube.com/shorts/<id>`. Extracted Shorts from long scripts can be promoted directly with **Queue as Short**.
- **Video & thumbnail links**: Direct `https://` `.mp4` links, **Google Drive** sharing links, and **Dropbox** sharing links are converted automatically (set sharing to *Anyone with the link*). Optional custom thumbnails (`JPEG`/`PNG`/`WebP`, ≤ 2 MB) are uploaded via `thumbnails.set` on verified channels.
- **Native YouTube scheduling (`publishAt`)**: With **Auto-schedule** ON, approving a video whose planned time is in the future immediately uploads it to YouTube as `private` with `status.publishAt` so YouTube publishes it on time even if cron runs only once a day.
- **Daily upload cap**: Default is `2` uploads/day and configurable from `1` to `6`/day under **Autopilot** (matching Reelworks's 6 daily slots). Since June 2026, YouTube Data API v3 gives default projects a dedicated **100 `videos.insert` calls/day** bucket, **100 `search.list` calls/day**, and **10,000 units/day** for all other endpoints (separate per-channel limits may still apply).
- **Live view sync & 1M-view target tracker**: Uses `youtube.readonly` to sync `views`, `likes`, `comments`, and `privacyStatus` (**Report > Sync live YouTube views** and automatically in `/api/cron` when stale > 30 min). When 10+ posted videos have synced views, Reelworks prioritizes your proven **best posting hour** automatically when picking slots. No software can guarantee 1M views per video—use the **1M Readiness** score, **Retention Analyzer**, and **Outlier Analyzer** to continuously improve hooks, titles, and thumbnails.
- Uploads are **private** unless `YOUTUBE_PRIVACY` is `unlisted` or `public`. As of late 2026, Google's YouTube Data API docs state unverified projects are no longer restricted to private viewing mode within default quota. If any scheduled upload still stays private 15+ minutes past `publishAt`, Reelworks flags it as **Still private** after syncing so you can publish it in YouTube Studio.
- A test-mode Google sign-in expires after 7 days. Publish the consent screen to "In production" to avoid reconnecting weekly.
- The server streams each video through the upload endpoint (limit: 256 MB and 60 seconds).

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a video is attached (or quick-added with a file link, or Autopilot finishes one), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts or schedules on YouTube right after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts or schedules the video on YouTube in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (optional, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC). For continuous runs every 15 minutes:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Either add the same `CRON_SECRET` as a **GitHub Actions repository secret** (`.github/workflows/autopilot.yml` pings `/api/cron` every 15 minutes on public repos for free; optional `REELWORKS_URL` repo variable overrides the default URL), or point a free scheduler like cron-job.org at `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>`.
3. Autopilot syncs live YouTube views, researches topics, writes format-tuned scripts/titles/SEO, extracts Shorts, rings your phone once a video file is attached, and posts or schedules to YouTube right after your OK.
