/**
 * Background Service Worker
 * Handles tab identification and WebSocket relay.
 * Audio capture happens in the side panel (has DOM access).
 */

const BACKEND_API_URL = "http://127.0.0.1:8765/api";

// Open side panel when extension icon is clicked
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ tabId: tab.id });
});

// Auto-enable side panel on Google Meet
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.url && tab.url.includes("meet.google.com")) {
    chrome.sidePanel.setOptions({
      tabId,
      path: "sidepanel.html",
      enabled: true,
    });
  }
});

// Message handler from side panel
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case "getTabId":
      // Return the active tab info for capture validation
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          sendResponse({ tabId: tabs[0].id, url: tabs[0].url || "" });
        } else {
          sendResponse({ error: "No active tab" });
        }
      });
      return true;

    case "getCaptureStreamId":
      // Get a media stream ID for the currently active tab.
      // Omitting targetTabId makes Chrome use the tab that granted activeTab
      // via the action click, which is more reliable in MV3.
      chrome.tabCapture.getMediaStreamId(
        message.tabId ? { targetTabId: message.tabId } : {},
        (streamId) => {
          if (chrome.runtime.lastError) {
            const err = chrome.runtime.lastError.message;
            if (err.includes("invoked") || err.includes("activeTab")) {
              sendResponse({ error: "Please click the Meeting Notes extension icon on the toolbar while on the Meet tab, then press Start Recording." });
            } else {
              sendResponse({ error: err });
            }
          } else {
            sendResponse({ streamId });
          }
        }
      );
      return true;

    case "getMeetings":
      fetchMeetings().then((result) => sendResponse(result));
      return true;

    case "getMeeting":
      fetchMeeting(message.meetingId).then((result) => sendResponse(result));
      return true;

    case "processMeeting":
      processMeeting(message.meetingId).then((result) => sendResponse(result));
      return true;
  }
});

async function fetchMeetings() {
  try {
    const resp = await fetch(`${BACKEND_API_URL}/meetings`);
    return await resp.json();
  } catch (err) {
    return { error: "Backend not running. Start with: docker start meeting-notes-backend" };
  }
}

async function fetchMeeting(meetingId) {
  try {
    const resp = await fetch(`${BACKEND_API_URL}/meetings/${meetingId}`);
    return await resp.json();
  } catch (err) {
    return { error: err.message };
  }
}

async function processMeeting(meetingId) {
  try {
    const resp = await fetch(`${BACKEND_API_URL}/meetings/${meetingId}/process`, {
      method: "POST",
    });
    return await resp.json();
  } catch (err) {
    return { error: err.message };
  }
}
