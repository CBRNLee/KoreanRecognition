// iPad: Apple's keyboard dictation is the most reliable Korean recognizer there, but a web page
// cannot switch it on by itself. So "말 시작" puts the cursor in an invisible input, which opens
// the keyboard; the child taps the keyboard's microphone and speaks. The words dictation types
// are shown and saved like any other recording, and a pause ends it by itself.
class KeyboardDictationSession {
  constructor({ input, silenceMs = 2000, idleMs = 30000, onState, onPreview, onFinish, onDebug }) {
    this.input = input;
    this.silenceMs = silenceMs;
    this.idleMs = idleMs;
    this.onState = onState;
    this.onPreview = onPreview;
    this.onFinish = onFinish;
    this.onDebug = onDebug;
    this.finished = false;
    this.discarded = false;
    this.timers = new Map();
    this.handlers = {
      input: () => this.changed(),
      compositionend: () => this.changed(),
      // The keyboard was closed: dictation may still type its last word, so wait a moment.
      blur: () => this.timer("blur", 500, () => this.finish())
    };
  }

  log(line) {
    if (this.onDebug) this.onDebug(line);
  }

  timer(name, delay, callback) {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(callback, delay));
  }

  text() {
    // While dictation is still working, iOS puts a placeholder character (U+FFFC) in the text.
    return String(this.input.value || "").replace(/￼/g, "").replace(/\s+/g, " ").trim();
  }

  start() {
    this.input.value = "";
    for (const [name, handler] of Object.entries(this.handlers)) this.input.addEventListener(name, handler);
    // Must run inside the tap itself, or iPad will not open the keyboard.
    this.input.focus();
    this.log("keyboard-open");
    this.onState("dictating");
    this.timer("idle", this.idleMs, () => this.finish());
  }

  changed() {
    if (this.finished) return;
    const text = this.text();
    this.log(`typed ${text}`);
    this.onPreview(text);
    clearTimeout(this.timers.get("blur"));
    if (!text) return;
    clearTimeout(this.timers.get("idle"));
    // Every new word restarts the countdown; a long enough pause ends listening.
    this.timer("silence", this.silenceMs, () => this.finish());
  }

  stop({ discard = false } = {}) {
    if (discard) this.discarded = true;
    this.finish();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const [name, handler] of Object.entries(this.handlers)) this.input.removeEventListener(name, handler);
    const text = this.discarded ? "" : this.text();
    this.input.value = "";
    // Closing the keyboard also ends dictation.
    this.input.blur();
    this.log(`finish ${text}`);
    this.onFinish({
      text,
      alternatives: [],
      provisional: false,
      error: text || this.discarded ? "" : "no-dictation",
      discarded: this.discarded
    });
  }
}

globalThis.KeyboardDictationSession = KeyboardDictationSession;
