// The 12 agents from the reel, adapted to Bitsnlogic (YouTube Shorts, code-drawn "box world" videos).
// Each agent reads/writes the shared JSON store, so any step can be re-run on its own.
import { readFileSync, existsSync, writeFileSync, statSync, mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { ask, work } from "./lib/llm.mjs";
import { cfg, ROOT, DATA, hookBank, contentMap, lessons, posted, readJSON, writeJSON } from "./lib/store.mjs";
import * as yt from "./lib/youtube.mjs";
import * as tg from "./lib/telegram.mjs";

const prompt = (name, vars) =>
  readFileSync(join(ROOT, "prompts", name + ".md"), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const P = () => resolve(ROOT, cfg().video.project); // tech-shorts folder
const scriptsPath = () => join(P(), "src/scripts.json");
const words = (lines) => lines.join(" ").replace(/\[([^|\]]+)\|[^\]]+\]/g, "$1").split(/\s+/).filter(Boolean).length;
const shown = (lines) => lines.map((l, i) => `${i}: ${l}`).join("\n");

// 1. RESEARCH: last N uploads of each niche channel -> outliers (views >= multiple x that channel's median)
// mode "browser": Claude opens YouTube in Chrome and reads the numbers off the pages (no API key needed).
// mode "api": YouTube Data API (needs YT_API_KEY).
export async function research(s) {
  const c = cfg().research;
  if ((c.mode || "browser") === "browser") return researchBrowser(s);
  if (!yt.hasKey()) { s.note("research: no YT_API_KEY, skipped (strategy will use the content map only)"); s.outliers = []; return; }
  const found = [];
  for (const h of c.channels.filter((x) => !x.includes("REPLACE"))) {
    try {
      const ch = await yt.channelByHandle(h);
      let vids = await yt.lastUploads(ch.uploads, c.lastN);
      if (c.shortsOnly) vids = vids.filter((v) => v.seconds <= c.maxSeconds);
      const norm = median(vids.map((v) => v.views)) || 1;
      for (const v of vids) if (v.views >= norm * c.outlierMultiple) found.push({ ...v, channel: ch.title, multiple: +(v.views / norm).toFixed(1) });
      s.note(`research: ${ch.title}: ${vids.length} videos, normal ${norm.toLocaleString()} views`);
    } catch (e) { s.note(`research: ${h} failed: ${e.message}`); }
  }
  s.outliers = found.sort((a, b) => b.multiple - a.multiple).slice(0, 12);
  s.note(`research: ${s.outliers.length} outliers: ` + s.outliers.slice(0, 4).map((o) => `"${o.title}" ${o.multiple}x`).join(", "));
}

const discoveredPath = () => join(DATA, "discovered-channels.json");
const channelStatsPath = () => join(DATA, "channel-stats.json");
const ourPerformance = () => {
  const st = readJSON(channelStatsPath(), null);
  if (!st) return "(unknown yet)";
  const s = [...st.shorts].sort((a, b) => b.views - a.views);
  return `Our normal is ${st.median} views. Best: ` + s.slice(0, 5).map((v) => `"${v.title}" ${v.multiple}x`).join("; ") +
    ". Worst: " + s.slice(-3).map((v) => `"${v.title}" ${v.multiple}x`).join("; ");
};
async function researchBrowser(s) {
  const c = cfg().research;
  const shots = join(DATA, "research-shots", s.date);
  mkdirSync(shots, { recursive: true });
  const mcp = join(DATA, "mcp-browser.json");
  const args = [join(ROOT, "node_modules/@playwright/mcp/cli.js"), "--browser", "chrome", "--isolated", "--viewport-size", "1280,1000",
    "--output-dir", shots, "--image-responses", "omit"];
  if (!c.showBrowser) args.push("--headless");
  writeJSON(mcp, { mcpServers: { playwright: { command: process.execPath, args } } });
  const known = c.channels.filter((x) => !x.includes("REPLACE"));
  const discovered = readJSON(discoveredPath(), []);
  const channels = [...new Set([...known, ...discovered.filter((d) => d.keep !== false).map((d) => d.handle)])];
  s.note(`research: opening YouTube in Chrome (${channels.length} channels, ${c.searches.length} searches)...`);
  const r = await ask(prompt("research", { channel: cfg().channel, myChannel: cfg().myChannel, niche: cfg().niche, multiple: c.outlierMultiple, lastN: c.lastN,
    channels: channels.join(", ") || "(none yet, skip step 1)", searches: c.searches.map((x) => `"${x}"`).join(", "),
    maxDiscover: c.maxDiscover, maxPages: c.maxPages,
    made: contentMap.get().filter((m) => m.status === "made").map((m) => m.topic).join("; ") }), {
    model: cfg().models.research || cfg().models.text, mcpConfig: mcp, allow: "mcp__playwright", cwd: shots,
    system: "You are a careful YouTube research analyst operating a real web browser. Report only numbers you actually saw on the page.",
    schema: { type: "object", required: ["ownShorts", "outliers", "channelsChecked", "discovered"], properties: {
      ownShorts: { type: "array", items: { type: "object", required: ["title", "views"], properties: { title: { type: "string" }, views: { type: "integer" }, url: { type: "string" } } } },
      outliers: { type: "array", items: { type: "object", required: ["title", "url", "channel", "views", "channelNormal"], properties: {
        title: { type: "string", description: "exact title as shown, nothing added" }, url: { type: "string" }, channel: { type: "string" }, views: { type: "integer" },
        channelNormal: { type: "integer", description: "median views of that channel's recent Shorts" },
        onTopic: { type: "boolean", description: "true only if the topic fits our niche (a tech/everyday-object 'why/how' explainer); false for vlogs, gadget unboxings, prayers, memes" },
        note: { type: "string", description: "your remarks, e.g. why it worked; never put remarks in title" } } } },
      channelsChecked: { type: "array", items: { type: "object", required: ["handle", "shortsSeen", "median"], properties: { handle: { type: "string" }, shortsSeen: { type: "integer" }, median: { type: "integer" } } } },
      discovered: { type: "array", items: { type: "object", required: ["handle", "why"], properties: { handle: { type: "string" }, why: { type: "string" } } } } } } });
  const off = r.outliers.filter((o) => o.onTopic === false).length;
  if (off) s.note(`research: dropped ${off} off-topic outliers`);
  // Trust the channel medians it measured over a per-outlier number (guards against a misread like "1.7" for 1,700).
  const h = (x) => (String(x).match(/@[\w.-]+/) || [String(x)])[0].toLowerCase();
  for (const o of r.outliers) { const ch = r.channelsChecked.find((c) => h(c.handle) === h(o.channel) || String(o.channel).toLowerCase().includes(h(c.handle))); if (ch?.median) o.channelNormal = ch.median; }
  s.outliers = r.outliers.filter((o) => o.views && o.channelNormal >= 50 && o.onTopic !== false).map((o) => ({ ...o, id: (o.url.match(/shorts\/([\w-]{6,})|v=([\w-]{6,})/) || [])
    .slice(1).find(Boolean), multiple: +(o.views / o.channelNormal).toFixed(1) })).filter((o) => o.multiple >= c.outlierMultiple)
    .sort((a, b) => b.multiple - a.multiple).slice(0, 15);
  s.channelsChecked = r.channelsChecked;
  s.shots = readdirSync(shots).filter((f) => /\.(png|jpe?g)$/i.test(f)).map((f) => join(shots, f));
  for (const d of r.discovered) if (!discovered.some((x) => x.handle.toLowerCase() === d.handle.toLowerCase())) discovered.push({ ...d, found: s.date });
  writeJSON(discoveredPath(), discovered);
  if (r.ownShorts?.length) {
    const med = median(r.ownShorts.map((v) => v.views)) || 1;
    writeJSON(channelStatsPath(), { date: s.date, median: med, shorts: r.ownShorts.map((v) => ({ ...v, multiple: +(v.views / med).toFixed(2) })) });
    s.note(`research: our channel: ${r.ownShorts.length} Shorts, normal ${med.toLocaleString()} views, best "${[...r.ownShorts].sort((a, b) => b.views - a.views)[0].title}"`);
  }
  for (const ch of r.channelsChecked) s.note(`research: ${ch.handle}: ${ch.shortsSeen} Shorts, normal ${ch.median.toLocaleString()} views`);
  s.note(`research: ${s.outliers.length} outliers, ${s.shots.length} screenshots, ${r.discovered.length} channels discovered. Top: ` +
    s.outliers.slice(0, 3).map((o) => `"${o.title}" ${o.multiple}x`).join(", "));
}

// 2. HOOK: how each outlier starts -> hook bank
export async function hooks(s) {
  if (!s.outliers?.length) return s.note("hooks: no outliers today, bank unchanged");
  const bank = hookBank.get();
  const r = await ask(prompt("hooks", { niche: cfg().niche,
    outliers: s.outliers.map((o) => `- "${o.title}" (${o.channel}, ${o.views.toLocaleString()} views, ${o.multiple}x normal) ${o.description?.slice(0, 160) || ""}`).join("\n"),
    bank: bank.slice(-40).map((b) => "- " + b.hook).join("\n") || "(empty)" }), {
    schema: { type: "object", required: ["hooks"], properties: { hooks: { type: "array", items: { type: "object", required: ["hook", "type", "sourceTitle", "topic"],
      properties: { hook: { type: "string" }, type: { type: "string" }, sourceTitle: { type: "string" }, topic: { type: "string", description: "the underlying topic, 2-6 words" } } } } } } });
  const add = r.hooks.map((h) => { const o = s.outliers.find((x) => x.title === h.sourceTitle) || {}; return { ...h, views: o.views, multiple: o.multiple, added: s.date }; });
  hookBank.set([...bank, ...add]);
  const map = contentMap.get();
  for (const h of add) if (!map.some((m) => m.topic.toLowerCase() === h.topic.toLowerCase()))
    map.push({ topic: h.topic, status: "proven", proof: `${h.sourceTitle} (${h.multiple}x)`, added: s.date });
  contentMap.set(map);
  s.note(`hooks: +${add.length} hooks in the bank (${bank.length + add.length} total)`);
}

// 3. STRATEGY: content map + lessons + outliers -> today's topic
export async function strategy(s) {
  const map = contentMap.get();
  const r = await ask(prompt("strategy", { channel: cfg().channel, niche: cfg().niche, audience: cfg().audience,
    map: map.map((m) => `- [${m.status}] ${m.topic}${m.proof ? " | proof: " + m.proof : ""}`).join("\n"),
    lessons: lessons.get().map((l) => "- " + l.lesson).join("\n") || "(none yet)",
    outliers: (s.outliers || []).map((o) => `- ${o.title} (${o.multiple}x)`).join("\n") || "(no research today)", ours: ourPerformance() }), {
    schema: { type: "object", required: ["topic", "angle", "twist", "why"], properties: { topic: { type: "string" }, angle: { type: "string" }, twist: { type: "string" }, why: { type: "string" } } } });
  s.topic = r;
  const m = map.find((x) => x.topic.toLowerCase() === r.topic.toLowerCase());
  if (m) m.status = "today"; else map.push({ topic: r.topic, status: "today", added: s.date });
  contentMap.set(map);
  s.note(`strategy: "${r.topic}" because ${r.why}`);
}

// 4 + 5. SCRIPT -> FACT CHECK loop (a flagged claim sends it back for a rewrite)
export async function script(s, feedback = "") {
  const bank = hookBank.get();
  const hook = feedback && s.script ? { hook: s.script.hook, type: s.script.hookType }
    : bank.length ? [...bank].sort((a, b) => (b.multiple || 0) - (a.multiple || 0))[Math.floor(Math.random() * Math.min(5, bank.length))]
    : { hook: "You do this every day. So why does nobody know how it works?", type: "Question" };
  const c = cfg().script;
  const r = await ask(prompt("script", { channel: cfg().channel, topic: s.topic.topic, angle: s.topic.angle, twist: s.topic.twist,
    hook: hook.hook, hookType: hook.type, ...c, lessons: lessons.get().map((l) => "- " + l.lesson).join("\n") || "(none yet)",
    feedback: feedback ? `\nREVISION. Here is the last draft:\n${shown(s.script.lines)}\n\nThe fact checker flagged these. Change ONLY the flagged lines, using the suggested wording or softer wording the source supports (or cut the claim). Keep every other line, the slug and the title exactly the same. Do not add new facts. The whole script must stay within ${c.maxWords} words (it is ${words(s.script.lines)} now), so make fixed lines shorter, not longer.\n${feedback}` : "" }), {
    schema: { type: "object", required: ["slug", "title", "lines"], properties: { slug: { type: "string", description: "kebab-case, 2-3 words" },
      title: { type: "string", description: "the question the video answers" }, lines: { type: "array", items: { type: "string" } } } } });
  s.script = { ...r, hook: hook.hook, hookType: hook.type };
  s.note(`script: "${r.title}", ${r.lines.length} lines, ${words(r.lines)} words (hook type ${hook.type})`);
}

export async function factcheck(s) {
  for (let round = 0; ; round++) {
    const r = await ask(prompt("factcheck", { script: shown(s.script.lines) }), { tools: "WebSearch,WebFetch",
      system: "You are a meticulous fact checker. Search the web before judging any claim.",
      schema: { type: "object", required: ["pass", "flags", "sources"], properties: { pass: { type: "boolean" },
        flags: { type: "array", items: { type: "object", required: ["line", "problem", "fix", "severity"], properties: { line: { type: "string" }, problem: { type: "string" }, fix: { type: "string" },
          severity: { type: "string", enum: ["major", "minor"], description: "major = false, unsupported, or would mislead a viewer, AND any number, measurement, date or statistic that does not match the sources; minor = wording nitpick that is still basically true and has no wrong numbers" } } } },
        sources: { type: "array", items: { type: "string" } } } } });
    s.factcheck = r;
    const major = r.flags.filter((f) => f.severity === "major");
    if (r.flags.length && !major.length) s.note(`factcheck: ${r.flags.length} minor nitpick(s) only: ${r.flags.map((f) => f.problem).join(" | ").slice(0, 200)}`);
    if (!major.length) return s.note(`factcheck: passed (${r.sources.length} sources)`);
    r.flags = major;
    s.note(`factcheck: ${r.flags.length} claim(s) flagged: ${r.flags.map((f) => f.problem).join(" | ").slice(0, 300)}`);
    if (round >= cfg().script.maxRewrites) throw new Error("factcheck still failing after rewrites; check data/runs/" + s.date + ".json");
    await script(s, r.flags.map((f) => `- "${f.line}": ${f.problem} -> use: ${f.fix}`).join("\n"));
  }
}

// 6. STYLE: rotate the looks so the analytics agent can compare them later
export function style(s) {
  const st = cfg().styles, used = posted.get().slice(-st.length).map((p) => p.style);
  s.style = st.find((x) => !used.includes(x.name)) || st[0];
  s.note(`style: ${s.style.name}`);
}

// 7. VIDEO: register the episode, generate TTS voiceover + Gemini scene visuals in tech-shorts
export async function video(s) {
  const S = readJSON(scriptsPath(), {});
  if (!s.episode) {
    const n = Math.max(0, ...Object.keys(S).map((k) => +k.slice(1)).filter((x) => !Number.isNaN(x))) + 1;
    s.episode = "e" + String(n).padStart(2, "0");
  }
  S[s.episode] = { slug: s.script.slug, title: s.script.title, lines: s.script.lines };
  writeJSON(scriptsPath(), S);
  s.note(`video: ${s.episode} added to tech-shorts/src/scripts.json, generating voiceover & scenes...`);

  execFileSync("node", ["scripts/make-voice.mjs", s.episode], { cwd: P(), stdio: "inherit" });
  const timing = readJSON(join(P(), "src/timing", `${s.episode}.json`));

  const r = await ask(
    `Direct ${s.script.lines.length} animated 2D kids' cartoon scenes for YouTube Shorts.\nTitle: "${s.script.title}"\nScenes:\n${shown(s.script.lines)}\n\nReturn exactly ${s.script.lines.length} scenes in order:\n- setting: one of "home", "park", "school", "street"\n- prop: match the exact scene object ("heart", "shield", "gift", "book", "star", "warning", "bulb", "candy", "trash", "phone", "food", "money", "hug", "stop")\n- otherRole: second character interacting with the kid ("mom", "dad", "friend", "stranger", "elder", or "none")\n- otherMood: "curious", "shocked", "explaining", "mindblown", "happy", "sad", or "angry"\n- mood: kid's mood ("curious", "shocked", "explaining", "mindblown", "happy", "sad", or "angry")\n- speaker: who is talking ("kid" or "other")\n- effect: emotion particles ("none", "anger", "sad", "love", "sparkle", or "danger")\n- camera: "zoomIn", "panLeft", "panRight", or "shake" (use "shake" for danger/anger/shock)\n- bubble: short 2-5 word Hinglish speech bubble matching that line\n- sfxTag: short 1-2 word comic badge (e.g. "AREY!", "SHABASH!", "NAHI!", "STOP!", "HELP!")\n- accent: bold comic hex (e.g. "#EF4444", "#2563EB", "#16A34A", "#9333EA", "#EA580C")`,
    {
      schema: {
        type: "object",
        required: ["scenes"],
        properties: {
          scenes: {
            type: "array",
            items: {
              type: "object",
              required: ["setting", "prop", "otherRole", "otherMood", "mood", "speaker", "effect", "camera", "bubble", "sfxTag", "accent"],
              properties: {
                setting: { type: "string", enum: ["home", "park", "school", "street"] },
                prop: { type: "string", enum: ["heart", "shield", "gift", "book", "star", "warning", "bulb", "candy", "trash", "phone", "food", "money", "hug", "stop"] },
                otherRole: { type: "string", enum: ["mom", "dad", "friend", "stranger", "elder", "none"] },
                otherMood: { type: "string", enum: ["curious", "shocked", "explaining", "mindblown", "happy", "sad", "angry"] },
                mood: { type: "string", enum: ["curious", "shocked", "explaining", "mindblown", "happy", "sad", "angry"] },
                speaker: { type: "string", enum: ["kid", "other"] },
                effect: { type: "string", enum: ["none", "anger", "sad", "love", "sparkle", "danger"] },
                camera: { type: "string", enum: ["zoomIn", "panLeft", "panRight", "shake"] },
                bubble: { type: "string" },
                sfxTag: { type: "string" },
                accent: { type: "string" },
              },
            },
          },
        },
      },
    }
  );

  const regPath = join(P(), "src/registry.json");
  const reg = readJSON(regPath, {});
  reg[s.episode] = {
    slug: s.script.slug,
    title: s.script.title,
    flags: s.style.flags || {},
    timing,
    scenes: r.scenes,
  };
  writeJSON(regPath, reg);
  s.note(`video: ${s.episode} built (${timing.totalSeconds}s, ${r.scenes.length} scenes)`);
}

// 8. FRAME CHECK + RENDER: typecheck and render MP4 via Remotion
export async function framecheck(s) {
  execFileSync("npx", ["tsc", "--noEmit"], { cwd: P(), shell: true, stdio: "inherit" });
  s.frameChecked = true; s.save();
  for (let attempt = 1; ; attempt++) {
    try { execFileSync("node", ["scripts/render.mjs", s.episode], { cwd: P(), stdio: "inherit" }); break; }
    catch (e) { if (attempt >= 2) throw e; s.note("render failed, retrying once..."); }
  }
  s.videoFile = join(P(), "out", `${s.episode}-${s.script.slug}.mp4`);
  s.note(`render: ${s.videoFile} (${(statSync(s.videoFile).size / 1e6).toFixed(1)} MB)`);
}

// 9. COVER + CAPTION: title, description, tags, pinned comment, best frame as cover
export async function cover(s) {
  const r = await ask(prompt("caption", { channel: cfg().channel, script: shown(s.script.lines),
    pastTitles: posted.get().slice(-6).map((p) => p.title).join(" / ") || "(none)",
    guide: cfg().reply.guideLink ? `. End it with: Comment "${cfg().reply.guideKeyword}" and I'll send you the guide.` : "" }), {
    schema: { type: "object", required: ["title", "description", "tags", "coverLine", "pinnedComment"], properties: { title: { type: "string" }, description: { type: "string" },
      tags: { type: "array", items: { type: "string" } }, coverLine: { type: "integer" }, pinnedComment: { type: "string" } } } });
  s.meta = r;
  try {
    const tm = readJSON(join(P(), "src/timing", s.episode + ".json"));
    const ln = tm.lines[Math.min(r.coverLine, tm.lines.length - 1)];
    const frame = Math.round(((ln.s + ln.e) / 2) * (tm.fps || 30));
    s.coverFile = join(P(), "out", `${s.episode}-cover.jpg`);
    execFileSync("node", ["node_modules/@remotion/cli/remotion-cli.js", "still", "src/index.ts", `${s.episode}-${s.script.slug}`, s.coverFile, `--frame=${frame}`, "--log=error"], { cwd: P(), stdio: "ignore" });
  } catch (e) { s.note("cover: still failed (" + e.message.slice(0, 80) + "), continuing without"); }
  s.note(`cover+caption: "${r.title}"`);
}

// 10. APPROVAL: "Today's reel is ready. Post it at 7pm?" -> you tap yes
export async function approval(s) {
  if (!cfg().publish.requireApproval) return (s.approved = true);
  if (!s.asked) {
    await tg.askApproval(s.episode, { video: s.videoFile, cover: s.coverFile,
      text: `Today's Short is ready: ${s.meta.title}\nPosts at ${cfg().publish.postTime}. Approve?\n\nHook: ${s.script.lines[0]}\nFact check: ${s.factcheck && !s.factcheck.flags.some((f) => f.severity === "major") ? `passed (${s.factcheck.sources.length} sources)` : "see log"}` });
    s.asked = true; s.save();
  }
  const v = await tg.checkApproval(s.episode);
  if (v === "ok") { s.approved = true; s.note("approval: approved"); }
  else if (v?.startsWith("edit:")) { s.editRequest = v.slice(5); s.note("approval: edit requested: " + s.editRequest); }
  else s.note("approval: still waiting");
}

// 11. PUBLISH: scheduled upload at postTime (YouTube publishes it for us, no 7pm job needed)
// One video per day: the first free day after the last scheduled one, never before publish.notBefore.
export function nextPostTime() {
  const [h, m] = cfg().publish.postTime.split(":").map(Number), d = new Date();
  d.setHours(h, m, 0, 0);
  if (d - Date.now() < 30 * 60000) d.setDate(d.getDate() + 1);
  const nb = cfg().publish.notBefore;
  if (nb) { const x = new Date(nb + "T00:00:00"); x.setHours(h, m, 0, 0); if (x > d) d.setTime(x); }
  const taken = new Set(posted.get().map((p) => new Date(p.postAt).toDateString()));
  while (taken.has(d.toDateString())) d.setDate(d.getDate() + 1);
  return d.toISOString();
}
export async function publish(s) {
  if (s.youtubeId || posted.get().some((p) => p.episode === s.episode)) {
    s.note(`publish: ${s.episode} already published, skipping duplicate`);
    return;
  }
  const at = nextPostTime();
  if (cfg().publish.platforms.includes("youtube") && !yt.hasOAuth()) {
    // No YouTube login yet: hand-upload pack (video + paste-ready metadata) instead of failing.
    const q = join(P(), "out", "upload-queue"); mkdirSync(q, { recursive: true });
    const base = `${s.episode}-${s.script.slug}`;
    copyFileSync(s.videoFile, join(q, base + ".mp4"));
    writeFileSync(join(q, base + ".txt"), `TITLE\n${s.meta.title}\n\nDESCRIPTION\n${s.meta.description}\n\nTAGS\n${s.meta.tags.join(", ")}\n\nPINNED COMMENT\n${s.meta.pinnedComment}\n\nSCHEDULE FOR\n${new Date(at).toLocaleString()}\nMade for kids: ${cfg().publish.madeForKids ? "Yes" : "No"}\n`);
    s.manualUpload = join(q, base + ".mp4");
    s.note(`publish: no YouTube login, so upload by hand: ${s.manualUpload} (title, description and tags in ${base}.txt). Schedule for ${new Date(at).toLocaleString()}`);
  } else if (cfg().publish.platforms.includes("youtube")) {
    const id = await yt.upload(s.videoFile, { title: s.meta.title, description: s.meta.description, tags: s.meta.tags, publishAt: at, madeForKids: cfg().publish.madeForKids });
    if (s.coverFile && existsSync(s.coverFile)) await yt.setThumbnail(id, s.coverFile).catch(() => {});
    s.youtubeId = id;
    s.note(`publish: youtube.com/shorts/${id} scheduled for ${new Date(at).toLocaleString()}`);
  }
  for (const p of cfg().publish.platforms.filter((x) => x !== "youtube")) s.note(`publish: ${p} not connected yet (see SETUP.md), post ${s.videoFile} by hand`);
  posted.set([...posted.get(), { episode: s.episode, title: s.meta.title, topic: s.topic.topic, hook: s.script.lines[0], hookType: s.script.hookType,
    style: s.style.name, youtubeId: s.youtubeId, postAt: at, pinnedComment: s.meta.pinnedComment }]);
  const map = contentMap.get(), m = map.find((x) => x.status === "today" && x.topic.toLowerCase() === s.topic.topic.toLowerCase()) || map.find((x) => x.status === "today");
  if (m) { m.status = "made"; m.episode = s.episode; contentMap.set(map); }
  await tg.notify(s.manualUpload ? `Ready to upload by hand: ${s.meta.title}\n${s.manualUpload}` : `Scheduled: ${s.meta.title} (${new Date(at).toLocaleString()})`);
}

// 12. REPLY: answer comments in your voice; keyword comments get the guide link
export async function replies() {
  if (!yt.hasOAuth()) return console.log("  reply: not signed in to YouTube, skipped");
  const r = cfg().reply, drafts = readJSON(join(DATA, "reply-drafts.json"), []);
  for (const p of posted.get().filter((x) => x.youtubeId && new Date(x.postAt) < new Date()).slice(-7)) {
    const fresh = (await yt.commentThreads(p.youtubeId)).filter((c) => !c.myReply && !drafts.some((d) => d.id === c.id));
    if (!fresh.length) continue;
    const out = await ask(prompt("reply", { channel: cfg().channel, voice: r.voiceSample, title: p.title,
      guideRule: r.guideLink ? `If a comment contains "${r.guideKeyword}", thank them and give this link: ${r.guideLink}` : "",
      comments: fresh.map((c) => `[${c.id}] ${c.author}: ${c.text}`).join("\n") }), {
      schema: { type: "object", required: ["replies"], properties: { replies: { type: "array", items: { type: "object", required: ["id", "skip", "reply"],
        properties: { id: { type: "string" }, skip: { type: "boolean" }, reply: { type: "string" } } } } } } });
    for (const x of out.replies.filter((y) => !y.skip)) {
      const c = fresh.find((f) => f.id === x.id); if (!c) continue;
      if (r.autoPost) await yt.reply(x.id, x.reply);
      drafts.push({ id: x.id, video: p.title, comment: c.text, reply: x.reply, posted: r.autoPost, at: new Date().toISOString() });
    }
    console.log(`  reply: ${p.title}: ${out.replies.filter((y) => !y.skip).length} replies ${r.autoPost ? "posted" : "drafted"}`);
  }
  writeJSON(join(DATA, "reply-drafts.json"), drafts);
}

// 13 + 14. ANALYTICS after N days -> hit: 3 new hooks to remake it / flop: one lesson -> content map
export async function analytics() {
  const a = cfg().analytics, list = posted.get(), login = yt.hasOAuth();
  const due = list.filter((p) => !p.checked && Date.now() - new Date(p.postAt) > a.checkAfterDays * 864e5);
  if (!due.length) return console.log("  analytics: nothing due");
  // With login: YouTube Analytics API. Without: public view counts the research agent read off our Shorts tab today.
  const pub = readJSON(channelStatsPath(), null);
  const ch = yt.hasKey() && cfg().myChannel ? await yt.channelByHandle(cfg().myChannel).catch(() => null) : (login ? await yt.myChannel().catch(() => null) : null);
  const recent = ch ? await yt.lastUploads(ch.uploads, a.normalOverLast + 5, false).catch(() => []) : [];
  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const checkedSummary = [];
  for (const p of due) {
    let views, normal, st = null;
    if (login && p.youtubeId) {
      normal = median(recent.filter((v) => v.id !== p.youtubeId).slice(0, a.normalOverLast).map((v) => v.views)) || 1;
      st = await yt.videoAnalytics(p.youtubeId, p.postAt.slice(0, 10)).catch(() => null);
      views = st?.views ?? recent.find((v) => v.id === p.youtubeId)?.views;
    } else {
      const v = pub?.shorts.find((x) => norm(x.title) === norm(p.title) || norm(x.title).includes(norm(p.title)));
      if (!v) { console.log(`  analytics: "${p.title}" not found on the channel yet (uploaded?)`); continue; }
      views = v.views;
      normal = median(pub.shorts.filter((x) => x !== v).slice(0, a.normalOverLast).map((x) => x.views)) || 1;
    }
    if (views == null) continue;
    p.stats = st || { views, source: login ? "api" : "public page" }; p.multiple = +(views / normal).toFixed(2); p.checked = new Date().toISOString();
    console.log(`  analytics: "${p.title}" ${views} views = ${p.multiple}x normal`);
    if (p.multiple >= a.hitMultiple) {
      p.result = "hit";
      const S = readJSON(scriptsPath(), {});
      const r = await ask(prompt("remix", { multiple: p.multiple, title: p.title, script: (S[p.episode]?.lines || []).join("\n") }), {
        schema: { type: "object", required: ["hooks"], properties: { hooks: { type: "array", items: { type: "object", required: ["hook", "type"], properties: { hook: { type: "string" }, type: { type: "string" } } } } } } });
      hookBank.set([...hookBank.get(), ...r.hooks.map((h) => ({ ...h, sourceTitle: "OUR HIT: " + p.title, multiple: p.multiple, added: new Date().toISOString().slice(0, 10) }))]);
      contentMap.set([...contentMap.get(), { topic: p.topic + " (remake)", status: "remix", proof: `our ${p.episode} did ${p.multiple}x`, hooks: r.hooks }]);
      await tg.notify(`HIT: ${p.title} = ${p.multiple}x your normal. Queued a remake with 3 new hooks.`);
    } else if (p.multiple <= a.flopMultiple) {
      p.result = "flop";
      const r = await ask(prompt("lesson", { multiple: p.multiple, flop: `${p.title} | hook: ${p.hook} (${p.hookType}) | style: ${p.style}`,
        others: list.filter((x) => x.checked && x !== p).slice(-12).map((x) => `${x.title} | ${x.hook} (${x.hookType}) | ${x.multiple}x`).join("\n") || "(no history yet)",
        lessons: lessons.get().map((l) => "- " + l.lesson).join("\n") || "(none)" }), {
        schema: { type: "object", required: ["lesson"], properties: { lesson: { type: "string" } } } });
      lessons.set([...lessons.get(), { lesson: r.lesson, from: p.episode, date: new Date().toISOString().slice(0, 10) }]);
      await tg.notify(`Flop: ${p.title} = ${p.multiple}x. Lesson saved: ${r.lesson}`);
    } else {
      p.result = "normal";
    }
    checkedSummary.push(`• ${p.episode} (${p.title}): ${views} views (${p.multiple}x normal) → ${p.result}`);
  }
  if (checkedSummary.length) {
    await tg.notify(`📊 Analytics checked ${checkedSummary.length} video(s):\n${checkedSummary.join("\n")}`);
  }
  posted.set(list);
}

// Seed the content map from what is already made + the proven topics noted earlier.
export function seed() {
  const map = contentMap.get();
  const S = readJSON(scriptsPath(), {});
  for (const [ep, v] of Object.entries(S)) if (!map.some((m) => m.episode === ep)) map.push({ topic: v.title, status: "made", episode: ep });
  const proven = [["How touchscreens know where you touched", "14M views"], ["How barcodes actually work", "10M"], ["The year 2038 problem", "8.3M"],
    ["Undersea internet cables", "8.3M"], ["How vending machines check coins", "20M"], ["The illegal prime number", "11M"], ["What a USB killer does", "27M"],
    ["How 3D glasses work", "15M"], ["Hidden iPhone features", "34M"]];
  for (const [t, p] of proven) if (!map.some((m) => m.topic === t)) map.push({ topic: t, status: "proven", proof: p + " views on a Short" });
  contentMap.set(map);
  console.log(`content map: ${map.length} topics (${map.filter((m) => m.status === "made").length} made, ${map.filter((m) => m.status === "proven").length} proven)`);
}
