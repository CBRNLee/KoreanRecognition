const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../safari-oneshot.js"), "utf8");

function setup(options = {}) {
  const made = [];
  const timers = new Map();
  let now = 0;
  let id = 0;
  class Recognition {
    constructor() { made.push(this); this.calls = []; }
    start() { this.calls.push("start"); }
    stop() { this.calls.push("stop"); }
    abort() { this.calls.push("abort"); }
  }
  const context = vm.createContext({
    setTimeout(callback, delay) { timers.set(++id, { at: now + delay, callback }); return id; },
    clearTimeout(timer) { timers.delete(timer); }
  });
  vm.runInContext(source, context);
  const states = [];
  const previews = [];
  const finished = [];
  const advance = (milliseconds) => {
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
  };
  context.SafariOneShotSession.prepare(Recognition);
  const session = () => new context.SafariOneShotSession({
    Recognition, ...options,
    onState: (state) => states.push(state),
    onPreview: (text) => previews.push(text),
    onFinish: (result) => finished.push(JSON.parse(JSON.stringify(result)))
  });
  return { made, states, previews, finished, advance, session, context };
}

const results = (...items) => items.map(([text, isFinal]) => Object.assign([{ transcript: text }], { isFinal }));

test("uses the recognizer made ahead: abort, wait 0.25 s, then start one request", () => {
  const t = setup();
  assert.equal(t.made.length, 1, "made on page load");
  const recognition = t.made[0];
  assert.equal(recognition.continuous, false);
  assert.equal(recognition.interimResults, true);
  assert.equal(recognition.lang, "ko-KR");
  t.session().start();
  assert.deepEqual(recognition.calls, ["abort"]);
  t.advance(249);
  assert.deepEqual(recognition.calls, ["abort"]);
  t.advance(1);
  assert.deepEqual(recognition.calls, ["abort", "start"]);
  assert.equal(t.made.length, 1, "no new recognizer at tap time");
});

test("waits for Safari to end by itself and keeps its confirmed text", () => {
  const t = setup();
  t.session().start();
  t.advance(250);
  const recognition = t.made[0];
  recognition.onstart();
  assert.equal(t.states.at(-1), "listening");
  recognition.onresult({ results: results(["토", false]) });
  recognition.onresult({ results: results(["토끼", false]) });
  t.advance(5000);
  assert.equal(t.finished.length, 0, "no timer cuts it short while Safari is still deciding");
  recognition.onresult({ results: results(["토끼", true]) });
  recognition.onend();
  assert.equal(t.finished[0].text, "토끼");
  assert.equal(t.finished[0].provisional, false);
  assert.equal(t.finished[0].error, "");
  assert.deepEqual(t.previews, ["토", "토끼", "토끼"]);
});

test("the second tap works too: a new recognizer is ready 0.1 s after the first ends", () => {
  const t = setup();
  t.session().start();
  t.advance(250);
  t.made[0].onstart();
  t.made[0].onresult({ results: results(["토끼", true]) });
  t.made[0].onend();
  t.advance(100);
  assert.equal(t.made.length, 2);
  t.session().start();
  t.advance(250);
  const second = t.made[1];
  assert.deepEqual(second.calls, ["abort", "start"]);
  second.onstart();
  second.onresult({ results: results(["바나나", true]) });
  second.onend();
  assert.equal(t.finished[1].text, "바나나");
});

test("the aborted event from the clean-up does not end listening", () => {
  const t = setup();
  t.session().start();
  t.advance(250);
  const recognition = t.made[0];
  recognition.onerror({ error: "aborted" });
  recognition.onstart();
  recognition.onresult({ results: results(["무지개", true]) });
  recognition.onend();
  assert.equal(t.finished.length, 1);
  assert.equal(t.finished[0].text, "무지개");
});

test("nobody speaking stops after the idle time with a clear message", () => {
  const t = setup({ idleMs: 10000 });
  t.session().start();
  t.advance(250);
  const recognition = t.made[0];
  recognition.onstart();
  t.advance(10000);
  assert.ok(recognition.calls.includes("stop"));
  recognition.onend();
  assert.equal(t.finished[0].error, "no-speech");
});

test("tapping stop asks Safari to finish and keeps the words it heard", () => {
  const t = setup();
  const session = t.session();
  session.start();
  t.advance(250);
  const recognition = t.made[0];
  recognition.onstart();
  recognition.onresult({ results: results(["선생님 사랑", false]) });
  session.stop();
  assert.ok(recognition.calls.includes("stop"));
  recognition.onresult({ results: results(["선생님 사랑해요", true]) });
  recognition.onend();
  assert.equal(t.finished[0].text, "선생님 사랑해요");
});

test("stop never leaves the button stuck if Safari does not end", () => {
  const t = setup();
  const session = t.session();
  session.start();
  t.advance(250);
  t.made[0].onstart();
  t.made[0].onresult({ results: results(["딸기", false]) });
  session.stop();
  t.advance(3000);
  assert.equal(t.finished[0].text, "딸기");
  assert.equal(t.finished[0].provisional, true);
});

test("clearing throws the words away", () => {
  const t = setup();
  const session = t.session();
  session.start();
  t.advance(250);
  t.made[0].onstart();
  t.made[0].onresult({ results: results(["나비", true]) });
  session.stop({ discard: true });
  assert.equal(t.finished[0].text, "");
  assert.equal(t.finished[0].discarded, true);
});
