// Reuse the prepared decoder for subsequent turns on the same page.
let koreanModelPromise;
function loadKoreanModel() {
  if (koreanModelPromise) return koreanModelPromise;
  koreanModelPromise = new Promise((resolve, reject) => {
    let model;
    let expired = false;
    const fail = () => {
      expired = true;
      clearTimeout(timeout);
      model?.terminate();
      reject(new Error("model-load"));
    };
    const timeout = setTimeout(fail, 180000);
    const initialize = () => {
      if (expired) return;
      try {
        model = new Vosk.Model(new URL("./assets/stt/ko-0.22.tar.gz", document.baseURI).href, -1);
        model.on("error", fail);
        model.on("load", ({ result }) => {
          if (!result) return fail();
          clearTimeout(timeout);
          resolve(model);
        });
      } catch { fail(); }
    };
    if (window.Vosk) return initialize();
    const script = document.createElement("script");
    script.src = "./assets/stt/vosk.js";
    script.onload = initialize;
    script.onerror = fail;
    document.head.append(script);
  }).catch((error) => {
    koreanModelPromise = null;
    throw error;
  });
  return koreanModelPromise;
}

class LocalKoreanSession {
  constructor({ silenceMs = 2000, idleMs = 10000, onState, onPreview, onFinish }) {
    Object.assign(this, { silenceMs, idleMs, onState, onPreview, onFinish });
    this.buffer = [];
    this.words = [];
    this.partial = "";
    this.pending = 0;
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
  }

  async start() {
    this.onState("starting");
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      this.context = new Context();
      const resumed = this.context.resume();
      const microphone = navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      }).then((stream) => {
        if (this.done) stream.getTracks().forEach((track) => track.stop());
        else this.stream = stream;
      });
      this.guard = setTimeout(() => this.finish("start-timeout"), 45000);
      await Promise.all([resumed, microphone]);
      if (this.done) return;
      clearTimeout(this.guard);
      this.rate = this.context.sampleRate;
      this.source = this.context.createMediaStreamSource(this.stream);
      this.processor = this.context.createScriptProcessor(4096, 1, 1);
      this.processor.onaudioprocess = ({ inputBuffer }) => {
        if (this.ending || this.done) return;
        const samples = inputBuffer.getChannelData(0);
        if (this.decoder) this.send(samples);
        else this.buffer.push(samples.slice());
      };
      this.source.connect(this.processor);
      // The output buffer remains silent; connecting it keeps processing active on WebKit.
      this.processor.connect(this.context.destination);
      this.stream.getAudioTracks()[0].onended = () => this.stop();
      this.limit = setTimeout(() => this.stop(), 60000);
      this.onState("loadingModel");
      const model = await loadKoreanModel();
      if (this.done) return;
      this.decoder = new model.KaldiRecognizer(16000);
      this.decoder.on("partialresult", ({ result }) => this.receive(result, false));
      this.decoder.on("result", ({ result }) => this.receive(result, true));
      this.decoder.on("error", () => this.finish("decoder"));
      for (const samples of this.buffer) this.send(samples);
      this.buffer.length = 0;
      if (this.ending) this.flush();
      else {
        this.onState("listening");
        // Nobody spoke at all: release the microphone instead of waiting for the 60 s limit.
        this.idle = setTimeout(() => { if (!this.text()) this.finish("no-speech"); }, this.idleMs);
      }
    } catch (error) {
      this.finish(error.name === "NotAllowedError" ? "not-allowed" :
        error.message === "model-load" ? "model-load" : "audio-capture");
    }
  }

  send(samples) {
    // Keep the hardware clock for capture. Downsample across block boundaries for Kaldi.
    const pcm = new Float32Array(Math.ceil(samples.length * 16000 / this.rate) + 1);
    let length = 0;
    for (const sample of samples) {
      this.sum += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase >= this.rate) {
        pcm[length++] = this.sum / this.count;
        this.phase -= this.rate;
        this.sum = 0;
        this.count = 0;
      }
    }
    this.pending++;
    this.decoder.acceptWaveformFloat(pcm.subarray(0, length), 16000);
  }

  receive(result, final) {
    if (this.done) return;
    if (final) {
      if (result.text?.trim()) this.words.push(result.text.trim());
      if (result.text?.trim() || !this.flushing) this.partial = "";
    } else {
      this.partial = result.partial || "";
    }
    this.onPreview(this.text());
    if (this.text()) clearTimeout(this.idle);
    if (this.flushing) return this.finish();
    this.pending--;
    if (this.ending) this.flush();
    else if (final && this.words.length) {
      clearTimeout(this.endpoint);
      this.endpoint = setTimeout(() => this.stop(), this.silenceMs);
    } else if (this.partial) clearTimeout(this.endpoint);
  }

  text() {
    return [...this.words, this.partial].filter(Boolean).join(" ")
      .replace(/\[\d+\]/g, "").replace(/\s+/g, " ").trim();
  }

  releaseMicrophone() {
    clearTimeout(this.limit);
    clearTimeout(this.endpoint);
    clearTimeout(this.idle);
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    this.source?.disconnect();
    this.stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    this.context?.close().catch(() => {});
    this.context = null;
  }

  stop({ discard = false } = {}) {
    if (this.done) return;
    if (discard || !this.processor && !this.ending) return this.finish("", discard);
    if (this.ending) return;
    this.ending = true;
    this.releaseMicrophone();
    this.onState("finishing");
    this.flush();
  }

  flush() {
    if (!this.decoder || this.pending || this.flushing) return;
    this.flushing = true;
    this.guard = setTimeout(() => this.finish("decoder"), 10000);
    this.decoder.retrieveFinalResult();
  }

  finish(error = "", discarded = false) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.guard);
    this.releaseMicrophone();
    this.decoder?.remove();
    this.buffer.length = 0;
    this.onFinish({ text: discarded ? "" : this.text(), alternatives: [],
      provisional: Boolean(this.partial), error, discarded });
  }
}
