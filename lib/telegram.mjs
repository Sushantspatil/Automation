// "Your phone: Today's reel is ready. Approve / Edit" via a Telegram bot.
// Without TELEGRAM_BOT_TOKEN it falls back to a local file: data/approvals/<episode>.txt
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA } from "./store.mjs";

const T = () => process.env.TELEGRAM_BOT_TOKEN, CHAT = () => process.env.TELEGRAM_CHAT_ID;
export const hasTelegram = () => !!(T() && CHAT());
const api = async (method, body) => {
  const isForm = body instanceof FormData;
  const r = await fetch(`https://api.telegram.org/bot${T()}/${method}`, { method: "POST", body: isForm ? body : JSON.stringify(body),
    headers: isForm ? {} : { "Content-Type": "application/json" } });
  const j = await r.json();
  if (!j.ok) throw new Error("telegram " + method + ": " + j.description);
  return j.result;
};

export async function notify(text) {
  if (hasTelegram()) await api("sendMessage", { chat_id: CHAT(), text });
  else console.log("  [notify] " + text);
}

// Telegram bots can send files up to 50 MB; bigger videos get the cover + a local path instead.
export async function askApproval(ep, { text, video, cover }) {
  const keyboard = { inline_keyboard: [[{ text: "✅ Approve", callback_data: `ok:${ep}` }, { text: "✏️ Edit", callback_data: `edit:${ep}` }]] };
  if (!hasTelegram()) {
    const dir = join(DATA, "approvals"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ep + ".txt"), `PENDING\n${text}\nVideo: ${video}\n\nTo approve: node agent.mjs approve ${ep}\n`);
    console.log(`  Waiting for approval. Watch ${video} then run: node agent.mjs approve ${ep}`);
    return;
  }
  const fd = new FormData();
  fd.set("chat_id", CHAT()); fd.set("caption", text.slice(0, 1000)); fd.set("reply_markup", JSON.stringify(keyboard));
  const small = existsSync(video) && readFileSync(video).length < 49e6;
  if (small) { fd.set("video", new Blob([readFileSync(video)]), ep + ".mp4"); await api("sendVideo", fd); }
  else if (cover && existsSync(cover)) { fd.set("photo", new Blob([readFileSync(cover)]), ep + ".jpg"); await api("sendPhoto", fd); }
  else await api("sendMessage", { chat_id: CHAT(), text, reply_markup: keyboard });
}

// Returns "ok" | "edit:<your note>" | null (still waiting). Reads button taps and text replies.
const OFFSET_FILE = join(DATA, "telegram-offset.json");
const getOffset = () => { try { return JSON.parse(readFileSync(OFFSET_FILE, "utf8")).offset || 0; } catch { return 0; } };
const setOffset = (v) => { try { writeFileSync(OFFSET_FILE, JSON.stringify({ offset: v })); } catch {} };

export async function checkApproval(ep) {
  const local = join(DATA, "approvals", ep + ".txt");
  if (existsSync(local) && /^APPROVED/.test(readFileSync(local, "utf8"))) return "ok";
  if (!hasTelegram()) return null;
  let offset = getOffset();
  let ups;
  try { ups = await api("getUpdates", { offset, timeout: 0 }); }
  catch (e) { if (/Conflict/i.test(e.message)) return null; throw e; }
  let verdict = null;
  for (const u of ups) {
    offset = u.update_id + 1;
    const cb = u.callback_query?.data || "";
    if (cb.startsWith("ok:")) {
      const targetEp = cb.slice(3);
      approveLocal(targetEp);
      if (targetEp === ep) verdict = "ok";
      await api("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: `Approved ${targetEp}!` }).catch(() => {});
    }
    if (cb === `edit:${ep}`) {
      await api("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Send your edit note" }).catch(() => {});
      await notify(`Reply with what to change for ${ep}:`);
    }
    if (verdict !== "ok" && u.message?.text && String(u.message.chat.id) === String(CHAT()) && !u.message.text.startsWith("/")) {
      if (u.message.reply_to_message) verdict = "edit:" + u.message.text;
    }
  }
  setOffset(offset);
  return verdict;
}

export function approveLocal(ep) {
  const dir = join(DATA, "approvals"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ep + ".txt"), "APPROVED " + new Date().toISOString());
}
