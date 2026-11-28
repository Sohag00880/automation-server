import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function key() {
  const value = process.env.BROWSER_STATE_KEY;
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) throw Object.assign(new Error("Configure BROWSER_STATE_KEY before saving account passwords."), { status: 503 });
  return Buffer.from(value, "hex");
}

export function encryptAccountPassword(id: string, password: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(`site-account-password:${id}`));
  const encrypted = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`;
}

export function decryptAccountPassword(id: string, stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    if (!stored.startsWith("v1:")) throw new Error("Invalid format");
    const data = Buffer.from(stored.slice(3), "base64");
    if (data.length < 28) throw new Error("Invalid data");
    const decipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
    decipher.setAAD(Buffer.from(`site-account-password:${id}`));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch { throw Object.assign(new Error("Saved password could not be decrypted. Restore the original BROWSER_STATE_KEY."), { status: 503 }); }
}

export function validSitePassword(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && !value.includes("\0");
}

// Never include ciphertext or plaintext in account lists/status responses.
export function publicSiteAccount<T extends { password_encrypted?: string | null; owner_id?: string }>(account: T) {
  const { password_encrypted, owner_id: _ownerId, ...rest } = account;
  return { ...rest, has_password: Boolean(password_encrypted) };
}
