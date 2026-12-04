// Task: rt-sse-resume-last-event-id-task. Read README.md in this folder.

/** One published event, as kept for replay. */
export interface StoredEvent {
  id: number;
  type: string;
  data: string;
}

/** Keeps the last `capacity` events of one order in a fixed-size ring, and finds what a client missed. */
export class ReplayBuffer {
  readonly capacity: number;
  // TODO: this array grows forever. Keep at most `capacity` events (a ring of fixed size).
  private readonly events: StoredEvent[] = [];
  private nextId = 1;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a whole number of at least 1');
    this.capacity = capacity;
  }

  /** How many events are kept right now (never more than `capacity`). */
  get size(): number {
    return this.events.length;
  }

  /** The id of the newest event, or 0 when nothing was published yet. */
  get latestId(): number {
    return this.nextId - 1;
  }

  /** Stores a new event with the next id (1, 2, 3, ...) and returns it. The oldest event drops out when full. */
  push(type: string, data: string): StoredEvent {
    const event: StoredEvent = { id: this.nextId, type, data };
    this.events.push(event);
    this.nextId += 1;
    return event;
  }

  /**
   * The events after `lastEventId`, oldest first, or `null` when the buffer can't answer
   * (not a whole number, newer than the newest id, or so old that events after it already dropped out).
   */
  since(lastEventId: string): StoredEvent[] | null {
    // TODO
    void lastEventId;
    return [];
  }
}
