// iPad/iPhone Safari: listen the same simple way as the "little-talker" app that works well there.
// - The recognizer is made ahead of time (on page load, and again 0.1 s after every use).
// - On "말 시작": abort() anything left over, wait 0.25 s, then start() that prepared recognizer.
// - One request (continuous = false): Safari itself ends it when the child stops talking.
// - Only Safari's confirmed (final) text is used; no timers cut it short and no rounds are joined.
class SafariOneShotSession {
  static prepared = null;

  // Have a fresh recognizer ready before the next tap.
  static prepare(Recognition) {
    if (!Recognition) return null;
    try {
      const recognition = new Recognition();
      recognition.lang = "ko-KR";
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      SafariOneShotSession.prepared = recognition;
    } catch (error) {
      SafariOneShotSession.prepared = null;
    }
    return SafariOneShotSession.prepared;
  }

  constructor({ Recognition, idleMs = 10000, onState, onPreview, onFinish, onDebug }) {
    this.Recognition = Recognition;
    this.idleMs = idleMs;
    this.onState = onState;
    this.onPreview = onPreview;
    this.onFinish = onFinish;
    this.onDebug = onDebug;
    this.recognition = null;
    this.finalText = "";
    this.latestText = "";
    this.finished = false;
    this.discarded = false;
    this.noSpeech = false;
    this.timers = new Map();
  }

  log(line) {
    if (this.onDebug) this.onDebug(line);
  }

  timer(name, delay, callback) {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(callback, delay));
  }

  start() {
    this.onState("starting");
    const recognition = SafariOneShotSession.prepared || SafariOneShotSession.prepare(this.Recognition);
    SafariOneShotSession.prepared = null;
    if (!recognition) {
      this.finish("start-failed");
      return;
    }
    this.recognition = recognition;
    // Clear anything left over, then start a moment later (as the working app does).
    try { recognition.abort(); } catch (error) { /* Nothing was running. */ }
    this.log("abort-then-wait");
    this.timer("begin", 250, () => this.begin());
  }

  begin() {
    if (this.finished) return;
    const recognition = this.recognition;
    recognition.onstart = () => {
      if (this.finished) return;
      this.log("start");
      this.onState("listening");
      // Nobody spoke at all: stop politely instead of waiting forever.
      this.timer("idle", this.idleMs, () => {
        this.noSpeech = true;
        this.stop();
      });
    };
    recognition.onaudiostart = () => this.log("audiostart");
    recognition.onspeechstart = () => this.log("speechstart");
    recognition.onresult = (event) => {
      if (this.finished) return;
      const last = event.results[event.results.length - 1];
      const text = String(last?.[0]?.transcript || "").trim();
      this.log(`result ${last?.isFinal ? "✓" : "…"}${text}`);
      if (!text) return;
      clearTimeout(this.timers.get("idle"));
      this.latestText = text;
      if (last.isFinal) this.finalText = text;
      this.onPreview(text);
    };
    recognition.onerror = (event) => {
      if (this.finished) return;
      this.log(`error ${event.error}`);
      // "aborted" only comes from our own clean-up before starting.
      if (event.error === "aborted") return;
      if (event.error === "no-speech") this.noSpeech = true;
      else this.error = event.error;
    };
    recognition.onend = () => {
      if (this.finished) return;
      this.log("end");
      this.finish();
    };
    try {
      recognition.start();
      this.log("start-called");
      this.timer("startup", 30000, () => this.finish("start-timeout"));
    } catch (error) {
      this.log(`start-failed ${error.name}`);
      this.finish(error.name === "NotAllowedError" ? "not-allowed" : "start-failed");
    }
  }

  text() {
    // Safari's confirmed text; if it never confirmed, what it heard last.
    return (this.finalText || this.latestText).replace(/\s+/g, " ").trim();
  }

  stop({ discard = false } = {}) {
    if (this.finished) return;
    if (discard) {
      this.discarded = true;
      this.finish();
      return;
    }
    if (this.stopping) return;
    this.stopping = true;
    this.onState("finishing");
    clearTimeout(this.timers.get("idle"));
    if (!this.timers.has("startup")) {
      // Tapped again before the microphone even started.
      this.finish();
      return;
    }
    // Safari sends its final text and ends; never leave the button stuck if it does not.
    this.timer("stop", 3000, () => this.finish());
    try { this.recognition.stop(); } catch (error) { this.finish(); }
  }

  finish(error = "") {
    if (this.finished) return;
    this.finished = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    const recognition = this.recognition;
    if (recognition) {
      recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
      recognition.onaudiostart = recognition.onspeechstart = null;
      if (this.discarded || error) {
        try { recognition.abort(); } catch (abortError) { /* Already ended. */ }
      }
    }
    // Make the next recognizer ready, like the working app does after every end.
    setTimeout(() => SafariOneShotSession.prepare(this.Recognition), 100);
    const text = this.discarded ? "" : this.text();
    if (!error && !text && !this.discarded) error = this.error || (this.noSpeech ? "no-speech" : "");
    this.log(`finish ${error || "ok"} ${text}`);
    this.onFinish({
      text,
      alternatives: [],
      provisional: Boolean(text) && !this.finalText,
      error: text ? "" : error,
      discarded: this.discarded
    });
  }
}

globalThis.SafariOneShotSession = SafariOneShotSession;
