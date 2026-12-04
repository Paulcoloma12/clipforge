# ClipForge

ClipForge finds the clips most likely to go viral and renders them ready to post:

1. **Ingest** – paste a YouTube (or any yt-dlp supported) URL, or upload a local video.
2. **Transcribe** – Groq Whisper transcribes the audio in chunks.
3. **Analyze** – a Groq chat model reads the transcript and scores candidate moments for viral potential, so you get the best 3–5 with hook/score/reason instead of scrubbing the timeline yourself.
4. **Render** – the moments you pick are cut with ffmpeg, reframed to vertical 1080×1920 (or horizontal 1280×720), and finished with burned-in word-by-word captions, a title card, progress bar, punch-in zoom and color/contrast polish. Download the MP4 straight from the page.

Everything runs locally except the two AI calls to Groq. The browser UI is plain HTML/CSS/JS served by the Express server; there is no build step.

## Requirements

- Node.js 20 or newer
- A Groq API key ([console.groq.com/keys](https://console.groq.com/keys)) — not needed in mock mode

ffmpeg, ffprobe and yt-dlp are installed as npm dependencies, so no separate system install is required.

## Install

```bash
npm install
```

npm 11+ blocks dependency install scripts by default, and `ffmpeg-static` needs its postinstall to download the ffmpeg binary. If the install prints a warning about ignored scripts, approve them and rebuild:

```bash
npm install-scripts approve ffmpeg-static youtube-dl-exec
npm rebuild
```

Check that the binaries resolved before running anything heavy — `curl localhost:3000/api/health` reports `ffmpeg`, `ytDlp` and `fonts` status.

## Configuration

Copy `.env.example` to `.env` and fill in what you need. The server reads plain environment variables and does not parse `.env` itself, so load the file when you start it:

```bash
node --env-file=.env server.js
```

| Variable | Purpose |
| --- | --- |
| `GROQ_API_KEY` | Groq API key for transcription and analysis. You can skip it and paste the key into the app's UI instead — it is kept in the browser and sent with each request, never stored on the server. |
| `YTDLP_COOKIES` | Optional path to a Netscape-format cookies file, for age- or region-gated videos. |
| `MOCK_AI` | Set to `1` to stub out all Groq calls, so the full download → render pipeline can be exercised without a key. |

## Run

```bash
npm start          # http://localhost:3000
npm run dev        # same, with auto-restart on file changes
```

To verify the render pipeline end to end without an API key:

```bash
npm run smoke
```

Rendered files and intermediate downloads land in `work/` (git-ignored) and can be cleared from the UI.

## Notes

- Cloud/datacenter IPs are often refused by YouTube ("Sign in to confirm you're not a bot"). Running locally or supplying cookies via `YTDLP_COOKIES` works around that.
- Rendering is CPU-bound: a 20–30 second vertical clip with all effects takes roughly 15–30 seconds.
