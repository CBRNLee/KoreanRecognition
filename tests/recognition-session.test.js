const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../recognition-session.js"), "utf8");

function setup(mode = "sentence", startError = null, isIOS = false) {
  const runs = [];
  const timers = new Map();
  let now = 0;
  let id = 0;
  class Recognition {
    constructor() { runs.push(this); }
    start() { if (startError) throw startError; }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  }
  const context = vm.createContext({
    setTimeout(callback, delay) {
      timers.set(++id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(source, context);
  const states = [];
  const previews = [];
  const finished = [];
  const session = new context.KoreanRecognitionSession({
    Recognition, mode, isIOS,
    onState: (state) => states.push(state),
    onPreview: (text) => previews.push(text),
    onFinish: (result) => finished.push(JSON.parse(JSON.stringify(result)))
  });
  function advance(milliseconds) {
    const until = now + milliseconds;
    while (true) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= until)
        .sort((first, second) => first[1].at - second[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback();
    }
    now = until;
  }
  session.start();
  return { session, runs, states, previews, finished, advance, timers };
}

function result(text, isFinal = true, alternatives = []) {
  return Object.assign([text, ...alternatives].map((transcript) => ({ transcript })), { isFinal });
}

test("listening only starts when the microphone actually starts", () => {
  const t = setup();
  assert.deepEqual(t.states, ["starting"]);
  t.runs[0].onstart();
  assert.deepEqual(t.states, ["starting", "listening"]);
  t.session.stop({ discard: true });
  assert.equal(t.timers.size, 0);
});

test("cumulative results preserve the beginning and do not duplicate revised interim words", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ resultIndex: 0, results: [result("저는", false)] });
  run.onresult({ resultIndex: 0, results: [result("저는 토끼가")] });
  run.onresult({ resultIndex: 1, results: [result("저는 토끼가"), result("좋아", false)] });
  run.onresult({ resultIndex: 1, results: [result("저는 토끼가"), result("좋아요")] });
  t.session.stop();
  run.onend();
  assert.equal(t.finished[0].text, "저는 토끼가 좋아요");
  assert.equal(t.finished[0].provisional, false);
});

test("Safari ends a sentence once without starting another request outside a user gesture", () => {
  const t = setup("sentence", null, true);
  const first = t.runs[0];
  first.onstart();
  first.onresult({ results: [result("오늘은 비가 와요")] });
  first.onend();
  t.advance(10000);
  assert.equal(t.runs.length, 1);
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
  assert.equal(t.finished.length, 1);
  assert.equal(t.timers.size, 0);
});

test("a final word completes without reopening the microphone", () => {
  const t = setup("word");
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("바나나")] });
  t.runs[0].onend();
  t.advance(10000);
  assert.equal(t.runs.length, 1);
  assert.equal(t.finished[0].text, "바나나");
});

test("stop accepts a delayed final result instead of saving the stale interim", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("안녀", false)] });
  t.session.stop();
  run.onresult({ results: [result("안녕하세요")] });
  run.onend();
  assert.equal(t.finished[0].text, "안녕하세요");
  assert.equal(t.finished.length, 1);
});

test("error followed by end preserves the error and never saves twice", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("토끼")] });
  const lateEnd = run.onend;
  run.onerror({ error: "network" });
  lateEnd();
  t.advance(10000);
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].error, "network");
  assert.equal(t.finished[0].text, "토끼");
  assert.equal(t.runs.length, 1);
});

test("a permission error does not automatically retry", () => {
  const t = setup();
  t.runs[0].onerror({ error: "not-allowed" });
  t.advance(20000);
  assert.equal(t.runs.length, 1);
  assert.equal(t.finished[0].error, "not-allowed");
});

test("a synchronous start exception releases the session", () => {
  const t = setup("sentence", { name: "NotAllowedError" });
  assert.equal(t.finished[0].error, "not-allowed");
  assert.equal(t.timers.size, 0);
});

test("discard while stopping cancels delayed results and history output", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("지워주세요")] });
  const lateResult = run.onresult;
  t.session.stop();
  t.session.stop({ discard: true });
  lateResult({ results: [result("남으면 안 돼요")] });
  t.advance(5000);
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].text, "");
  assert.equal(t.finished[0].discarded, true);
});

test("a normal engine end does not abort the completed request or restart it", () => {
  const t = setup();
  t.runs[0].onstart();
  t.runs[0].onend();
  t.session.stop();
  t.advance(10000);
  assert.equal(t.runs.length, 1);
  assert.equal(t.finished.length, 1);
  assert.equal(t.runs[0].aborted, undefined);
});

test("stalled startup and missing stop events cannot leave the microphone button stuck", () => {
  const startup = setup();
  startup.advance(30000);
  assert.equal(startup.finished[0].error, "start-timeout");
  const stop = setup();
  stop.runs[0].onstart();
  stop.session.stop();
  stop.advance(3000);
  assert.equal(stop.finished.length, 1);
  assert.equal(stop.runs[0].aborted, true);
});

test("iPad keeps listening through short pauses and waits for a late start to speak", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  assert.equal(run.continuous, true);
  assert.equal(run.interimResults, true);
  assert.equal(run.maxAlternatives, 1);
  t.advance(14000);
  assert.equal(t.finished.length, 0);
  run.onstart();
  t.advance(9000);
  assert.equal(run.stopped, undefined);
  run.onresult({ results: [result("이제", false)] });
  t.advance(1500);
  run.onresult({ results: [result("이제 말해요", false)] });
  t.advance(1500);
  assert.equal(run.stopped, undefined);
  run.onresult({ results: [result("이제 말해요")] });
  run.onend();
  assert.equal(t.finished[0].text, "이제 말해요");
});

test("a pause after speaking stops listening by itself and keeps what was heard", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("오늘은 비가 와요", false)] });
  t.advance(1999);
  assert.equal(run.stopped, undefined);
  t.advance(1);
  assert.equal(run.stopped, true);
  assert.equal(t.states.at(-1), "finishing");
  run.onresult({ results: [result("오늘은 비가 와요")] });
  run.onend();
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
  assert.equal(t.finished[0].error, "");
});

test("if nobody speaks, listening ends with a no-speech message instead of hanging", () => {
  const t = setup();
  t.runs[0].onstart();
  t.advance(9999);
  assert.equal(t.finished.length, 0);
  t.advance(1);
  assert.equal(t.finished[0].error, "no-speech");
  assert.equal(t.timers.size, 0);
});

test("Safari's repeated growing results are not written twice", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("오늘은"), result("오늘은 비가"), result("오늘은 비가 와요")] });
  t.session.stop();
  run.onend();
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
});

test("an iPad final result may arrive several seconds after the user taps stop", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  run.onstart();
  t.session.stop();
  t.advance(4000);
  assert.equal(t.finished.length, 0);
  run.onresult({ results: [result("마지막 말")] });
  run.onend();
  assert.equal(t.finished[0].text, "마지막 말");
});

test("only alternatives returned by the engine are offered, with full sentence context", () => {
  const t = setup();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("저는"), result("토기가 좋아요", true, ["토끼가 좋아요"])] });
  t.session.stop();
  run.onend();
  assert.deepEqual(t.finished[0].alternatives, ["저는 토끼가 좋아요"]);
});

test("an interim-only result is explicitly marked provisional", () => {
  const t = setup();
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("안녕", false)] });
  t.session.stop();
  t.runs[0].onend();
  assert.equal(t.finished[0].text, "안녕");
  assert.equal(t.finished[0].provisional, true);
});
