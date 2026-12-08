const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../recognition-session.js"), "utf8");

function setup(mode = "sentence", startError = null, isIOS = false, options = {}) {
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
    Recognition, mode, isIOS, ...options,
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
  function newSession() {
    const next = new context.KoreanRecognitionSession({
      Recognition, mode, isIOS, ...options,
      onState: (state) => states.push(state),
      onPreview: (text) => previews.push(text),
      onFinish: (result) => finished.push(JSON.parse(JSON.stringify(result)))
    });
    next.start();
    return next;
  }
  return { session, runs, states, previews, finished, advance, timers, newSession };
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

test("iPad keeps listening after a pause by starting the next round, then joins the text", () => {
  const t = setup("sentence", null, true);
  const first = t.runs[0];
  first.onstart();
  first.onresult({ results: [result("저는 토끼가 좋아요")] });
  first.onend();
  assert.equal(t.runs.length, 2);
  assert.equal(t.finished.length, 0);
  const second = t.runs[1];
  second.onstart();
  second.onresult({ results: [result("그리고 바나나도", false)] });
  t.advance(1000);
  second.onresult({ results: [result("그리고 바나나도 좋아요")] });
  second.onend();
  const third = t.runs[2];
  third.onstart();
  t.advance(2000);
  third.onend?.();
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].text, "저는 토끼가 좋아요 그리고 바나나도 좋아요");
  assert.equal(t.finished[0].error, "");
  assert.equal(t.timers.size, 0);
});

test("iPad word play finishes as soon as Safari ends after the word", () => {
  const t = setup("word", null, true, { chainAfterSpeech: false, silenceMs: 1500 });
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("토끼")] });
  t.runs[0].onend();
  assert.equal(t.runs.length, 1);
  assert.equal(t.finished[0].text, "토끼");
});

test("iPad waits for a child who starts talking late instead of ending early", () => {
  const t = setup("word", null, true, { chainAfterSpeech: false });
  t.runs[0].onstart();
  t.advance(3000);
  t.runs[0].onend();
  assert.equal(t.finished.length, 0);
  t.runs[1].onstart();
  t.advance(3000);
  t.runs[1].onerror({ error: "no-speech" });
  assert.equal(t.finished.length, 0);
  t.runs[2].onstart();
  t.runs[2].onresult({ results: [result("바나나")] });
  t.runs[2].onend();
  assert.equal(t.finished[0].text, "바나나");
  assert.equal(t.runs.length, 3);
});

test("iPad: nobody speaking across rounds still ends after the idle time", () => {
  const t = setup("sentence", null, true);
  t.runs[0].onstart();
  t.advance(4000);
  t.runs[0].onend();
  t.runs[1].onstart();
  t.advance(6000);
  assert.equal(t.runs[1].stopped, true);
  t.advance(1500);
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].error, "no-speech");
});

test("iPad keeps earlier words if a later round cannot start", () => {
  const t = setup("sentence", null, true);
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("안녕하세요")] });
  t.runs[0].onend();
  t.runs[1].onerror({ error: "not-allowed" });
  assert.equal(t.finished[0].text, "안녕하세요");
  assert.equal(t.finished[0].error, "");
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

test("iPad uses one-shot requests (continuous mode returns no text on iPad Safari)", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  assert.equal(run.continuous, false);
  assert.equal(run.interimResults, true);
  assert.equal(run.maxAlternatives, 1);
  const desktop = setup("sentence", null, false);
  assert.equal(desktop.runs[0].continuous, true);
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
  assert.equal(t.runs[0].stopped, undefined);
  t.advance(1);
  assert.equal(t.runs[0].stopped, true);
  t.runs[0].onend();
  assert.equal(t.finished[0].error, "no-speech");
  assert.equal(t.timers.size, 0);
});

test("a word spoken just as the idle time runs out is still kept", () => {
  const t = setup();
  t.runs[0].onstart();
  t.advance(10000);
  t.runs[0].onresult({ results: [result("무지개")] });
  t.runs[0].onend();
  assert.equal(t.finished[0].text, "무지개");
  assert.equal(t.finished[0].error, "");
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

test("an iPad final result may arrive a little after the user taps stop", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  run.onstart();
  t.session.stop();
  t.advance(2000);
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

test("iPad finishes right after the pause with the words heard, without waiting for Safari", () => {
  const t = setup("sentence", null, true, { silenceMs: 2500 });
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("오늘은 비가 와요", false)] });
  t.advance(2499);
  assert.equal(t.finished.length, 0);
  t.advance(1);
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].text, "오늘은 비가 와요");
  assert.equal(t.finished[0].provisional, false);
  // Stopped gently, never aborted: an aborted iPad request can leave Safari deaf afterwards.
  assert.equal(run.stopped, true);
  assert.equal(run.aborted, undefined);
});

test("iPad: the next tap waits until the last request has really closed", async () => {
  const t = setup("word", null, true, { silenceMs: 1500 });
  const first = t.runs[0];
  first.onstart();
  first.onresult({ results: [result("토끼", false)] });
  t.advance(1500);
  assert.equal(t.finished[0].text, "토끼");
  const next = t.newSession();
  await Promise.resolve();
  assert.equal(t.runs.length, 1, "no new request while Safari is still closing the last one");
  first.onend();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.runs.length, 2);
  t.runs[1].onstart();
  t.runs[1].onresult({ results: [result("바나나", false)] });
  t.advance(1500);
  assert.equal(t.finished[1].text, "바나나");
  assert.equal(next.finished, true);
});

test("iPad: a request that never closes is aborted after 2 seconds so the next tap still works", async () => {
  const t = setup("word", null, true, { silenceMs: 1500 });
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("토끼", false)] });
  t.advance(1500);
  t.newSession();
  t.advance(2000);
  assert.equal(t.runs[0].aborted, true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(t.runs.length, 2);
});

test("debug log lists what Safari did", () => {
  const lines = [];
  const t = setup("word", null, true, { onDebug: (line) => lines.push(line) });
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("토끼", true)] });
  t.session.stop();
  t.runs[0].onend();
  assert.ok(lines.includes("start 1"));
  assert.ok(lines.includes("result ✓토끼"));
  assert.ok(lines.includes("end"));
  assert.ok(lines.some((line) => line.startsWith("finish ok")));
});

test("iPad: tapping stop after speaking shows the text within a moment", () => {
  const t = setup("sentence", null, true);
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("토끼가 좋아요", false)] });
  t.session.stop();
  t.advance(699);
  assert.equal(t.finished.length, 0);
  t.advance(1);
  assert.equal(t.finished[0].text, "토끼가 좋아요");
});
