// Task: rt-sse-client-in-node-task. Read README.md in this folder.

/** One dispatched event. */
export interface ClientEvent {
  type: string;
  data: string;
  lastEventId: string;
}

export interface ParserHandlers {
  onEvent(event: ClientEvent): void;
  /** Called with a valid `retry` value in milliseconds. */
  onRetry?(ms: number): void;
}

export interface Parser {
  /** Feed decoded text in any pieces: a piece may end in the middle of a line, or between a CR and its LF. */
  push(text: string): void;
  /** The last event id of the completed events so far. */
  readonly lastEventId: string;
}

/** An incremental parser for `text/event-stream`, following the WHATWG rules. */
export function createParser(handlers: ParserHandlers, initialLastEventId = ''): Parser {
  // TODO: keep a line buffer between push() calls, split lines on CRLF, LF or CR, and apply the field rules
  // (data, event, id, retry, comments) and blank-line dispatch from the README.
  void handlers;
  return {
    push(text: string) {
      void text;
    },
    get lastEventId() {
      return initialLastEventId;
    },
  };
}
