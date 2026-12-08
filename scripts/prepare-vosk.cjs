// Run once on the upstream vosk-browser 0.0.8 bundle after extracting it.
// The unpacked Korean graph exceeds the size reliably writable in one IDB transaction.
const fs = require("node:fs");
const file = "assets/stt/vosk.js";
const bundle = fs.readFileSync(file, "utf8");
const pattern = /var WorkerFactory = createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'/;
const match = bundle.match(pattern);
if (!match) throw new Error("Unknown Vosk worker bundle");
let worker = Buffer.from(match[1], "base64").toString("utf8");
for (const line of [
  "this.Vosk.FS.mount(this.Vosk.IDBFS, {}, storagePath);",
  "return this.Vosk.syncFilesystem(true);",
  "return this.Vosk.syncFilesystem(false);"
]) {
  if (!worker.includes(line)) throw new Error("Unknown Vosk storage setup");
  worker = worker.replace(line, "");
}
fs.writeFileSync(file, bundle.replace(match[1], Buffer.from(worker).toString("base64")));
