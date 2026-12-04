// The order updates your server streams. Real code would pass a hub fed by the order service; the tests pass a fake.

/** One change to an order. `id` goes up by one for every update of the same order. */
export interface OrderUpdate {
  id: number;
  orderId: string;
  status: string;
}

export interface OrderUpdates {
  /** True when the order exists. */
  exists(orderId: string): boolean;
  /** Calls `listener` for every new update of this order. Returns a function that stops the calls. */
  subscribe(orderId: string, listener: (update: OrderUpdate) => void): () => void;
}
