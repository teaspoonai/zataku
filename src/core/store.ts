// Settings kept between visits (localStorage, as JSON). A scope is a view of the same store under
// a prefix: each plugin gets its own, so keys never collide. Without storage (blocked, or a test)
// values last for the page's lifetime.

export interface Store {
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
  remove(key: string): void;
  /** the same store under `prefix.` */
  scope(prefix: string): Store;
}

export function createStore(
  prefix: string,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null = defaultStorage(),
): Store {
  const memory = new Map<string, string>();
  const read = (k: string) => {
    try {
      return storage ? storage.getItem(k) : (memory.get(k) ?? null);
    } catch {
      return memory.get(k) ?? null;
    }
  };
  const write = (k: string, v: string) => {
    memory.set(k, v);
    try {
      storage?.setItem(k, v);
    } catch {
      /* kept in memory */
    }
  };
  const make = (p: string): Store => ({
    get<T>(key: string, fallback: T): T {
      const raw = read(`${p}.${key}`);
      if (raw === null) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      write(`${p}.${key}`, JSON.stringify(value));
    },
    remove(key) {
      memory.delete(`${p}.${key}`);
      try {
        storage?.removeItem(`${p}.${key}`);
      } catch {
        /* gone from memory */
      }
    },
    scope(sub) {
      return make(`${p}.${sub}`);
    },
  });
  return make(prefix);
}

function defaultStorage() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
