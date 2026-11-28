import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "playwright-core";

export type SavedState = Awaited<ReturnType<BrowserContext["storageState"]>>;
export const browserDataDir = resolve(process.env.BROWSER_DATA_DIR ?? fileURLToPath(new URL("../../.data/browser", import.meta.url)));

function file(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid browser account ID");
  return resolve(browserDataDir, `${id}.enc`);
}
function key() {
  const value = process.env.BROWSER_STATE_KEY;
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) throw Object.assign(new Error("Configure BROWSER_STATE_KEY with 64 random hexadecimal characters before opening a browser"), { status: 503 });
  return Buffer.from(value, "hex");
}
export async function loadState(id: string): Promise<SavedState | undefined> {
  const secret = key();
  let data: Buffer;
  try { data = await readFile(file(id)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const decipher = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8"));
  } catch { throw Object.assign(new Error("Saved browser session could not be decrypted. Restore the original BROWSER_STATE_KEY."), { status: 503 }); }
}
export async function saveState(id: string, state: SavedState) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
  await mkdir(browserDataDir, { recursive: true, mode: 0o700 });
  const temporary = `${file(id)}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
    await rename(temporary, file(id));
  } finally { await rm(temporary, { force: true }); }
}
export async function deleteState(id: string) { await rm(file(id), { force: true }); }
