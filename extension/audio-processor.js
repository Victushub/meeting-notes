/**
 * AudioWorklet processor for capturing PCM audio.
 * Runs in a separate audio thread — no main-thread blocking.
 */
class RecordingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._active = true;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        this._active = false;
      }
    };
  }

  process(inputs) {
    if (!this._active) return false;

    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const float32Data = input[0];
      // Convert float32 to int16
      const int16Data = new Int16Array(float32Data.length);
      for (let i = 0; i < float32Data.length; i++) {
        const s = Math.max(-1, Math.min(1, float32Data[i]));
        int16Data[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(int16Data.buffer, [int16Data.buffer]);
    }

    return true; // Keep processor alive
  }
}

registerProcessor("recording-processor", RecordingProcessor);
