# Meeting Notes — Local Stealth Transcription

A Chrome extension + Docker backend that captures Google Meet audio **locally** using Whisper, without joining the call as a bot. No data leaves your machine.

## Features

- 🎙️ **Stealth capture** — Uses Chrome's `tabCapture` API, invisible to other participants
- 🔒 **100% local** — Whisper runs on your machine, audio never leaves localhost
- 📝 **Auto-transcription** — Faster-whisper (small model, CPU) transcribes in real time
- 💾 **Crash-safe** — Audio auto-saves to disk every ~30s; recoverable on any failure
- 🚀 **Kiro-powered analysis** — Process transcripts to extract topics, context, and next steps
- 🗑️ **One-click cleanup** — Clear all meetings from the side panel

## Architecture

```
Chrome Extension (MV3 Side Panel)
    ↓ WebSocket (PCM 16kHz mono)
Docker Backend (FastAPI + faster-whisper)
    ↓ SQLite + WAV files
Manual Processing (Kiro Crew)
    ↓ Structured summary
Side Panel UI (topics, context, next steps)
```

## Quick Start

### 1. Run the backend (Docker)

```bash
# Pull from DockerHub
docker pull xodacream/meeting-notes:latest
docker run -d --name meeting-notes-backend \
  -p 127.0.0.1:8765:8765 \
  -v ./data:/app/data \
  -e DATA_DIR=/app/data \
  -e WHISPER_MODEL=small \
  --memory=3g \
  --restart unless-stopped \
  xodacream/meeting-notes:latest

# Or build locally
docker build -t meeting-notes-backend ./backend
docker run -d --name meeting-notes-backend \
  -p 127.0.0.1:8765:8765 \
  -v ./data:/app/data \
  -e DATA_DIR=/app/data \
  -e WHISPER_MODEL=small \
  --memory=3g \
  --restart unless-stopped \
  meeting-notes-backend
```

### 2. Load the Chrome extension

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right toggle)
3. Click **Load unpacked**
4. Select the `extension/` directory from this repo

### 3. Record a meeting

1. Join a Google Meet call in Chrome
2. **Click the Meeting Notes extension icon** in the toolbar (this activates capture permissions)
3. The side panel opens — click **⏺ Start Recording**
4. When done, click **⏹ Stop & Transcribe**
5. Click **🚀 Process with Kiro** to generate the structured summary

## How Processing Works

Processing is manual via [Kiro Crew](https://kirocrew.dev). When you click "Process with Kiro":
1. The meeting is marked as `processing`
2. Tell Kiro to process the pending transcript
3. Kiro reads the transcript, extracts topics/context/next steps, and posts the result back

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/meetings` | List all meetings |
| GET | `/api/meetings/:id` | Get meeting detail + transcript + summary |
| PUT | `/api/meetings/:id/title` | Update meeting title |
| POST | `/api/meetings/:id/process` | Mark for processing |
| POST | `/api/meetings/:id/summary` | Save processed summary |
| POST | `/api/meetings/:id/recover` | Re-transcribe from saved WAV |
| POST | `/api/meetings/transcribe-pending` | Transcribe next pending meeting |
| DELETE | `/api/meetings` | Clear all meetings + audio files |
| WS | `/ws/record` | Audio streaming endpoint |

## Whisper Model Options

| Model | RAM | Speed | Accuracy |
|-------|-----|-------|----------|
| tiny | ~400MB | Fastest | Basic |
| small | ~1GB | Fast | Good for Spanish |
| medium | ~2.5GB | Moderate | Best accuracy |

Set with: `WHISPER_MODEL=small` (default)

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `WHISPER_MODEL` | `small` | Whisper model size |
| `DATA_DIR` | `/app/data` | Where to store DB + audio files |

## Project Structure

```
meeting-notes/
├── backend/
│   ├── app.py              ← FastAPI + WebSocket + Whisper
│   ├── kiro_processor.py   ← Processing prompt templates
│   ├── Dockerfile
│   └── requirements-docker.txt
├── extension/
│   ├── manifest.json       ← Chrome MV3 manifest
│   ├── background.js       ← Service worker (tabCapture)
│   ├── sidepanel.html      ← Side panel UI
│   ├── sidepanel.js        ← Capture + UI logic
│   ├── audio-processor.js  ← AudioWorklet (PCM conversion)
│   ├── content.js          ← Meet page detection
│   └── icons/              ← Extension icons
├── data/                   ← Runtime data (gitignored)
├── docker-compose.yml
└── README.md
```

## Important Notes

- **Must click extension icon first**: In Chrome MV3, `activeTab` permission is only granted when you click the extension icon. Do this on the Meet tab before recording.
- **Audio persists on crash**: If the browser/backend crashes, audio is saved to `data/recording_N.wav` and can be recovered via `POST /api/meetings/:id/recover`.
- **Max audio loss**: ~30 seconds (flush interval).

## License

MIT
