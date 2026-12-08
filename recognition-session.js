// One tap on "말 시작" is one listening session that ends by itself after a pause.
// Desktop and Android: a single continuous request.
// iPad/iPhone Safari returns no text at all in continuous mode, so there the session chains
// one-shot requests: each one ends at a pause, and the next starts at once while the child
// may still be talking. The text of every round is kept and joined.
class KoreanRecognitionSession {
  constructor({
    Recognition, isIOS = false, silenceMs = 2000, idleMs = 10000, chainAfterSpeech = true,
    onState, onPreview, onFinish, onDebug
  }) {
    this.Recognition = Recognition;
    this.isIOS = isIOS;
    this.silenceMs = silenceMs;
    this.idleMs = idleMs;
    this.chainAfterSpeech = chainAfterSpeech;
    this.onState = onState;
    this.onPreview = onPreview;
    this.onFinish = onFinish;
    this.onDebug = onDebug;
    this.results = [];
    this.committed = [];
    this.runs = 0;
    this.active = null;
    this.activeStarted = false;
    this.ending = false;
    this.finished = false;
    this.noSpeech = false;
    this.timers = new Map();
  }

  timer(name, delay, callback) {
    clearTimeout(this.timers.get(name));
    this.timers.set(name, setTimeout(callback, delay));
  }

  log(...parts) {
    if (this.onDebug) this.onDebug(parts.join(" "));
  }

  start() {
    this.onState("starting");
    this.timer("limit", 60000, () => this.stop());
    // iPad: a new request that starts while the last one is still closing hears nothing,
    // so wait (briefly) until Safari has really let go of the microphone.
    const closing = KoreanRecognitionSession.closing;
    if (closing) {
      this.log("wait-previous");
      closing.then(() => {
        if (!this.finished && !this.ending) this.startRun();
      });
      return;
    }
    this.startRun();
  }

  startRun() {
    if (this.finished || this.ending) return;
    let recognition;
    this.runs += 1;
    try {
      recognition = new this.Recognition();
      recognition.lang = "ko-KR";
      recognition.continuous = !this.isIOS;
      recognition.interimResults = true;
      recognition.maxAlternatives = this.isIOS ? 1 : 3;
      this.active = recognition;
      this.activeStarted = false;
      this.results = [];
      this.timer("startup", 30000, () => this.finish("start-timeout"));
      this.log("start", this.runs);

      recognition.onaudiostart = () => this.log("audiostart");
      recognition.onspeechstart = () => this.log("speechstart");

      recognition.onstart = () => {
        if (this.finished || recognition !== this.active) return;
        this.activeStarted = true;
        clearTimeout(this.timers.get("startup"));
        if (this.ending) {
          recognition.stop();
          return;
        }
        this.onState("listening");
        if (!this.timers.has("idle") && !this.text()) {
          // Nobody spoke at all: stop politely (late results still count) instead of hanging.
          this.timer("idle", this.idleMs, () => {
            this.noSpeech = true;
            this.stop();
          });
        }
      };
      recognition.onresult = (event) => {
        if (this.finished || recognition !== this.active) return;
        // The result list is cumulative within a request; replace the snapshot, not just resultIndex.
        this.results = Array.from(event.results, (result) => ({
          final: result.isFinal,
          choices: Array.from(result, (choice) => this.normalize(choice.transcript)).filter(Boolean)
        }));
        const text = this.text();
        this.log("result", this.results.map((result) => (result.final ? "✓" : "…") + result.choices[0]).join(" | "));
        this.onPreview(text);
        if (text && !this.ending) {
          // Every new word restarts the countdown; a long enough pause ends listening.
          clearTimeout(this.timers.get("idle"));
          // iPad: Safari's "final" answer can take seconds, so finish at once with what was heard.
          this.timer("silence", this.silenceMs, () => (this.isIOS && this.text() ? this.finish() : this.stop()));
        }
      };
      recognition.onerror = (event) => {
        if (this.finished || recognition !== this.active) return;
        this.log("error", event.error);
        if (this.ending && event.error === "aborted") {
          this.finish();
        } else if (this.isIOS && !this.ending && ["no-speech", "aborted"].includes(event.error)) {
          // A quiet iPad round: treat like a normal end and keep listening.
          this.endRun(recognition);
        } else if (event.error === "no-speech" && this.text()) {
          this.finish();
        } else if (this.runs > 1 && this.text()) {
          // A later round failed; keep what was already heard instead of showing an error.
          this.finish();
        } else {
          this.finish(event.error);
        }
      };
      recognition.onend = () => {
        if (this.finished || recognition !== this.active) return;
        this.log("end");
        this.endRun(recognition);
      };
      recognition.start();
    } catch (error) {
      this.log("start-failed", error.name);
      if (this.runs > 1) {
        this.finish(this.text() ? "" : "no-speech");
        return;
      }
      const code = error.name === "NotAllowedError" ? "not-allowed" : "start-failed";
      this.finish(code);
    }
  }

  endRun(recognition) {
    recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
    recognition.onaudiostart = recognition.onspeechstart = null;
    this.active = null;
    clearTimeout(this.timers.get("startup"));
    const keepListening = this.isIOS && !this.ending &&
      (!this.text() || this.chainAfterSpeech);
    if (!keepListening) {
      this.finish();
      return;
    }
    const heard = this.runText();
    if (heard) this.committed.push(heard);
    this.results = [];
    this.startRun();
  }

  normalize(text) {
    return String(text || "").replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
  }

  segments() {
    return this.results.filter((result) => result.choices.length);
  }

  runText() {
    // Safari can repeat the growing sentence as separate results
    // ("오늘은", "오늘은 비가", ...). Keep only the longest version of such a chain.
    const squash = (value) => value.replace(/\s/g, "");
    const parts = [];
    for (const segment of this.segments()) {
      const current = segment.choices[0];
      const last = parts[parts.length - 1];
      if (last && squash(current).startsWith(squash(last))) parts[parts.length - 1] = current;
      else if (!last || !squash(last).startsWith(squash(current))) parts.push(current);
    }
    return this.normalize(parts.join(" "));
  }

  text() {
    return this.normalize([...this.committed, this.runText()].join(" "));
  }

  alternatives() {
    if (this.committed.length) return [];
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
    for (const timer of this.timers.values()) clearTimeout(timer);
    if (!this.active || (this.runs > 1 && !this.activeStarted)) {
      // Between iPad rounds nothing is listening, so there is nothing left to wait for.
      this.finish();
      return;
    }
    this.onState("finishing");
    // Wait for Safari's last result after stop(), but never leave the button stuck.
    // An iPad round that has heard nothing yet (or a stop because nobody spoke) only gets a short wait.
    // iPad: with words already heard, give the last word only a moment; otherwise a short wait.
    const quietRound = !this.results.length && (this.noSpeech || this.committed.length > 0);
    const wait = !this.isIOS ? 3000 : this.text() ? 700 : quietRound ? 1500 : 2500;
    this.timer("stop", wait, () => this.finish());
    try {
      this.active.stop();
    } catch (error) {
      this.finish();
    }
  }

  release(recognition) {
    recognition.onstart = recognition.onresult = recognition.onaudiostart = recognition.onspeechstart = null;
    if (!this.isIOS) {
      recognition.onerror = recognition.onend = null;
      try { recognition.abort(); } catch (error) { /* The engine may already have ended. */ }
      return;
    }
    // iPad Safari: abort() on a live request can leave speech recognition deaf until the page
    // is reloaded ("only the first try works"). Stop it gently and remember it until it ends.
    let done;
    const closing = new Promise((resolve) => { done = resolve; });
    const settle = () => {
      recognition.onerror = recognition.onend = null;
      clearTimeout(fallback);
      if (KoreanRecognitionSession.closing === closing) KoreanRecognitionSession.closing = null;
      done();
    };
    const fallback = setTimeout(() => {
      this.log("close-timeout");
      try { recognition.abort(); } catch (error) { /* Already gone. */ }
      settle();
    }, 2000);
    recognition.onerror = recognition.onend = settle;
    KoreanRecognitionSession.closing = closing;
    try { recognition.stop(); } catch (error) { settle(); }
  }

  finish(error = "") {
    if (this.finished) return;
    this.finished = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    const active = this.active;
    this.active = null;
    if (active) this.release(active);
    const text = this.discarded ? "" : this.text();
    this.log("finish", error || "ok", text);
    if (!error && this.noSpeech && !text && !this.discarded) error = "no-speech";
    this.onFinish({
      text,
      alternatives: this.discarded ? [] : this.alternatives(),
      // iPad finishes on purpose before Safari confirms, so its text is not flagged as unsure.
      provisional: !this.isIOS && this.segments().some((segment) => !segment.final),
      error,
      discarded: Boolean(this.discarded)
    });
  }
}

// The request that is still closing (iPad), so the next "말 시작" can wait for it.
KoreanRecognitionSession.closing = null;

globalThis.KoreanRecognitionSession = KoreanRecognitionSession;
