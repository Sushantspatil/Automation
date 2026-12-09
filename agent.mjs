#!/usr/bin/env node
// Bitsnlogic content agent. Usage:
//   node agent.mjs run              daily pipeline (6 AM task): research -> ... -> asks you to approve
//   node agent.mjs tick             every 30 min: approval -> publish, replies, analytics
//   node agent.mjs step <name>      run one agent on today's run (research hooks strategy script factcheck style video framecheck cover approval publish)
//   node agent.mjs plan             only research -> fact-checked script, no video (cheap test)
//   node agent.mjs approve <eNN>    approve without Telegram
//   node agent.mjs replies | analytics | seed | status | login | telegram-id | schedule
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import * as A from "./agents.mjs";
import {
  runState,
  cfg,
  ROOT,
  DATA,
  contentMap,
  hookBank,
  lessons,
  posted,
  allRuns,
  currentRunId,
  newRunId,
  readJSON,
  writeJSON,
  today,
} from "./lib/store.mjs";
import { ask, costSoFar } from "./lib/llm.mjs";
import * as yt from "./lib/youtube.mjs";
import * as tg from "./lib/telegram.mjs";

function withLock(fn) {
  const lockFile = resolve(DATA, "agent.lock");
  if (existsSync(lockFile)) {
    try {
      const { pid, ts } = JSON.parse(readFileSync(lockFile, "utf8"));
      const ageMs = Date.now() - ts;
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {}
      if (alive && ageMs < 20 * 60000) {
        console.log(
          `Another agent process (PID ${pid}) is already running. Skipping.`,
        );
        return;
      }
    } catch {}
  }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  const clean = () => {
    try {
      unlinkSync(lockFile);
    } catch {}
  };
  process.on("exit", clean);
  return Promise.resolve(fn()).finally(clean);
}

const PIPE = [
  "research",
  "hooks",
  "strategy",
  "script",
  "factcheck",
  "style",
  "video",
  "framecheck",
  "cover",
  "approval",
  "publish",
];
const PLAN = PIPE.slice(0, 6);

async function pipeline(steps, id = currentRunId()) {
  const s = runState(id);
  if (!contentMap.get().length) A.seed();
  console.log(
    `Run ${s.date}${s.done.length ? " (resuming after " + s.done.at(-1) + ")" : ""}`,
  );
  for (const step of steps) {
    if (s.done.includes(step)) continue;
    console.log(`> ${step}`);
    s.current = step;
    s.failed = null;
    s.save();
    try {
      await A[step](s);
      s.current = null;
    } catch (e) {
      s.current = null;
      s.failed = step;
      s.note(`${step} FAILED: ${e.message}`);
      await tg
        .notify(
          `Content agent stopped at "${step}": ${e.message.slice(0, 300)}`,
        )
        .catch(() => {});
      process.exitCode = 1;
      return s;
    }
    if (step === "approval" && !s.approved) {
      s.save();
      if (s.editRequest) await applyEdit(s);
      return s; // the 30-min tick picks it up again
    }
    s.mark(step);
  }
  console.log(
    `Done. Claude usage this run: ~$${costSoFar().toFixed(2)} at API list price (covered by your Claude plan when using Claude Code login).`,
  );
  return s;
}

async function applyEdit(s) {
  const note = s.editRequest;
  s.editRequest = null;
  s.asked = false;
  s.save();
  const proj = resolve(ROOT, cfg().video.project);
  const regPath = resolve(proj, "src/registry.json");
  const reg = readJSON(regPath, {});
  const ep = reg[s.episode];
  if (ep) {
    const r = await ask(
      `Update the visual scenes for episode ${s.episode} ("${ep.title}") based on this creator feedback: "${note}".\nCurrent scenes:\n${JSON.stringify(ep.scenes)}\nReturn the updated scenes array (same length ${ep.scenes.length}).`,
      {
        schema: {
          type: "object",
          required: ["scenes"],
          properties: {
            scenes: {
              type: "array",
              items: {
                type: "object",
                required: ["emoji", "label", "highlight", "accent", "chapter"],
                properties: {
                  emoji: { type: "string" },
                  label: { type: "string" },
                  highlight: { type: "string" },
                  accent: { type: "string" },
                  chapter: { type: "string" },
                },
              },
            },
          },
        },
      },
    );
    ep.scenes = r.scenes;
    writeJSON(regPath, reg);
  }
  execFileSync("node", ["scripts/render.mjs", s.episode], {
    cwd: proj,
    stdio: "inherit",
  });
  s.note("edit applied and re-rendered, asking again");
  await A.approval(s);
}

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case "run":
    await withLock(() =>
      pipeline(PIPE, arg === "--new" ? newRunId() : currentRunId()),
    );
    break;
  case "plan": {
    const s = await pipeline(
      PLAN,
      arg === "--new" ? newRunId() : currentRunId(),
    );
    if (s.script)
      console.log(
        "\n" +
          s.script.title +
          "\n" +
          s.script.lines.map((l, i) => `${i}: ${l}`).join("\n"),
      );
    break;
  }
  case "tick": {
    await withLock(async () => {
      // Catch up if PC was off at the scheduled daily time and today has no run yet.
      if (!existsSync(resolve(DATA, "runs", `${today()}.json`))) {
        await pipeline(PIPE, today());
      }
      // Any run from the last 3 days that is waiting for approval or publish.
      for (const f of allRuns().slice(-6)) {
        const id = f.replace(".json", ""),
          s = runState(id);
        if (
          Date.now() - new Date(s.date.slice(0, 10)) < 3 * 864e5 &&
          s.done.includes("cover") &&
          !s.done.includes("publish")
        )
          await pipeline(PIPE, id);
      }
      await A.replies().catch((e) =>
        console.log("  reply failed: " + e.message),
      );
      await A.analytics().catch((e) =>
        console.log("  analytics failed: " + e.message),
      );
    });
    break;
  }
  case "step": {
    const s = runState(currentRunId());
    s.current = arg;
    s.failed = null;
    s.save();
    try {
      await A[arg](s);
      s.current = null;
      s.mark(arg);
    } catch (e) {
      s.current = null;
      s.failed = arg;
      s.note(`${arg} FAILED: ${e.message}`);
      process.exitCode = 1;
    }
    break;
  }
  case "dashboard":
    (await import("./lib/dashboard.mjs")).serve(Number(arg) || 4777);
    break;
  case "approve":
    tg.approveLocal(arg);
    console.log(
      `Approved ${arg}. The next tick (or: node agent.mjs tick) will publish it.`,
    );
    break;
  case "replies":
    await A.replies();
    break;
  case "analytics":
    await A.analytics();
    break;
  case "seed":
    A.seed();
    break;
  case "login":
    await yt.login();
    break;
  case "telegram-id": {
    const r = await (
      await fetch(
        `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getUpdates`,
      )
    ).json();
    const ids = [
      ...new Set(
        (r.result || []).map((u) => u.message?.chat?.id).filter(Boolean),
      ),
    ];
    console.log(
      ids.length
        ? "Put this in .env as TELEGRAM_CHAT_ID=" + ids[0]
        : "Send your bot any message on Telegram first, then run this again.",
    );
    break;
  }
  case "status": {
    const m = contentMap.get();
    console.log(
      `Hook bank: ${hookBank.get().length} | Content map: ${m.length} (${m.filter((x) => x.status === "proven").length} proven, ${m.filter((x) => x.status === "made").length} made) | Lessons: ${lessons.get().length} | Posted by agent: ${posted.get().length}`,
    );
    console.log(
      `Keys: YouTube API ${yt.hasKey() ? "yes" : "NO"} | YouTube login ${yt.hasOAuth() ? "yes" : "NO"} | Telegram ${tg.hasTelegram() ? "yes" : "NO"}`,
    );
    const last = allRuns().at(-1);
    if (last) {
      const s = runState(last.replace(".json", ""));
      console.log(
        `Last run ${s.date}: done ${s.done.join(" > ") || "-"}\n` +
          s.log.slice(-8).join("\n"),
      );
    }
    break;
  }
  case "schedule": {
    const node = process.execPath;
    const mk = (name, sched, sub) => {
      const bat = resolve(DATA, `task-${sub}.cmd`);
      const vbs = resolve(DATA, `task-${sub}.vbs`);
      writeFileSync(
        bat,
        `@echo off\r\ncd /d "${ROOT}"\r\n"${node}" "agent.mjs" ${sub} >> "data\\agent.log" 2>&1\r\n`,
      );
      writeFileSync(
        vbs,
        `CreateObject("WScript.Shell").Run """${bat}""", 0, False\r\n`,
      );
      execFileSync(
        "schtasks",
        [
          "/Create",
          "/F",
          "/TN",
          name,
          "/TR",
          `wscript.exe //B "${vbs}"`,
          ...sched,
        ],
        { stdio: "inherit" },
      );
    };
    mk("Bitsnlogic Agent Daily", ["/SC", "DAILY", "/ST", "10:00"], "run");
    mk("Bitsnlogic Agent Tick", ["/SC", "MINUTE", "/MO", "30"], "tick");
    console.log(
      "Scheduled silently (no cmd popup): daily run at 10:00, tick every 30 min. Log: data/agent.log.",
    );
    break;
  }
  default:
    console.log(readFileSyncHelp());
}
function readFileSyncHelp() {
  return "Commands: run | plan | tick | dashboard | step <name> | approve <eNN> | replies | analytics | seed | status | login | telegram-id | schedule";
}
