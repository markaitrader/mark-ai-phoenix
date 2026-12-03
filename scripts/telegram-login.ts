/** One-time login: prints the TELEGRAM_SESSION string (mtcute format) for .env. Run with `bun run telegram:login`. */
import { MemoryStorage } from "@mtcute/core";
import { TelegramClient } from "@mtcute/bun";
import { createInterface } from "node:readline/promises";

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH ?? "";
if (!apiId || !apiHash) { console.error("Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env first (my.telegram.org)."); process.exit(1); }

const rl = createInterface({ input: process.stdin, output: process.stdout });
const tg = new TelegramClient({ apiId, apiHash, storage: new MemoryStorage() });
const me = await tg.start({
  phone: () => rl.question("Phone number (+49…): "),
  code: () => rl.question("Code from Telegram: "),
  password: () => rl.question("2FA password: "),
});
console.log(`\nSigned in as ${me.username ?? me.id}. Put this into .env as TELEGRAM_SESSION (keep it secret):\n`);
console.log(await tg.exportSession());
rl.close();
await tg.destroy();
process.exit(0);
