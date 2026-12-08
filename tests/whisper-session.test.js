const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../whisper-speech.js"), "utf8");
const RATE = 16000;
const CHUNK = 1600; // 100 ms

function setup(options = {}) {
  const context = vm.createContext({ setTimeout, clearTimeout, navigator: {}, window: {} });
  vm.runInContext(source, context);
  const states = [];
  const finished = [];
  const heard = [];
  let feed = null;
  let closed = 0;
  let resolveModel;
  const model = new Promise((resolve) => { resolveModel = resolve; });
  const session = new context.WhisperKoreanSession({
    silenceMs: 2000,
    idleMs: 10000,
    onState: (state) => states.push(state),
    onPreview: () => {},
    onFinish: (result) => finished.push(JSON.parse(JSON.stringify(result))),
    openMicrophone: async (onSamples) => {
      feed = onSamples;
      return { close: () => { closed += 1; } };
    },
    preload: () => (options.modelFails ? Promise.reject(new Error("offline")) : model),
    transcribe: async (audio) => {
      heard.push(audio.length);
      if (options.transcribeFails) throw new Error("boom");
      return options.text ?? "오늘은 비가 와요";
    },
    ...options.session
  });
  const push = (milliseconds, level) => {
    for (let time = 0; time < milliseconds; time += 100) {
      feed(new Float32Array(CHUNK).fill(level).map((value, index) => (index % 2 ? value : -value)));
    }
  };
  return { context, session, states, finished, heard, push, resolveModel, closed: () => closed };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("records speech, stops by itself after the pause, then writes the text", async () => {
  const t = setup();
  await t.session.start();
  assert.equal(t.states.at(-1), "loadingModel");
  t.push(500, 0.002);
  t.push(1200, 0.2);
  t.push(1900, 0.002);
  assert.equal(t.finished.length, 0);
  t.push(200, 0.002);
  assert.equal(t.closed(), 1);
  assert.equal(t.states.at(-1), "transcribing");
  t.resolveModel();
  await settle();
  await settle();
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
  assert.equal(t.finished[0].error, "");
  // Only the speech plus a little margin is sent, not the leading silence.
  assert.ok(t.heard[0] < (500 + 1200 + 2000) / 1000 * RATE);
  assert.ok(t.heard[0] >= 1200 / 1000 * RATE);
});

test("nobody speaking ends with a no-speech message and never runs Whisper", async () => {
  const t = setup();
  t.resolveModel();
  await t.session.start();
  await settle();
  t.push(10000, 0.003);
  assert.equal(t.finished[0].error, "no-speech");
  assert.equal(t.heard.length, 0);
});

test("a single click or bump is not treated as speech", async () => {
  const t = setup();
  t.resolveModel();
  await t.session.start();
  t.push(100, 0.3);
  t.push(9900, 0.002);
  assert.equal(t.finished[0].error, "no-speech");
});

test("pressing stop right after speaking transcribes immediately", async () => {
  const t = setup();
  t.resolveModel();
  await t.session.start();
  t.push(800, 0.15);
  t.session.stop();
  await settle();
  await settle();
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
});

test("clearing while transcribing discards the result", async () => {
  const t = setup();
  await t.session.start();
  t.push(800, 0.15);
  t.session.stop();
  t.session.stop({ discard: true });
  t.resolveModel();
  await settle();
  await settle();
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].discarded, true);
  assert.equal(t.finished[0].text, "");
});

test("a model download failure is reported clearly", async () => {
  const t = setup({ modelFails: true });
  await t.session.start();
  t.push(800, 0.15);
  t.session.stop();
  await settle();
  await settle();
  assert.equal(t.finished[0].error, "model-load");
});

test("invented subtitles and repeated syllables are removed", () => {
  const { context } = setup();
  const clean = context.cleanWhisperText;
  assert.equal(clean(" 오늘은 비가 와요."), "오늘은 비가 와요.");
  assert.equal(clean("시청해주셔서 감사합니다."), "");
  assert.equal(clean("[Subscribe]"), "");
  assert.equal(clean("(끝)"), "");
  assert.equal(clean("댓댓댓댓댓댓댓"), "댓");
  assert.equal(clean("토끼 토끼 토끼 토끼"), "토끼");
  assert.equal(clean("- - - - - -"), "");
});

test("an empty transcription is shown as no speech instead of an empty record", async () => {
  const t = setup({ text: "시청해주셔서 감사합니다." });
  t.resolveModel();
  await t.session.start();
  t.push(800, 0.15);
  t.session.stop();
  await settle();
  await settle();
  assert.equal(t.finished[0].text, "");
  assert.equal(t.finished[0].error, "no-speech");
});

test("word play suggests the kindergarten word that sounds closest", () => {
  const { context } = setup();
  const suggest = context.suggestKoreanWords;
  assert.equal(suggest("투키")[0], "토끼");
  assert.equal(suggest("두께")[0], "토끼");
  assert.ok(suggest("파란아").includes("바나나"));
  assert.ok(suggest("사가").includes("사과"));
  assert.equal(suggest("토끼").length, 0);
  assert.equal(suggest("바나나.").length, 0);
  assert.equal(suggest("오늘은 비가 많이 와서 우산을 썼어요").length, 0);
});
