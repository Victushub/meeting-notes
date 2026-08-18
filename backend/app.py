"""
Meeting Notes Backend — Local transcription + Kiro webhook processing.

Receives audio from Chrome extension via WebSocket,
transcribes with Whisper (small model), persists to SQLite,
and triggers Kiro processing via webhook.
"""

import asyncio
import glob as glob_mod
import json
import os
import tempfile
import wave
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import httpx
import numpy as np
from faster_whisper import WhisperModel
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import create_engine, Column, Integer, String, Text, DateTime
from sqlalchemy.orm import declarative_base, sessionmaker

# --- Config ---
_data_dir = Path(os.environ.get("DATA_DIR", str(Path(__file__).parent)))
_data_dir.mkdir(parents=True, exist_ok=True)
DB_PATH = _data_dir / "meetings.db"
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small")
KIRO_WEBHOOK_URL = os.environ.get("KIRO_WEBHOOK_URL", "")  # Set after register_hook
SAMPLE_RATE = 16000

# --- Database ---
Base = declarative_base()


class Meeting(Base):
    __tablename__ = "meetings"

    id = Column(Integer, primary_key=True, autoincrement=True)
    title = Column(String, default="Untitled Meeting")
    started_at = Column(DateTime, nullable=False)
    ended_at = Column(DateTime, nullable=True)
    transcript = Column(Text, default="")
    summary = Column(Text, default="")  # JSON: {topics, context, next_steps}
    status = Column(String, default="recording")  # recording | transcribed | processed


engine = create_engine(f"sqlite:///{DB_PATH}", echo=False)
Base.metadata.create_all(engine)
SessionLocal = sessionmaker(bind=engine)

# --- Whisper model (lazy load) ---
_whisper_model = None


def get_whisper_model():
    global _whisper_model
    if _whisper_model is None:
        print(f"[whisper] Loading model '{WHISPER_MODEL}'...")
        _whisper_model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
        print(f"[whisper] Model loaded.")
    return _whisper_model


# --- App ---
app = FastAPI(title="Meeting Notes", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # Chrome extension origin
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/meetings")
def list_meetings():
    db = SessionLocal()
    try:
        meetings = db.query(Meeting).order_by(Meeting.started_at.desc()).all()
        return [
            {
                "id": m.id,
                "title": m.title,
                "started_at": m.started_at.isoformat(),
                "ended_at": m.ended_at.isoformat() if m.ended_at else None,
                "status": m.status,
                "has_summary": bool(m.summary),
            }
            for m in meetings
        ]
    finally:
        db.close()


@app.delete("/api/meetings")
def clear_all_meetings():
    """Delete all meeting records and associated audio files."""
    db = SessionLocal()
    try:
        count = db.query(Meeting).count()
        db.query(Meeting).delete()
        db.commit()

        # Delete audio files from disk
        for pattern in ("recording_*.raw", "recording_*.wav"):
            for f in glob_mod.glob(str(_data_dir / pattern)):
                try:
                    os.unlink(f)
                except OSError:
                    pass

        return {"ok": True, "deleted": count}
    finally:
        db.close()


@app.get("/api/meetings/{meeting_id}")
def get_meeting(meeting_id: int):
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if not m:
            raise HTTPException(404, "Meeting not found")
        return {
            "id": m.id,
            "title": m.title,
            "started_at": m.started_at.isoformat(),
            "ended_at": m.ended_at.isoformat() if m.ended_at else None,
            "status": m.status,
            "transcript": m.transcript,
            "summary": json.loads(m.summary) if m.summary else None,
        }
    finally:
        db.close()


@app.put("/api/meetings/{meeting_id}/title")
def update_title(meeting_id: int, payload: dict):
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if not m:
            raise HTTPException(404, "Meeting not found")
        m.title = payload.get("title", m.title)
        db.commit()
        return {"ok": True}
    finally:
        db.close()


@app.post("/api/meetings/{meeting_id}/process")
async def process_meeting(meeting_id: int):
    """Mark meeting for Kiro processing. Kiro's cron picks it up."""
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if not m:
            raise HTTPException(404, "Meeting not found")
        if not m.transcript:
            raise HTTPException(400, "No transcript available")

        m.status = "processing"
        db.commit()
        return {"ok": True, "status": "processing", "meeting_id": m.id}
    finally:
        db.close()


@app.post("/api/meetings/{meeting_id}/summary")
def save_summary(meeting_id: int, payload: dict):
    """Called by Kiro webhook response to save processed summary."""
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if not m:
            raise HTTPException(404, "Meeting not found")
        m.summary = json.dumps(payload.get("summary", {}), ensure_ascii=False)
        m.status = "processed"
        db.commit()
        return {"ok": True}
    finally:
        db.close()


@app.websocket("/ws/record")
async def websocket_record(websocket: WebSocket):
    """
    WebSocket endpoint for audio streaming from Chrome extension.
    Protocol:
      - Client sends JSON: {"action": "start", "title": "..."} to begin
      - Client sends binary frames (PCM 16-bit 16kHz mono)
      - Client sends JSON: {"action": "stop"} to end

    Safety: audio chunks are flushed to disk every 30s so a crash
    never loses more than 30s of recording.
    """
    await websocket.accept()
    meeting_id: Optional[int] = None
    audio_chunks: list[bytes] = []
    audio_file_path: Optional[Path] = None
    chunks_since_flush = 0
    FLUSH_INTERVAL_CHUNKS = 120  # ~30s at 4096 samples/chunk @ 16kHz

    def _flush_to_disk():
        """Append current chunks to the WAV file on disk."""
        nonlocal audio_chunks, chunks_since_flush
        if not audio_file_path or not audio_chunks:
            return
        raw = b"".join(audio_chunks)
        with open(audio_file_path, "ab") as f:
            f.write(raw)
        audio_chunks = []
        chunks_since_flush = 0

    def _finalize_wav():
        """Add WAV header to the raw PCM file so it's playable. Atomic write."""
        if not audio_file_path:
            return None
        wav_path = audio_file_path.with_suffix(".wav")
        tmp_path = audio_file_path.with_suffix(".wav.tmp")
        # If raw file exists with data, convert it
        if audio_file_path.exists() and audio_file_path.stat().st_size > 0:
            raw_data = audio_file_path.read_bytes()
            with wave.open(str(tmp_path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)  # 16-bit
                wf.setframerate(SAMPLE_RATE)
                wf.writeframes(raw_data)
            os.replace(str(tmp_path), str(wav_path))
            audio_file_path.unlink(missing_ok=True)
            return wav_path
        # If wav already exists (prior finalization), just return it
        if wav_path.exists() and wav_path.stat().st_size > 0:
            return wav_path
        return None

    try:
        while True:
            data = await websocket.receive()

            if "text" in data:
                msg = json.loads(data["text"])
                action = msg.get("action")

                if action == "start":
                    # Create meeting record
                    db = SessionLocal()
                    meeting = Meeting(
                        title=msg.get("title", f"Meeting {datetime.now().strftime('%Y-%m-%d %H:%M')}"),
                        started_at=datetime.now(timezone.utc),
                        status="recording",
                    )
                    db.add(meeting)
                    db.commit()
                    meeting_id = meeting.id
                    db.close()

                    # Prepare disk file for auto-save
                    audio_file_path = _data_dir / f"recording_{meeting_id}.raw"
                    audio_file_path.write_bytes(b"")  # Create empty
                    audio_chunks = []
                    chunks_since_flush = 0

                    await websocket.send_json({"event": "started", "meeting_id": meeting_id})

                elif action == "stop" and meeting_id:
                    # Flush remaining chunks to disk
                    _flush_to_disk()
                    # Finalize WAV
                    wav_path = _finalize_wav()

                    # FIX #1: Transcribe OUTSIDE of DB session to avoid holding it open
                    # FIX #3: Timeout on transcription
                    # FIX #4: Wrap in try/except for failure handling
                    try:
                        transcript = await asyncio.wait_for(
                            transcribe_from_file(wav_path),
                            timeout=1800,
                        )
                    except asyncio.TimeoutError:
                        print(f"[ws] Transcription timed out for meeting {meeting_id}")
                        transcript = ""
                        _status = "failed"
                    except Exception as e:
                        print(f"[ws] Transcription failed for meeting {meeting_id}: {e}")
                        transcript = ""
                        _status = "failed"
                    else:
                        _status = "transcribed"

                    # Now open DB to persist result
                    db = SessionLocal()
                    m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
                    if m:
                        m.transcript = transcript
                        m.ended_at = datetime.now(timezone.utc)
                        m.status = _status
                        db.commit()
                    db.close()

                    await websocket.send_json({
                        "event": "transcribed",
                        "meeting_id": meeting_id,
                        "transcript_length": len(transcript),
                    })
                    meeting_id = None

            elif "bytes" in data and meeting_id:
                audio_chunks.append(data["bytes"])
                chunks_since_flush += 1

                # Auto-flush to disk every ~30s
                if chunks_since_flush >= FLUSH_INTERVAL_CHUNKS:
                    _flush_to_disk()

    except Exception as exc:
        # ANY error (WebSocketDisconnect, RuntimeError, etc.)
        # Do NOT transcribe here — just save audio to disk and mark for later processing.
        # Transcription happens via /recover endpoint or the cron.
        print(f"[ws] Connection ended: {type(exc).__name__}: {exc}")
        if meeting_id:
            try:
                _flush_to_disk()
                # Check if raw file has data; finalize to WAV
                if audio_file_path and audio_file_path.exists() and audio_file_path.stat().st_size > 0:
                    _finalize_wav()

                db = SessionLocal()
                m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
                if m:
                    m.ended_at = datetime.now(timezone.utc)
                    m.status = "needs_transcription"
                    db.commit()
                db.close()
                print(f"[ws] Meeting {meeting_id} saved to disk, marked needs_transcription")
            except Exception as inner_err:
                print(f"[ws] Error during disconnect recovery: {inner_err}")


async def transcribe_from_file(wav_path: Optional[Path]) -> str:
    """Transcribe a WAV file using faster-whisper."""
    if not wav_path or not wav_path.exists() or wav_path.stat().st_size == 0:
        return ""

    loop = asyncio.get_event_loop()
    model = get_whisper_model()

    def _transcribe():
        # FIX #9: Catch uncaught exceptions from faster-whisper
        try:
            segments, _info = model.transcribe(
                str(wav_path),
                language="es",
                task="transcribe",
                vad_filter=True,
            )
            return " ".join(segment.text.strip() for segment in segments)
        except Exception as e:
            print(f"[whisper] Transcription error: {e}")
            return ""

    transcript = await loop.run_in_executor(None, _transcribe)
    return transcript


async def transcribe_audio(chunks: list[bytes]) -> str:
    """Legacy fallback: transcribe from in-memory chunks."""
    if not chunks:
        return ""
    # Save to temp file and use file-based transcription
    tmp_path = _data_dir / "_tmp_transcribe.raw"
    tmp_path.write_bytes(b"".join(chunks))
    wav_path = tmp_path.with_suffix(".wav")
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(tmp_path.read_bytes())
    tmp_path.unlink(missing_ok=True)
    transcript = await transcribe_from_file(wav_path)
    wav_path.unlink(missing_ok=True)
    return transcript


@app.post("/api/meetings/{meeting_id}/recover")
async def recover_meeting(meeting_id: int):
    """
    Attempt to recover a stuck meeting by transcribing
    any saved audio file on disk.
    """
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if not m:
            raise HTTPException(404, "Meeting not found")

        # FIX #6: Validate status — don't re-transcribe or touch active recordings
        if m.status in ("transcribed", "processed"):
            raise HTTPException(400, "Already transcribed")
        if m.status == "recording":
            raise HTTPException(400, "Meeting is still recording — stop it first")

        # Look for raw or wav files
        raw_path = _data_dir / f"recording_{meeting_id}.raw"
        wav_path = _data_dir / f"recording_{meeting_id}.wav"

        if wav_path.exists() and wav_path.stat().st_size > 0:
            transcript = await transcribe_from_file(wav_path)
        elif raw_path.exists() and raw_path.stat().st_size > 0:
            # Convert raw to wav first
            with wave.open(str(wav_path), "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(SAMPLE_RATE)
                wf.writeframes(raw_path.read_bytes())
            raw_path.unlink(missing_ok=True)
            transcript = await transcribe_from_file(wav_path)
        else:
            raise HTTPException(404, "No audio file found for this meeting")

        m.transcript = transcript
        m.ended_at = m.ended_at or datetime.now(timezone.utc)
        m.status = "transcribed"
        db.commit()
        return {"ok": True, "transcript_length": len(transcript)}
    finally:
        db.close()


@app.on_event("startup")
def fix_stuck_meetings():
    """On startup, mark any 'recording' meetings that have WAV files as needs_transcription."""
    db = SessionLocal()
    try:
        stuck = db.query(Meeting).filter(Meeting.status.in_(["recording"])).all()
        for m in stuck:
            wav_path = _data_dir / f"recording_{m.id}.wav"
            raw_path = _data_dir / f"recording_{m.id}.raw"
            if wav_path.exists() or raw_path.exists():
                m.status = "needs_transcription"
                m.ended_at = m.ended_at or datetime.now(timezone.utc)
                print(f"[startup] Meeting {m.id} '{m.title}' marked needs_transcription")
            else:
                m.status = "failed"
                m.ended_at = m.ended_at or datetime.now(timezone.utc)
                print(f"[startup] Meeting {m.id} '{m.title}' marked failed (no audio)")
        db.commit()
    finally:
        db.close()


@app.post("/api/meetings/transcribe-pending")
async def transcribe_pending():
    """Transcribe ONE meeting in needs_transcription status. Called by cron."""
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.status == "needs_transcription").first()
        if not m:
            return {"ok": True, "message": "No pending meetings"}

        # FIX #2: Concurrency guard — claim the meeting immediately
        meeting_id = m.id
        m.status = "transcribing"
        db.commit()
    finally:
        db.close()

    # Prepare WAV outside DB session
    wav_path = _data_dir / f"recording_{meeting_id}.wav"
    raw_path = _data_dir / f"recording_{meeting_id}.raw"

    if raw_path.exists() and raw_path.stat().st_size > 0 and not wav_path.exists():
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(raw_path.read_bytes())
        raw_path.unlink(missing_ok=True)

    if not wav_path.exists() or wav_path.stat().st_size == 0:
        db = SessionLocal()
        try:
            m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
            if m:
                m.status = "failed"
                db.commit()
        finally:
            db.close()
        return {"ok": False, "error": "No audio file"}

    # FIX #3: Timeout + FIX #4: failure handling
    try:
        transcript = await asyncio.wait_for(
            transcribe_from_file(wav_path),
            timeout=1800,
        )
    except asyncio.TimeoutError:
        print(f"[transcribe-pending] Timeout for meeting {meeting_id}")
        db = SessionLocal()
        try:
            m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
            if m:
                m.status = "failed"
                db.commit()
        finally:
            db.close()
        return {"ok": False, "error": "Transcription timed out"}
    except Exception as e:
        print(f"[transcribe-pending] Error for meeting {meeting_id}: {e}")
        db = SessionLocal()
        try:
            m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
            if m:
                m.status = "failed"
                db.commit()
        finally:
            db.close()
        return {"ok": False, "error": str(e)}

    # Success — persist transcript
    db = SessionLocal()
    try:
        m = db.query(Meeting).filter(Meeting.id == meeting_id).first()
        if m:
            m.transcript = transcript
            m.status = "transcribed"
            db.commit()
        return {"ok": True, "meeting_id": meeting_id, "transcript_length": len(transcript)}
    finally:
        db.close()


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8765)
