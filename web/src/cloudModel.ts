// Cloud training, part 2: hand a model from the Auto agent page to the Compare page.
//
// The two pages are separate documents, so the model travels through IndexedDB (about 1 MB of binary
// data; sessionStorage cannot hold that). Compare picks it up when it opens and feeds it through the SAME
// file input as the "Load .onnx" button, so it is checked and loaded exactly like a file you chose yourself.
// Everything here fails quietly: if the browser blocks storage, nothing is handed over and nothing breaks.
const DB_NAME = "riglab-cloud";
const STORE = "handoff";
const KEY = "model";
const MAX_AGE_MS = 12 * 3600 * 1000; // an old model never turns up in a Compare visit days later

type Handoff = { name: string; bytes: ArrayBuffer; saved: number };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function inStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Keep a model for the next Compare page. Returns false if the browser would not store it. */
export async function stashModel(bytes: Uint8Array, name: string): Promise<boolean> {
  try {
    const record: Handoff = { name, bytes: bytes.slice().buffer, saved: Date.now() };
    await inStore("readwrite", (s) => s.put(record, KEY));
    return true;
  } catch {
    return false;
  }
}

async function takeModel(): Promise<Handoff | null> {
  try {
    const record = (await inStore("readonly", (s) => s.get(KEY))) as Handoff | undefined;
    if (!record) return null;
    await inStore("readwrite", (s) => s.delete(KEY)); // taken once: a reload of Compare does not load it again
    return Date.now() - record.saved <= MAX_AGE_MS ? record : null;
  } catch {
    return null;
  }
}

/** If a cloud-trained model is waiting, put it in this file input as if the person had chosen it. */
export async function feedPendingModel(input: HTMLInputElement): Promise<boolean> {
  try {
    const record = await takeModel();
    if (!record) return false;
    const files = new DataTransfer();
    files.items.add(new File([record.bytes], record.name, { type: "application/octet-stream" }));
    input.files = files.files;
    input.dispatchEvent(new Event("change"));
    return true;
  } catch {
    return false;
  }
}
