const encoder = new TextEncoder();
const decoder = new TextDecoder();
const rounds = 600_000;
const aad = encoder.encode("MoneyTracker vault v1");
export const maxBackupSize = 30_000_000;

const toBase64 = bytes => {
  let result = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    result += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(result);
};
const fromBase64 = string => Uint8Array.from(atob(string), char => char.charCodeAt(0));

export function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("MoneyTracker", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("vault");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function readVault(db) {
  return new Promise((resolve, reject) => {
    const request = db.transaction("vault").objectStore("vault").get("current");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function saveVault(db, envelope, expectedIv) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("vault", "readwrite");
    const store = transaction.objectStore("vault");
    let conflict = false;
    let tooLarge = false;
    const current = store.get("current");
    current.onsuccess = () => {
      conflict = current.result?.iv !== expectedIv;
      tooLarge = JSON.stringify(envelope).length > maxBackupSize;
      if (conflict || tooLarge) transaction.abort();
      else store.put(envelope, "current");
    };
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(new Error(conflict
      ? "This vault changed in another window. Lock and reopen it before trying again."
      : tooLarge ? "This change would exceed the vault’s 30 MB backup limit."
        : "The vault couldn’t be saved. Check your device’s available storage."));
  });
}

export async function makeKey(password, salt = toBase64(crypto.getRandomValues(new Uint8Array(16)))) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: fromBase64(salt), iterations: rounds },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
  );
  return { key, salt };
}

export async function encrypt(ledger, access) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = encoder.encode(JSON.stringify(ledger));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, access.key, bytes);
  return {
    format: "MoneyTracker", version: 1, salt: access.salt, iv: toBase64(iv),
    data: toBase64(new Uint8Array(ciphertext))
  };
}

export async function decrypt(envelope, password) {
  if (envelope?.format !== "MoneyTracker" || envelope.version !== 1
    || typeof envelope.salt !== "string" || envelope.salt.length !== 24
    || typeof envelope.iv !== "string" || envelope.iv.length !== 16
    || typeof envelope.data !== "string" || envelope.data.length > maxBackupSize) {
    throw new Error("Choose a valid MoneyTracker backup.");
  }
  let clear;
  let access;
  try {
    access = await makeKey(password, envelope.salt);
    clear = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: aad
    }, access.key, fromBase64(envelope.data));
  } catch {
    throw new Error("The password is incorrect or the vault is damaged.");
  }
  return { ledger: JSON.parse(decoder.decode(clear)), access };
}
