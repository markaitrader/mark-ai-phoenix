/**
 * Listens to the Telegram group in .env (TELEGRAM_CHAT) with a user session (mtcute, MTProto) and hands every call of TELEGRAM_SENDER to
 * the copy trader. On start the last messages are read as history: their calls are recorded (chart, feed) but never traded.
 */
import { MemoryStorage, type Message } from "@mtcute/core";
import { TelegramClient } from "@mtcute/bun";
import { Dispatcher, filters } from "@mtcute/dispatcher";
import { env } from "../env.js";
import { handleCall } from "../trading/engine.js";
import { parseCall } from "./parse.js";

const HISTORY = 200;

/** One configured sender: a numeric id (user, bot or channel) or a username. */
function same(want: string | undefined, peer: { id: number; username?: string | null } | null | undefined): boolean {
  if (!want || !peer) return false;
  const w = want.replace(/^@/, "").toLowerCase();
  return /^-?\d+$/.test(w) ? String(peer.id) === w : !!peer.username && peer.username.toLowerCase() === w;
}

/** A call counts from Mark's bot (TELEGRAM_CALLER) or from TELEGRAM_SENDER, also when one of them is the origin of a forward. */
function senderMatches(m: Message): boolean {
  const { sender, caller } = env.telegram;
  if (!sender && !caller) return true;
  const from = m.sender as unknown as { id: number; username?: string | null };
  const fwd = (m.forward?.sender ?? null) as unknown as { id: number; username?: string | null } | null;
  return [from, fwd].some((p) => same(sender, p) || same(caller, p));
}

let queue: Promise<unknown> = Promise.resolve();
/** Calls are handled strictly in the order they arrive (a close never overtakes its open). */
const inOrder = (fn: () => Promise<void>) => { queue = queue.then(fn, fn).catch((e) => console.error("[telegram] handling failed:", e)); return queue; };

async function onMessage(m: Message, chatId: string, live: boolean) {
  const text = m.text ?? "";
  if (!text.trim() || !senderMatches(m)) return;
  const parsed = parseCall(text);
  if (!parsed) return;
  await handleCall(parsed, { chatId, messageId: m.id, text, at: m.date }, live);
}

export async function startTelegram(): Promise<TelegramClient | undefined> {
  const t = env.telegram;
  if (!t.apiId || !t.apiHash || !t.chat || !t.session) {
    console.warn("[telegram] not configured (TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_CHAT, TELEGRAM_SESSION): no calls are read");
    return undefined;
  }
  const tg = new TelegramClient({ apiId: t.apiId, apiHash: t.apiHash, storage: new MemoryStorage(), logLevel: 1 });
  await tg.importSession(t.session, true);
  const me = await tg.start({});
  const ref = /^-?\d+$/.test(t.chat) ? Number(t.chat) : t.chat;
  // a numeric id is only known once the chat was seen: read the dialog list once when it is not
  const chat = await tg.getChat(ref).catch(async () => {
    for await (const _ of tg.iterDialogs({ limit: 500 })) { /* fills the peer cache */ }
    return tg.getChat(ref);
  });
  const chatId = String(chat.id);
  console.log(`[telegram] signed in as ${me.username ?? me.id}, reading calls from "${chat.displayName}"${t.caller ? ` (calls of @${t.caller.replace(/^@/, "")}${t.sender ? ` or ${t.sender}` : ""})` : ""}`);

  // history first (recorded, not traded), oldest first
  const history = await tg.getHistory(chat, { limit: HISTORY }).catch(() => [] as Message[]);
  for (const m of [...history].reverse()) await inOrder(() => onMessage(m, chatId, false));

  const dp = Dispatcher.for(tg);
  dp.onNewMessage(filters.chatId(chat.id), (m) => { void inOrder(() => onMessage(m, chatId, true)); });
  return tg;
}
