// A session keeps results across short recognition runs, including Safari's early end events.
class KoreanRecognitionSession {
  constructor({ Recognition, mode, onState, onPreview, onFinish }) {
    this.Recognition = Recognition;
    this.mode = mode;
    this.onState = onState;
    this.onPreview = onPreview;
    this.onFinish = onFinish;
    this.completed = [];
    this.results = [];
    this.active = null;
    this.ending = false;
    this.finished = false;
    this.restarts = 0;
    this.timers = new Map();
  }

  timer(name, delay, callback) {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(callback, delay));
  }

  start() {
    this.onState("starting");
    this.timer("limit", 60000, () => this.stop());
    this.startRun();
  }

  startRun() {
    if (this.finished || this.ending) return;
    let recognition;
    try {
      recognition = new this.Recognition();
      recognition.lang = "ko-KR";
      recognition.continuous = this.mode === "sentence";
      recognition.interimResults = true;
      recognition.maxAlternatives = 5;
      this.active = recognition;
      this.results = [];
      this.timer("startup", 12000, () => this.finish("start-timeout"));

      recognition.onstart = () => {
        if (this.finished || recognition !== this.active) return;
        clearTimeout(this.timers.get("startup"));
        if (this.ending) {
          recognition.stop();
          return;
        }
        this.onState("listening");
        this.waitForSpeech();
      };
      recognition.onspeechstart = () => {
        if (!this.finished && !this.ending && recognition === this.active) {
          this.waitForSpeech();
        }
      };
      recognition.onresult = (event) => {
        if (this.finished || recognition !== this.active) return;
        // The result list is cumulative within a run; replace the snapshot, not just resultIndex.
        this.results = Array.from(event.results, (result) => ({
          final: result.isFinal,
          choices: Array.from(result, (choice) => this.normalize(choice.transcript)).filter(Boolean)
        }));
        this.onPreview(this.text());
        if (!this.ending) this.waitForSpeech();
      };
      recognition.onerror = (event) => {
        if (this.finished || recognition !== this.active) return;
        if (this.ending && event.error === "aborted") {
          this.finish();
        } else if (event.error === "no-speech" && this.text()) {
          this.finish();
        } else {
          this.finish(event.error);
        }
      };
      recognition.onend = () => {
        if (this.finished || recognition !== this.active) return;
        this.active = null;
        clearTimeout(this.timers.get("startup"));
        this.completed.push(...this.results);
        this.results = [];
        if (this.ending || (this.mode === "word" && this.text()) || this.restarts >= 5) {
          this.finish();
          return;
        }
        this.restarts += 1;
        this.onState("reconnecting");
        this.timer("restart", 350, () => this.startRun());
      };
      recognition.start();
    } catch (error) {
      const code = error.name === "NotAllowedError" ? "not-allowed" : "start-failed";
      this.finish(code);
    }
  }

  waitForSpeech() {
    this.timer("silence", this.mode === "sentence" ? 8000 : 6000, () => this.stop());
  }

  normalize(text) {
    return String(text || "").replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
  }

  segments() {
    return [...this.completed, ...this.results].filter((result) => result.choices.length);
  }

  text() {
    return this.normalize(this.segments().map((result) => result.choices[0]).join(" "));
  }

  alternatives() {
    const segments = this.segments();
    const best = this.text();
    const alternatives = [];
    for (let index = 0; index < segments.length; index += 1) {
      for (const choice of segments[index].choices.slice(1)) {
        const candidate = this.normalize(segments.map((segment, position) =>
          position === index ? choice : segment.choices[0]).join(" "));
        if (candidate !== best && !alternatives.includes(candidate)) alternatives.push(candidate);
        if (alternatives.length === 4) return alternatives;
      }
    }
    return alternatives;
  }

  stop({ discard = false } = {}) {
    if (this.finished) return;
    if (discard) {
      this.discarded = true;
      this.finish();
      return;
    }
    if (this.ending) return;
    this.ending = true;
    this.discarded = discard;
    for (const timer of this.timers.values()) clearTimeout(timer);
    if (!this.active) {
      this.finish();
      return;
    }
    this.onState("finishing");
    // Wait for Safari's last result after stop(), but never leave the button stuck.
    this.timer("stop", 1800, () => this.finish());
    try {
      this.active.stop();
    } catch (error) {
      this.finish();
    }
  }

  finish(error = "") {
    if (this.finished) return;
    this.finished = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    const active = this.active;
    this.active = null;
    if (active) {
      active.onstart = active.onresult = active.onerror = active.onend = active.onspeechstart = null;
      try { active.abort(); } catch (error) { /* The engine may already have ended. */ }
    }
    this.onFinish({
      text: this.discarded ? "" : this.text(),
      alternatives: this.discarded ? [] : this.alternatives(),
      provisional: this.segments().some((segment) => !segment.final),
      error,
      discarded: Boolean(this.discarded)
    });
  }
}

globalThis.KoreanRecognitionSession = KoreanRecognitionSession;
