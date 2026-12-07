// A small typed event emitter. `on` returns the unsubscribe.

export type Unsubscribe = () => void;

export class Emitter<Events extends Record<string, unknown>> {
  private listeners = new Map<keyof Events, Set<(payload: never) => void>>();

  on<K extends keyof Events>(event: K, listener: (payload: Events[K]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener as (payload: never) => void);
    return () => {
      set.delete(listener as (payload: never) => void);
    };
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    for (const listener of Array.from(this.listeners.get(event) ?? [])) {
      try {
        (listener as (payload: Events[K]) => void)(payload);
      } catch (e) {
        console.error(`[zataku] "${String(event)}" listener failed`, e);
      }
    }
  }
}
