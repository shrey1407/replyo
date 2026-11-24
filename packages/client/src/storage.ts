import type { StorageLike } from './types.js';

/** A Map-backed store: for servers, tests, and browsers that block storage. */
export function memoryStorage(): StorageLike {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/**
 * localStorage when it works. It can throw (Safari's private mode, a third-party iframe whose
 * storage is blocked): then the chat still works, it just isn't remembered (EC-P08).
 */
export function resolveStorage(storage: StorageLike | null | undefined): StorageLike {
  if (storage) return safe(storage);
  if (storage === null) return memoryStorage();
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    if (candidate) {
      const probe = '__replyo_probe__';
      candidate.setItem(probe, '1');
      candidate.removeItem(probe);
      return safe(candidate);
    }
  } catch {
    // blocked
  }
  return memoryStorage();
}

function safe(storage: StorageLike): StorageLike {
  const fallback = memoryStorage();
  return {
    getItem: (key) => {
      try {
        return storage.getItem(key);
      } catch {
        return fallback.getItem(key);
      }
    },
    setItem: (key, value) => {
      try {
        storage.setItem(key, value);
      } catch {
        fallback.setItem(key, value);
      }
    },
    removeItem: (key) => {
      try {
        storage.removeItem(key);
      } catch {
        fallback.removeItem(key);
      }
    },
  };
}
