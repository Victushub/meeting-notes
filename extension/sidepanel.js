/**
 * Side Panel UI Controller + Audio Capture
 * In MV3, audio capture must happen in a context with DOM access.
 * The side panel has navigator.mediaDevices, so capture lives here.
 */

const BACKEND_WS_URL = "ws://127.0.0.1:8765/ws/record";
const BACKEND_API_URL = "http://127.0.0.1:8765/api";

// --- State ---
let ws = null;
let mediaStream = null;
let audioContext = null;
let playbackCtx = null;
let processor = null;
let isRecording = false;
let currentMeetingId = null;
let timerInterval = null;
let recordingStartTime = null;

// --- Elements ---
const statusBadge = document.getElementById("statusBadge");
const recordBtn = document.getElementById("recordBtn");
const recordingControls = document.getElementById("recordingControls");
const stopBtn = document.getElementById("stopBtn");
const meetingTitle = document.getElementById("meetingTitle");
const timer = document.getElementById("timer");
const meetingsList = document.getElementById("meetingsList");
const mainView = document.getElementById("mainView");
const detailView = document.getElementById("detailView");
const backBtn = document.getElementById("backBtn");
const processBtn = document.getElementById("processBtn");
const detailTitle = document.getElementById("detailTitle");
const detailDate = document.getElementById("detailDate");
const summaryContent = document.getElementById("summaryContent");
const transcriptContent = document.getElementById("transcriptContent");
const clearAllBtn = document.getElementById("clearAllBtn");

// --- Init ---
checkBackendStatus();
loadMeetings();

// --- Backend status ---
async function checkBackendStatus() {
  try {
    const resp = await fetch(`${BACKEND_API_URL}/meetings`);
    if (resp.ok) {
      statusBadge.textContent = "Connected";
      statusBadge.className = "status-badge connected";
      recordBtn.disabled = false;
    }
  } catch {
    statusBadge.textContent = "Backend offline";
    statusBadge.className = "status-badge disconnected";
    recordBtn.disabled = true;
  }
}

// --- Clear all meetings ---
clearAllBtn.addEventListener("click", async () => {
  if (isRecording) { alert('Cannot clear while recording.'); return; }
  if (!confirm("Delete all meeting records? This cannot be undone.")) return;

  try {
    const resp = await fetch(`${BACKEND_API_URL}/meetings`, { method: "DELETE" });
    if (resp.ok) {
      loadMeetings();
    } else {
      alert("Failed to clear meetings");
    }
  } catch (err) {
    alert("Backend offline");
  }
});

// --- Recording (audio capture happens HERE in side panel) ---
recordBtn.addEventListener("click", async () => {
  recordBtn.disabled = true;
  recordBtn.textContent = "⏳ Starting...";

  try {
    // 1. Get the active tab ID
    const tabResp = await sendMessage({ action: "getTabId" });
    if (tabResp.error) throw new Error(tabResp.error);

    // Validate the tab is capturable (not chrome://, edge://, etc.)
    const tabUrl = tabResp.url || "";
    if (!tabUrl.startsWith("http://") && !tabUrl.startsWith("https://")) {
      throw new Error("Cannot capture this page. Navigate to Google Meet or any web page first.");
    }

    // 2. Get a capture stream ID from the background
    const captureResp = await sendMessage({
      action: "getCaptureStreamId",
      tabId: tabResp.tabId,
    });
    if (captureResp.error) throw new Error(captureResp.error);

    // 3. Get the actual MediaStream using the stream ID
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: captureResp.streamId,
        },
      },
    });

    // 4. CRITICAL: Keep tab audio playing for the user.
    // Create an AudioContext at the tab's native sample rate to play through,
    // and a separate one at 16kHz for recording/transcription.
    playbackCtx = new AudioContext();
    if (playbackCtx.state === 'suspended') await playbackCtx.resume();
    const playbackSource = playbackCtx.createMediaStreamSource(mediaStream);
    playbackSource.connect(playbackCtx.destination);

    // 5. Connect WebSocket to backend
    ws = new WebSocket(BACKEND_WS_URL);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error("WebSocket timeout")); }
      }, 5000);
      ws.onopen = () => {
        if (!settled) { settled = true; clearTimeout(timeout); resolve(); }
      };
      ws.onerror = () => {
        if (!settled) { settled = true; clearTimeout(timeout); reject(new Error("Cannot connect to backend WebSocket")); }
      };
    });

    // 6. Send start command
    const title = meetingTitle.value.trim() ||
      `Meeting ${new Date().toLocaleDateString("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
    ws.send(JSON.stringify({ action: "start", title }));

    // Wait for meeting ID
    const startResponse = await new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error("Backend did not respond")); }
      }, 10000);
      ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        if (data.event === "started") {
          if (!settled) { settled = true; clearTimeout(timeout); resolve(data); }
        }
      };
    });

    currentMeetingId = startResponse.meeting_id;

    // 7. Set up RECORDING audio context at 16kHz for Whisper
    audioContext = new AudioContext({ sampleRate: 16000 });
    if (audioContext.state === 'suspended') await audioContext.resume();
    const recSource = audioContext.createMediaStreamSource(mediaStream);

    // Use AudioWorkletNode (modern, no deprecation warning)
    await audioContext.audioWorklet.addModule("audio-processor.js");
    processor = new AudioWorkletNode(audioContext, "recording-processor");

    processor.port.onmessage = (event) => {
      if (!isRecording || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(event.data); // Already int16 ArrayBuffer from worklet
    };

    recSource.connect(processor);
    processor.connect(audioContext.destination);

    isRecording = true;
    showRecordingUI();

    // Handle WS drop during recording
    ws.onclose = () => {
      if (isRecording) {
        statusBadge.textContent = '⚠️ Connection lost';
        statusBadge.className = 'status-badge disconnected';
        cleanup();
        hideRecordingUI();
        loadMeetings();
      }
    };
    ws.onerror = () => {
      if (isRecording) {
        statusBadge.textContent = '⚠️ Connection error';
        statusBadge.className = 'status-badge disconnected';
      }
    };
  } catch (err) {
    alert(`Error: ${err.message}`);
    cleanup();
    resetRecordButton();
  }
});

stopBtn.addEventListener("click", async () => {
  stopBtn.disabled = true;
  stopBtn.textContent = "⏳ Transcribing...";

  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ action: "stop" }));
      await new Promise(r => setTimeout(r, 150));
    }
    isRecording = false;

    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        // Wait for transcription with proper error handling
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            resolve({ event: "timeout" });
          }, 60000); // 60s timeout (not 3 min)

          ws.onmessage = (event) => {
            const data = JSON.parse(event.data);
            if (data.event === "transcribed") {
              clearTimeout(timeout);
              resolve(data);
            }
          };

          ws.onclose = () => {
            clearTimeout(timeout);
            resolve({ event: "closed" });
          };

          ws.onerror = () => {
            clearTimeout(timeout);
            resolve({ event: "error" });
          };
        });
      }
    } catch (err) {
      console.error("Stop error:", err);
    }
  } catch (err) {
    console.error("Stop error:", err);
  }

  cleanup();
  hideRecordingUI();
  loadMeetings();
});

function showRecordingUI() {
  recordBtn.style.display = "none";
  meetingTitle.style.display = "none";
  recordingControls.style.display = "block";
  statusBadge.textContent = "Recording";
  statusBadge.className = "status-badge recording";
  recordingStartTime = Date.now();
  timerInterval = setInterval(updateTimer, 1000);
}

function hideRecordingUI() {
  recordBtn.style.display = "block";
  meetingTitle.style.display = "block";
  meetingTitle.value = "";
  recordingControls.style.display = "none";
  stopBtn.disabled = false;
  stopBtn.textContent = "⏹ Stop & Transcribe";
  statusBadge.textContent = "Connected";
  statusBadge.className = "status-badge connected";
  clearInterval(timerInterval);
  timer.textContent = "00:00:00";
  resetRecordButton();
}

function resetRecordButton() {
  recordBtn.disabled = false;
  recordBtn.textContent = "⏺ Start Recording";
}

function updateTimer() {
  const elapsed = Math.floor((Date.now() - recordingStartTime) / 1000);
  const h = String(Math.floor(elapsed / 3600)).padStart(2, "0");
  const m = String(Math.floor((elapsed % 3600) / 60)).padStart(2, "0");
  const s = String(elapsed % 60).padStart(2, "0");
  timer.textContent = `${h}:${m}:${s}`;
}

function cleanup() {
  isRecording = false;
  currentMeetingId = null;
  if (processor) { processor.port.postMessage("stop"); processor.disconnect(); processor = null; }
  if (audioContext && audioContext.state !== 'closed') { audioContext.close().catch(() => {}); audioContext = null; }
  if (playbackCtx && playbackCtx.state !== 'closed') { playbackCtx.close().catch(() => {}); playbackCtx = null; }
  if (mediaStream) { mediaStream.getTracks().forEach((t) => t.stop()); mediaStream = null; }
  if (ws && ws.readyState !== WebSocket.CLOSED) { ws.close(); ws = null; }
}

// --- Meetings list ---
async function loadMeetings() {
  const meetings = await sendMessage({ action: "getMeetings" });

  if (!meetings || meetings.error) {
    meetingsList.innerHTML = `
      <div class="empty-state">
        <div class="icon">⚠️</div>
        <p>${meetings?.error || "Cannot connect to backend"}</p>
      </div>`;
    return;
  }

  if (!Array.isArray(meetings) || meetings.length === 0) {
    meetingsList.innerHTML = `
      <div class="empty-state">
        <div class="icon">📝</div>
        <p>No meetings yet.<br>Start recording on Google Meet!</p>
      </div>`;
    return;
  }

  meetingsList.innerHTML = meetings
    .map((m) => {
      const date = new Date(m.started_at).toLocaleDateString("es", {
        day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
      });
      const statusLabel = {
        recording: "Recording...",
        needs_transcription: "⚠️ Needs transcription",
        transcribing: "Transcribing...",
        transcribed: "Ready to process",
        processing: "Processing...",
        processed: "✓ Processed",
        failed: "❌ Failed",
      }[m.status] || m.status;

      return `
        <div class="meeting-card" data-id="${m.id}">
          <div class="title">${escapeHtml(m.title)}</div>
          <div class="meta">
            <span>${date}</span>
            <span class="status status-${m.status}">${statusLabel}</span>
          </div>
        </div>`;
    })
    .join("");

  document.querySelectorAll(".meeting-card").forEach((card) => {
    card.addEventListener("click", () => openMeetingDetail(parseInt(card.dataset.id)));
  });
}

// --- Meeting detail ---
async function openMeetingDetail(meetingId) {
  const meeting = await sendMessage({ action: "getMeeting", meetingId });

  if (!meeting || meeting.error) {
    alert(meeting?.error || "Failed to load meeting");
    return;
  }

  detailTitle.textContent = meeting.title;
  detailTitle.dataset.meetingId = meetingId;
  processBtn.dataset.meetingId = meetingId;
  detailDate.textContent = new Date(meeting.started_at).toLocaleString("es");
  transcriptContent.textContent = meeting.transcript || "No transcript";

  if (meeting.status === "transcribed") {
    processBtn.style.display = "block";
    processBtn.textContent = "🚀 Process with Kiro";
    processBtn.disabled = false;
    processBtn.dataset.action = "process";
  } else if (meeting.status === "processing") {
    processBtn.style.display = "block";
    processBtn.textContent = "⏳ Processing...";
    processBtn.disabled = true;
  } else if (meeting.status === "needs_transcription" || meeting.status === "failed") {
    processBtn.style.display = "block";
    processBtn.textContent = "🔄 Transcribe Audio";
    processBtn.disabled = false;
    processBtn.dataset.action = "transcribe";
  } else if (meeting.status === "transcribing") {
    processBtn.style.display = "block";
    processBtn.textContent = "⏳ Transcribing...";
    processBtn.disabled = true;
  } else {
    processBtn.style.display = "none";
  }

  if (meeting.summary) {
    renderSummary(meeting.summary);
  } else {
    summaryContent.innerHTML = "";
  }

  mainView.style.display = "none";
  detailView.classList.add("active");
}

function renderSummary(summary) {
  let html = "";

  if (summary.topics && summary.topics.length) {
    html += `
      <div class="summary-section">
        <h3>📋 Topics Discussed</h3>
        <ul>${summary.topics.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>
      </div>`;
  }

  if (summary.context) {
    html += `
      <div class="summary-section">
        <h3>🎯 Meeting Context</h3>
        <p>${escapeHtml(summary.context)}</p>
      </div>`;
  }

  if (summary.next_steps && summary.next_steps.length) {
    html += `
      <div class="summary-section">
        <h3>➡️ Next Steps</h3>
        <ul>${summary.next_steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>
      </div>`;
  }

  summaryContent.innerHTML = html;
}

backBtn.addEventListener("click", () => {
  detailView.classList.remove("active");
  mainView.style.display = "block";
  loadMeetings();
});

processBtn.addEventListener("click", async () => {
  const meetingId = parseInt(processBtn.dataset.meetingId, 10);
  if (isNaN(meetingId)) return;

  const action = processBtn.dataset.action;

  if (action === "transcribe") {
    // Trigger transcription via /recover endpoint
    processBtn.disabled = true;
    processBtn.textContent = "⏳ Transcribing...";

    try {
      const resp = await fetch(`${BACKEND_API_URL}/meetings/${meetingId}/recover`, { method: "POST" });
      const data = await resp.json();
      if (data.ok) {
        // Reload the meeting detail
        openMeetingDetail(meetingId);
      } else {
        alert(data.error || "Transcription failed");
        processBtn.disabled = false;
        processBtn.textContent = "🔄 Transcribe Audio";
      }
    } catch (err) {
      alert("Backend error: " + err.message);
      processBtn.disabled = false;
      processBtn.textContent = "🔄 Transcribe Audio";
    }
  } else {
    // Process with Kiro
    processBtn.disabled = true;
    processBtn.textContent = "⏳ Sending to Kiro...";

    const resp = await sendMessage({ action: "processMeeting", meetingId });

    if (resp && resp.error) {
      alert(resp.error);
      processBtn.disabled = false;
      processBtn.textContent = "🚀 Process with Kiro";
    } else {
      processBtn.textContent = "⏳ Processing...";
      pollForResult();
    }
  }
});

function pollForResult() {
  const meetingId = parseInt(detailTitle.dataset.meetingId || processBtn.dataset.meetingId);
  const poll = setInterval(async () => {
    const meeting = await sendMessage({ action: "getMeeting", meetingId });
    if (meeting && meeting.status === "processed" && meeting.summary) {
      clearInterval(poll);
      renderSummary(meeting.summary);
      processBtn.style.display = "none";
    }
  }, 3000);
  setTimeout(() => clearInterval(poll), 300000);
}

// --- Helpers ---
function sendMessage(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ error: chrome.runtime.lastError.message });
      } else {
        resolve(resp);
      }
    });
  });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

// Refresh meetings every 30 seconds
setInterval(loadMeetings, 30000);
