const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function app({ search = "", engine = "native", oneshot = false } = {}) {
  class Element {
    constructor() {
      this.value = "";
      this.children = [];
      this.attributes = {};
      this.listeners = {};
      this.classList = { toggle() {} };
      this.style = {};
    }
    after(node) { this.next = node; }
    set innerHTML(value) { this.html = value; this.children = []; }
    get innerHTML() { return this.html; }
    append(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(event, callback) { this.listeners[event] = callback; }
    removeEventListener(event) { delete this.listeners[event]; }
    blur() { this.focused = false; }
    querySelector() { return this.label ||= new Element(); }
    querySelectorAll() { return this.children; }
    click() { this.listeners.click?.(); }
    focus() { this.focused = true; }
  }
  const elements = new Map();
  const storage = new Map();
  const runs = [];
  class Recognition {
    constructor() { runs.push(this); this.calls = []; }
    start() { this.calls.push("start"); }
    stop() { this.stopped = true; this.calls.push("stop"); }
    abort() { this.calls.push("abort"); }
  }
  const modes = ["word", "sentence"].map((mode) => {
    const element = new Element();
    element.dataset = { mode };
    return element;
  });
  const document = {
    hidden: false,
    listeners: {},
    querySelectorAll: () => modes,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    createElement: () => new Element(),
    addEventListener(event, callback) { this.listeners[event] = callback; }
  };
  const context = vm.createContext({
    document,
    navigator: { userAgent: "iPad", platform: "MacIntel", maxTouchPoints: 5 },
    window: {
      SpeechRecognition: Recognition,
      speechSynthesis: { getVoices: () => [], cancel() {}, addEventListener() {} },
      location: { hostname: "cbrnlee.github.io" },
      localStorage: {
        getItem: (key) => storage.get(key) || null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key)
      }
    },
    location: { search },
    setTimeout, clearTimeout,
    crypto: { randomUUID: () => `test-${storage.size}-${runs.length}` }
  });
  const files = ["recognition-session.js", ...(oneshot ? ["safari-oneshot.js"] : []), "keyboard-dictation.js", "app.js"];
  for (const filename of files) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", filename), "utf8"), context);
  }
  const engineChoice = elements.get("engineChoice");
  const defaultEngine = engineChoice.value;
  if (engine) {
    engineChoice.value = engine;
    engineChoice.listeners.change();
  }
  return {
    elements, runs, document, modes, defaultEngine,
    history: () => JSON.parse(storage.get("malrang-speech-history-v1") || "[]")
  };
}

function result(text, alternatives = []) {
  return Object.assign([text, ...alternatives].map((transcript) => ({ transcript })), { isFinal: true });
}

test("iPad UI waits for ready and saves one history entry; choosing another result edits that entry", () => {
  const t = app();
  const record = t.elements.get("recordButton");
  record.click();
  assert.match(t.elements.get("statusText").textContent, /마이크를 준비/);
  const run = t.runs[0];
  run.onstart();
  assert.match(t.elements.get("statusText").textContent, /지금 말해요/);
  run.onresult({ results: [result("토기", ["토끼"])] });
  record.click();
  run.onend();
  assert.equal(t.history().length, 1);
  assert.equal(t.elements.get("speakButton").disabled, false);
  const choices = t.elements.get("recognitionChoiceList").children;
  choices[1].click();
  assert.equal(t.elements.get("transcriptOutput").textContent, "토끼");
  assert.equal(t.history().length, 1);
  assert.equal(t.history()[0].text, "토끼");
  choices[0].click();
  assert.equal(t.history()[0].text, "토기");
});

test("app keeps an actionable permission error after end and does not create a history entry", () => {
  const t = app();
  t.elements.get("recordButton").click();
  const run = t.runs[0];
  const end = run.onend;
  run.onerror({ error: "not-allowed" });
  end();
  assert.match(t.elements.get("statusText").textContent, /권한/);
  assert.equal(t.elements.get("recordButton").disabled, false);
  assert.equal(t.history().length, 0);
});

test("clear while waiting for a final result does not restore or record discarded text", () => {
  const t = app();
  t.elements.get("recordButton").click();
  const run = t.runs[0];
  run.onstart();
  run.onresult({ results: [result("지워요")] });
  t.elements.get("recordButton").click();
  t.elements.get("clearButton").click();
  assert.equal(t.history().length, 0);
  assert.equal(t.elements.get("transcriptOutput").textContent, "여기에 들은 말이 나타나요.");
  assert.equal(t.elements.get("speakButton").disabled, true);
});

test("keyboard dictation can save and read back text without starting browser recognition", () => {
  const t = app();
  t.elements.get("dictationButton").click();
  assert.equal(t.elements.get("dictationPanel").hidden, false);
  assert.equal(t.elements.get("dictationInput").focused, true);
  const input = t.elements.get("dictationInput");
  input.value = "아이패드로 말했어요";
  input.listeners.input();
  assert.equal(t.elements.get("saveDictationButton").disabled, false);
  t.elements.get("saveDictationButton").click();
  assert.equal(t.runs.length, 0);
  assert.equal(t.history()[0].text, "아이패드로 말했어요");
  assert.equal(t.history()[0].source, "dictation");
  assert.equal(t.elements.get("transcriptOutput").textContent, "아이패드로 말했어요");
  assert.equal(t.elements.get("speakButton").disabled, false);
  assert.equal(t.elements.get("dictationPanel").hidden, true);
  assert.equal(input.value, "");
});

test("a visibility change during iPad startup does not cancel the pending microphone request", () => {
  const t = app();
  t.elements.get("recordButton").click();
  t.document.hidden = true;
  t.document.listeners.visibilitychange?.();
  assert.equal(t.runs[0].stopped, undefined);
  t.elements.get("clearButton").click();
});

test("iPad sentence play joins two listening rounds into one history entry", () => {
  const t = app();
  t.modes[1].click();
  t.elements.get("recordButton").click();
  const first = t.runs[0];
  assert.equal(first.continuous, false);
  first.onstart();
  first.onresult({ results: [result("저는 토끼가 좋아요")] });
  first.onend();
  const second = t.runs[1];
  second.onstart();
  second.onresult({ results: [result("바나나도 좋아요")] });
  t.elements.get("recordButton").click();
  second.onend();
  assert.equal(t.history().length, 1);
  assert.equal(t.history()[0].text, "저는 토끼가 좋아요 바나나도 좋아요");
  assert.equal(t.elements.get("transcriptOutput").textContent, "저는 토끼가 좋아요 바나나도 좋아요");
});

test("iPad: the second tap works after the first word finished by itself", async () => {
  const t = app();
  const record = t.elements.get("recordButton");
  t.modes[0].click();
  record.click();
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [Object.assign([{ transcript: "토끼" }], { isFinal: false })] });
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.equal(t.history()[0].text, "토끼");
  assert.equal(t.runs[0].stopped, true, "the finished request is stopped gently");
  record.click();
  assert.equal(t.runs.length, 1, "waits until Safari has closed the first request");
  t.runs[0].onend();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.runs.length, 2);
  t.runs[1].onstart();
  t.runs[1].onresult({ results: [result("바나나")] });
  record.click();
  t.runs[1].onend();
  assert.equal(t.history().length, 2);
});

test("?debug=1 shows what the recognizer did on screen", () => {
  const t = app({ search: "?debug=1" });
  const box = t.elements.get("livePreview").next;
  assert.ok(box, "debug box is shown under the preview");
  t.elements.get("recordButton").click();
  t.runs[0].onstart();
  t.runs[0].onresult({ results: [result("토끼")] });
  assert.match(box.textContent, /말 시작/);
  assert.match(box.textContent, /start 1/);
  assert.match(box.textContent, /result ✓토끼/);
});

test("iPad starts with Apple keyboard dictation: the tap opens the keyboard and a pause saves the words", async () => {
  const t = app({ engine: "keyboard" });
  const record = t.elements.get("recordButton");
  const catcher = t.elements.get("voiceCatcher");
  assert.equal(t.elements.get("dictationButton").hidden, true, "no separate memo box");
  record.click();
  assert.equal(catcher.focused, true, "keyboard opens inside the tap");
  assert.match(t.elements.get("statusText").textContent, /🎤/);
  assert.equal(t.runs.length, 0, "Safari's web recognizer is not used");
  catcher.value = "토\uFFFC";
  catcher.listeners.input();
  assert.equal(t.elements.get("transcriptOutput").textContent, "토");
  catcher.value = "토끼";
  catcher.listeners.input();
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal(catcher.focused, false, "keyboard closes by itself");
  assert.equal(catcher.value, "");
  assert.equal(t.history().length, 1);
  assert.equal(t.history()[0].text, "토끼");
  assert.equal(t.elements.get("transcriptOutput").textContent, "토끼");

  record.click();
  assert.equal(catcher.focused, true, "the second tap works the same way");
  catcher.value = "바나나";
  catcher.listeners.input();
  record.click();
  assert.equal(t.history().length, 2);
  assert.equal(t.history()[0].text, "바나나");
});

test("iPad dictation: closing the keyboard without words explains where the microphone is", async () => {
  const t = app({ engine: "keyboard" });
  t.elements.get("recordButton").click();
  t.elements.get("voiceCatcher").listeners.blur();
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(t.history().length, 0);
  assert.match(t.elements.get("statusText").textContent, /🎤/);
  assert.match(t.elements.get("livePreview").textContent, /받아쓰기 활성화/);
});

test("iPad defaults to Safari recognition used the simple way, and every tap works", async () => {
  const t = app({ oneshot: true, engine: undefined });
  assert.equal(t.defaultEngine, "native");
  const record = t.elements.get("recordButton");
  for (const word of ["토끼", "바나나", "무지개"]) {
    record.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const recognition = t.runs.at(-1);
    assert.deepEqual(recognition.calls, ["abort", "start"]);
    recognition.onstart();
    recognition.onresult({ results: [result(word)] });
    recognition.onend();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.deepEqual(t.history().map((entry) => entry.text), ["무지개", "바나나", "토끼"]);
});
