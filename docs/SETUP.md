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
- The video must be a **direct `https://` download link** returning a video content-type and `Content-Length` (limit: 256 MB and 60 seconds). Google Drive `/view` share links return a web page and will fail — host finished `.mp4` files on **Cloudflare R2**, **Supabase Storage**, **Backblaze B2**, or **Dropbox** (Reelworks automatically turns `?dl=0` into `?dl=1`).
- **Shorts vs Long-Form Videos**: YouTube automatically treats square (`1:1`) or vertical (`9:16`, up to 1080p) uploads **up to 3 minutes** as Shorts. Marking an item as `SHORT` in Reelworks automatically appends `#Shorts` in the description/tags and uses the `youtube.com/shorts/<id>` link.
- **Native Scheduling (`publishAt`)**: Once approved, if a video's slot is still in the future, tap **Schedule on YouTube** to upload it immediately with `privacyStatus: private` + `publishAt` so YouTube publishes it automatically at the exact slot.
- **Live View Sync (1M Views Target)**: Reelworks uses the existing `youtube.readonly` scope to call `videos.list?part=statistics,status` (only 1 quota unit per 50 videos). Views sync automatically every 6 hours inside Autopilot or anytime from **Report → Sync views from YouTube**.

## 2. Free Manager Ring + In-App Voice Call ($0 forever, recommended)
Needs no Twilio, ElevenLabs, or paid API keys:
1. Open the Reelworks app → **Approve** tab → **Connections** → **Free Manager Ring (ntfy.sh)** → tap **Turn on Free Ring**.
2. Install the free open-source **ntfy** app on your Android phone and subscribe to the topic shown in Connections (tap **Test ring** to verify).
3. Whenever a Short or Video is attached (or created with a direct `.mp4` link), ntfy rings your phone loudly; tapping **Answer Call** opens Meera's voice call inside Reelworks, speaks the details aloud, listens for "Yes / Wait / No" (or button tap), and auto-posts after your OK.

## 3. Paid SIM Phone calls (optional, ElevenLabs + Twilio)
Needs: an ElevenLabs agent, a phone number attached to it, and your own number.
1. ElevenLabs > Agents: create the manager using `docs/manager-agent.md`.
2. Phone numbers: import a Twilio number (or SIP trunk) and attach it to the agent. India has extra rules for outbound calls.
3. Settings > Webhooks: add `https://reelworks-teal.vercel.app/api/hook`, type "post-call transcription", and keep the signing secret.
4. Server variables: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `ELEVENLABS_PHONE_ID`, `MY_PHONE` (like +919876543210), `ELEVENLABS_WEBHOOK_SECRET`.
5. In the app: Autopilot automatically phones you when an edited Short or Video is ready for final approval (or you can tap **Call me about this**).

What a call can do: give your OK (which automatically posts the video to YouTube when all five gates pass in Autopilot mode), or ask for a call-back. A "no" leaves the video unapproved.

## 4. Continuous Autopilot (recommended, 5 minutes)
Vercel Hobby runs `/api/cron` once per day automatically (`0 3 * * *` UTC = 8:30 AM IST, which is before the first 9 AM IST slot). For hands-free posting throughout the day:
1. Set `CRON_SECRET` to a random password in Vercel Environment Variables.
2. Add a free scheduler (like cron-job.org) hitting `https://reelworks-teal.vercel.app/api/cron` with header `Authorization: Bearer <your CRON_SECRET>` (or `?secret=<your CRON_SECRET>`) every 15 minutes.
3. Each Autopilot tick automatically:
   - researches trending topics using real news links and your winning format lessons
   - drafts scripts, titles, thumbnail briefs, and SEO descriptions/tags
   - extracts and (when enabled) auto-queues up to 2 vertical Shorts per long video
   - syncs real YouTube view counts toward your target (default `1,000,000` views per video)
   - rings your phone when a Short or Video has a direct `.mp4` attached
   - auto-posts approved items during prime IST slots (`9am, 12pm, 3pm, 7pm, 9pm`) up to your daily limit (`1–6/day`, respecting YouTube's 10,000-unit daily API quota).

Note on the 1M-view goal: no automation can guarantee 1,000,000 views on every upload. Reelworks maximizes your odds with the 21-formula Hook Scorer, Title + Thumbnail linter, Viral Readiness Score (0–100), Shorts repurposing, Retention CSV analyzer, and real view feedback fed back into every new script and topic search.
