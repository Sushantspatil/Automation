// Live dashboard: node agent.mjs dashboard  ->  http://127.0.0.1:4777
// Reads the same JSON files the agents write, so it always shows what actually ran.
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, createReadStream } from "node:fs";
import { join, resolve, extname, relative } from "node:path";
import { spawn, exec } from "node:child_process";
import { ROOT, DATA, cfg, runState, allRuns, hookBank, contentMap, lessons, posted, readJSON, today } from "./store.mjs";
import * as yt from "./youtube.mjs";
import * as tg from "./telegram.mjs";
import { approveLocal } from "./telegram.mjs";

const PROJECT = () => resolve(ROOT, cfg().video.project);
const MIME = { ".jpg": "image/jpeg", ".png": "image/png", ".mp4": "video/mp4" };
const running = new Map(); // cmd -> child process started from the dashboard

function state(date) {
  const runs = allRuns().map((f) => f.replace(".json", ""));
  const d = date || runs.at(-1) || today();
  const s = runState(d);
  delete s.save; delete s.mark; delete s.note;
  const ep = s.episode;
  const sheet = ep && join(PROJECT(), "out/review", ep + ".jpg");
  return {
    date: d, runs, run: s,
    sheet: sheet && existsSync(sheet) ? sheet : null,
    sheetTime: sheet && existsSync(sheet) ? statSync(sheet).mtimeMs : 0,
    hookBank: hookBank.get(), contentMap: contentMap.get(), lessons: lessons.get(), posted: posted.get(),
    replyDrafts: readJSON(join(DATA, "reply-drafts.json"), []),
    discovered: readJSON(join(DATA, "discovered-channels.json"), []),
    keys: { youtubeKey: yt.hasKey(), youtubeLogin: yt.hasOAuth(), telegram: tg.hasTelegram() },
    config: { mode: cfg().research.mode || "browser", channel: cfg().channel, postTime: cfg().publish.postTime, channels: cfg().research.channels, requireApproval: cfg().publish.requireApproval },
    busy: [...running.keys()],
  };
}

// Only serve media from the tech-shorts out/ folder and our data/ folder.
function allowed(p) {
  const abs = resolve(p);
  return [join(PROJECT(), "out"), DATA].some((base) => !relative(base, abs).startsWith("..") && !relative(base, abs).includes(":")) && MIME[extname(abs).toLowerCase()];
}

function media(req, res, p) {
  if (!p || !allowed(p) || !existsSync(p)) { res.writeHead(404); return res.end(); }
  const size = statSync(p).size, type = MIME[extname(p).toLowerCase()];
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (m) {
    const start = +m[1] || 0, end = m[2] ? +m[2] : size - 1;
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    return createReadStream(p, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
  createReadStream(p).pipe(res);
}

const COMMANDS = { plan: ["plan"], run: ["run"], tick: ["tick"] };

export function serve(port = 4777) {
  createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const json = (v, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    try {
      if (u.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(readFileSync(join(ROOT, "lib/dashboard.html"))); }
      if (u.pathname === "/api/state") return json(state(u.searchParams.get("date")));
      if (u.pathname === "/media") return media(req, res, u.searchParams.get("p"));
      if (req.method === "POST" && u.pathname === "/api/approve") {
        const ep = u.searchParams.get("ep");
        if (!/^e\d+$/.test(ep || "")) return json({ error: "bad episode" }, 400);
        approveLocal(ep); return json({ ok: true });
      }
      if (req.method === "POST" && u.pathname === "/api/cmd") {
        const c = u.searchParams.get("c");
        if (!COMMANDS[c]) return json({ error: "unknown command" }, 400);
        if (running.has(c)) return json({ error: c + " already running" }, 409);
        const p = spawn(process.execPath, [join(ROOT, "agent.mjs"), ...COMMANDS[c]], { cwd: ROOT, windowsHide: true, stdio: "ignore" });
        running.set(c, p); p.on("close", () => running.delete(c));
        return json({ ok: true });
      }
      res.writeHead(404); res.end();
    } catch (e) { json({ error: e.message }, 500); }
  }).listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${port}`;
    console.log(`Dashboard: ${url}  (Ctrl+C to stop)`);
    if (!process.env.NO_OPEN) exec(`start "" "${url}"`);
  });

  // Poll Telegram every 5s while dashboard is open so Approve/Edit taps respond immediately
  let lastAutoTick = 0;
  setInterval(async () => {
    if (!tg.hasTelegram() || running.has("tick") || running.has("run") || Date.now() - lastAutoTick < 15000) return;
    for (const f of allRuns().slice(-5)) {
      const s = runState(f.replace(".json", ""));
      if (s.done.includes("cover") && !s.done.includes("publish") && s.episode) {
        try {
          const v = await tg.checkApproval(s.episode);
          if (v === "ok" || v?.startsWith("edit:")) {
            lastAutoTick = Date.now();
            const p = spawn(process.execPath, [join(ROOT, "agent.mjs"), "tick"], { cwd: ROOT, windowsHide: true, stdio: "ignore" });
            running.set("tick", p); p.on("close", () => running.delete("tick"));
            break;
          }
        } catch {}
      }
    }
  }, 5000);
}
