// Free Korean speech recognition that runs inside the browser: OpenAI Whisper (base) through
// transformers.js. The voice never leaves the device. The model (about 140MB) is downloaded
// once from Hugging Face and then cached by the browser.
//
// Flow: the app records the microphone itself, detects when the child starts and stops
// talking, and only then lets Whisper turn the recorded speech into text.
const WHISPER_LIBRARY = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1/dist/transformers.min.js";
const WHISPER_MODEL = "onnx-community/whisper-base";
const WHISPER_RATE = 16000;

let whisperPipelinePromise = null;
let whisperProgressListener = null;

function loadWhisper() {
  if (whisperPipelinePromise) return whisperPipelinePromise;
  whisperPipelinePromise = (async () => {
    const library = await import(WHISPER_LIBRARY);
    library.env.allowLocalModels = false;
    const files = new Map();
    let shown = 0;
    const progress_callback = (event) => {
      // Only the two large model files matter for the percentage; never let it go backwards.
      if (event.status !== "progress" || !event.total || event.total < 1e6) return;
      files.set(event.file, [event.loaded, event.total]);
      let loaded = 0;
      let total = 0;
      for (const [done, size] of files.values()) {
        loaded += done;
        total += size;
      }
      shown = Math.max(shown, loaded / Math.max(total, 1.2e8));
      whisperProgressListener?.(shown);
    };
    const cpu = { device: "wasm", dtype: { encoder_model: "q8", decoder_model_merged: "q8" } };
    let gpu = false;
    try {
      gpu = Boolean(navigator.gpu && await navigator.gpu.requestAdapter());
    } catch (error) { /* No graphics acceleration: use the processor. */ }
    if (gpu) {
      try {
        // The heavy listening part runs on the graphics chip, the short text part on the processor.
        return await library.pipeline("automatic-speech-recognition", WHISPER_MODEL, {
          device: { encoder_model: "webgpu", decoder_model_merged: "wasm" },
          dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
          progress_callback
        });
      } catch (error) { /* Fall back to the processor below. */ }
    }
    return library.pipeline("automatic-speech-recognition", WHISPER_MODEL, { ...cpu, progress_callback });
  })().catch((error) => {
    whisperPipelinePromise = null;
    throw error;
  });
  return whisperPipelinePromise;
}

async function whisperTranscribe(audio) {
  const recognizer = await loadWhisper();
  const seconds = audio.length / WHISPER_RATE;
  const output = await recognizer(audio, {
    language: "korean",
    task: "transcribe",
    max_new_tokens: Math.min(120, Math.ceil(seconds * 10) + 10)
  });
  return output.text || "";
}

// Whisper sometimes invents text on near-silent or very short audio (subtitles, repeated syllables).
function cleanWhisperText(text) {
  let cleaned = String(text || "")
    .replace(/\[[^\]]*\]?|\([^)]*\)?|【[^】]*】?/g, " ")
    .replace(/시청\s*해\s*주셔서\s*감사합니다\.?/g, " ")
    .replace(/구독(과|과 좋아요| 좋아요)?.*(부탁|눌러).*$/g, " ")
    .replace(/(좋아요|구독)와?\s*(알림|구독).*$/g, " ")
    .replace(/MBC\s*뉴스.*$|자막\s*(제공|by).*$|subscribe/gi, " ")
    .replace(/(.)\1{3,}/g, "$1")
    .replace(/(\S+)(\s+\1){2,}/g, "$1")
    .replace(/[-–—_~]{2,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[가-힣A-Za-z0-9]/.test(cleaned)) cleaned = "";
  return cleaned;
}

// Microphone through Web Audio, delivered as 16 kHz mono chunks.
async function openWhisperMicrophone(onSamples) {
  const Context = window.AudioContext || window.webkitAudioContext;
  const context = new Context();
  const resumed = context.resume();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    await resumed;
  } catch (error) {
    context.close().catch(() => {});
    throw error;
  }
  const rate = context.sampleRate;
  let phase = 0;
  let sum = 0;
  let count = 0;
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = ({ inputBuffer }) => {
    const input = inputBuffer.getChannelData(0);
    const output = new Float32Array(Math.ceil(input.length * WHISPER_RATE / rate) + 1);
    let length = 0;
    for (const sample of input) {
      sum += sample;
      count += 1;
      phase += WHISPER_RATE;
      if (phase >= rate) {
        output[length++] = sum / count;
        phase -= rate;
        sum = 0;
        count = 0;
      }
    }
    onSamples(output.subarray(0, length));
  };
  source.connect(processor);
  // The output stays silent; connecting it keeps processing active on WebKit.
  processor.connect(context.destination);
  return {
    track: stream.getAudioTracks()[0],
    close() {
      processor.onaudioprocess = null;
      processor.disconnect();
      source.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      context.close().catch(() => {});
    }
  };
}

class WhisperKoreanSession {
  constructor({
    silenceMs = 2000, idleMs = 10000, maxMs = 28000,
    onState, onPreview, onFinish, onProgress = () => {},
    transcribe = whisperTranscribe, openMicrophone = openWhisperMicrophone, preload = loadWhisper
  }) {
    Object.assign(this, { silenceMs, idleMs, maxMs, onState, onPreview, onFinish, onProgress,
      transcribe, openMicrophone, preload });
    this.chunks = [];
    this.samples = 0;
    this.noise = null;
    this.voicedMs = 0;
    this.firstVoice = null;
    this.lastVoice = null;
    this.modelReady = false;
  }

  get elapsedMs() {
    return this.samples / WHISPER_RATE * 1000;
  }

  async start() {
    this.onState("starting");
    whisperProgressListener = (ratio) => this.onProgress(ratio);
    // Start downloading the model at once; recording does not wait for it.
    this.model = Promise.resolve().then(() => this.preload()).then(
      () => { this.modelReady = true; },
      (error) => { this.modelError = error; }
    );
    this.guard = setTimeout(() => this.finish("start-timeout"), 30000);
    try {
      const microphone = await this.openMicrophone((chunk) => this.accept(chunk));
      clearTimeout(this.guard);
      if (this.done || this.ending) {
        microphone.close();
          return;
      }
      this.microphone = microphone;
      if (microphone.track) microphone.track.onended = () => this.stop();
      this.onState(this.modelReady ? "listening" : "loadingModel");
      this.model.then(() => {
        if (!this.done && !this.ending && this.modelReady) this.onState("listening");
      });
    } catch (error) {
      this.finish(error?.name === "NotAllowedError" ? "not-allowed" : "audio-capture");
    }
  }

  // Voice activity: louder than the room's background level for long enough.
  accept(chunk) {
    if (this.done || this.ending || !chunk.length) return;
    this.chunks.push(chunk);
    this.samples += chunk.length;
    let energy = 0;
    for (const sample of chunk) energy += sample * sample;
    const level = Math.sqrt(energy / chunk.length);
    const chunkMs = chunk.length / WHISPER_RATE * 1000;
    // Assume a quiet room at first so a child who talks right away is still detected.
    if (this.noise === null) this.noise = Math.min(level, 0.01);
    const voiced = level > Math.max(0.012, this.noise * 3);
    if (voiced) {
      this.voicedMs += chunkMs;
      if (this.firstVoice === null) this.firstVoice = this.elapsedMs - chunkMs;
      if (this.voicedMs >= 150) this.lastVoice = this.elapsedMs;
    } else {
      this.noise = this.noise * 0.95 + level * 0.05;
      if (this.lastVoice === null) {
        this.voicedMs = Math.max(0, this.voicedMs - chunkMs);
        if (!this.voicedMs) this.firstVoice = null;
      }
    }
    const heard = this.lastVoice !== null;
    if (heard) {
      if (this.elapsedMs - this.lastVoice >= this.silenceMs) this.stop();
    } else if (this.elapsedMs >= this.idleMs) {
      this.finish("no-speech");
      return;
    }
    if (this.elapsedMs >= this.maxMs) this.stop();
  }

  stop({ discard = false } = {}) {
    if (this.done) return;
    if (discard) {
      this.discarded = true;
      this.finish();
      return;
    }
    if (this.ending) return;
    this.ending = true;
    this.microphone?.close();
    this.microphone = null;
    // If the microphone is still opening, start() closes it when it returns.
    this.process();
  }

  async process() {
    if (this.done || this.processing) return;
    if (this.lastVoice === null) {
      this.finish("no-speech");
      return;
    }
    this.processing = true;
    this.onState("transcribing");
    // Keep a little room before and after the speech so the first and last sounds are not cut.
    const from = Math.max(0, Math.floor((this.firstVoice - 300) / 1000 * WHISPER_RATE));
    const to = Math.min(this.samples, Math.ceil((this.lastVoice + 400) / 1000 * WHISPER_RATE));
    const audio = new Float32Array(Math.max(0, to - from));
    let offset = 0;
    for (const chunk of this.chunks) {
      const start = Math.max(from - offset, 0);
      const end = Math.min(to - offset, chunk.length);
      if (end > start) audio.set(chunk.subarray(start, end), offset + start - from);
      offset += chunk.length;
    }
    this.chunks = [];
    await this.model;
    if (this.done) return;
    if (this.modelError) {
      this.finish("model-load");
      return;
    }
    try {
      const text = cleanWhisperText(await this.transcribe(audio));
      if (this.done) return;
      this.onPreview(text);
      this.finish(text ? "" : "no-speech", text);
    } catch (error) {
      this.finish("transcribe");
    }
  }

  finish(error = "", text = "") {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.guard);
    this.microphone?.close();
    this.microphone = null;
    this.chunks = [];
    whisperProgressListener = null;
    this.onFinish({
      text: this.discarded ? "" : text,
      alternatives: [],
      provisional: false,
      error: this.discarded ? "" : error,
      discarded: Boolean(this.discarded)
    });
  }
}

// Kindergarten words offered as one-tap corrections in word play ("혹시 이 말인가요?").
const KOREAN_WORD_LIST = (
  "토끼 강아지 고양이 곰 사자 호랑이 코끼리 기린 원숭이 여우 늑대 다람쥐 거북이 펭귄 돼지 " +
  "소 말 양 염소 닭 병아리 오리 개구리 나비 벌 개미 물고기 고래 상어 문어 새 부엉이 공룡 " +
  "사과 바나나 딸기 포도 수박 참외 복숭아 귤 오렌지 배 감 레몬 키위 체리 토마토 당근 " +
  "감자 고구마 옥수수 오이 양파 버섯 우유 빵 밥 국 김밥 떡 과자 사탕 아이스크림 케이크 " +
  "빨간색 주황색 노란색 초록색 파란색 남색 보라색 하얀색 검은색 분홍색 " +
  "엄마 아빠 할머니 할아버지 언니 오빠 누나 형 동생 아기 친구 선생님 " +
  "해 달 별 구름 비 눈 바람 무지개 하늘 바다 산 강 나무 꽃 풀 돌 모래 " +
  "자동차 버스 기차 비행기 배 자전거 소방차 경찰차 트럭 " +
  "공 인형 블록 풍선 책 연필 크레파스 가위 풀 종이 가방 우산 신발 모자 옷 의자 책상 시계 컵 " +
  "눈 코 입 귀 손 발 머리 배 " +
  "안녕하세요 고맙습니다 사랑해요 미안해요 좋아요 싫어요 네 아니요"
).split(" ");

const HANGUL_INITIALS = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const HANGUL_VOWELS = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const HANGUL_FINALS = " ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ";
// Sounds children (and Whisper) easily confuse cost half a mistake.
const SIMILAR_SOUNDS = ["ㄱㄲㅋ", "ㄷㄸㅌ", "ㅂㅃㅍ", "ㅈㅉㅊ", "ㅅㅆ", "ㄴㄹ", "ㅗㅜ", "ㅓㅗ", "ㅐㅔ", "ㅡㅜ", "ㅣㅟ", "ㅑㅕ"];

function toJamo(text) {
  const jamo = [];
  for (const character of text.replace(/[^가-힣]/g, "")) {
    const code = character.charCodeAt(0) - 0xac00;
    jamo.push(HANGUL_INITIALS[Math.floor(code / 588)], HANGUL_VOWELS[Math.floor((code % 588) / 28)]);
    if (code % 28) jamo.push(HANGUL_FINALS[code % 28]);
  }
  return jamo;
}

function jamoDistance(first, second) {
  const a = toJamo(first);
  const b = toJamo(second);
  const cost = (x, y) => (x === y ? 0 : SIMILAR_SOUNDS.some((group) => group.includes(x) && group.includes(y)) ? 0.5 : 1);
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + cost(a[i - 1], b[j - 1]));
    }
    row = next;
  }
  return row[b.length] / Math.max(a.length, b.length, 1);
}

function suggestKoreanWords(text, limit = 3) {
  const heard = String(text || "").replace(/[^가-힣]/g, "");
  // Nothing to suggest when the result is already a known word (or too long to be one).
  if (!heard || heard.length > 6 || KOREAN_WORD_LIST.includes(heard)) return [];
  return [...new Set(KOREAN_WORD_LIST)]
    .map((word) => [word, jamoDistance(heard, word)])
    .filter(([, distance]) => distance <= 0.5)
    .sort((first, second) => first[1] - second[1])
    .slice(0, limit)
    .map(([word]) => word);
}

globalThis.WhisperKoreanSession = WhisperKoreanSession;
globalThis.suggestKoreanWords = suggestKoreanWords;
globalThis.cleanWhisperText = cleanWhisperText;
globalThis.loadWhisper = loadWhisper;
