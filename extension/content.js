/**
 * Content script — injected into Google Meet pages.
 * Detects when a meeting is active and notifies the extension.
 */

// Notify extension that we're on a Meet page
chrome.runtime.sendMessage({ action: "meetDetected", url: window.location.href });

// Observe DOM for meeting state changes (joined/left)
const observer = new MutationObserver(() => {
  // The "You left the meeting" or end screen
  const endScreen = document.querySelector('[data-call-ended="true"]');
  if (endScreen) {
    chrome.runtime.sendMessage({ action: "meetEnded" });
  }
});

observer.observe(document.body, {
  childList: true,
  subtree: true,
});
