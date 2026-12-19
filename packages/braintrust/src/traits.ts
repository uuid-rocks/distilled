/**
 * Braintrust SDK trait surface -- hand-written.
 *
 * Re-exports the generic protocol traits from core plus REST-protocol traits.
 */
export {
  Body,
  Header,
  Query,
  Label,
  Http,
  ResponseCode,
  HttpBody,
  FormDataFile,
  KeyDictionary,
  UnionCases,
  applyErrorMatchers,
  getErrorMatchers,
  type HttpTrait,
  type ErrorMatcher,
  bodySymbol,
  headerSymbol,
  querySymbol,
  labelSymbol,
  httpSymbol,
  responseCodeSymbol,
  httpBodySymbol,
  formDataFileSymbol,
  keyDictionarySymbol,
  unionCasesSymbol,
  errorMatchersSymbol,
} from "@distilled.cloud/core/trait";

export {
  SensitiveValue,
  RawResponse,
  RawResponseRoot,
  sensitiveValueSymbol,
  rawResponseSymbol,
  rawResponseRootSymbol,
} from "@distilled.cloud/core/protocol-rest";

import type { StreamFraming } from "@distilled.cloud/core/protocol-rest";
import { make as makeSse } from "@distilled.cloud/core/sse";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** The end of the last complete event in `text` (after its blank line), or 0. */
const lastEventEnd = (text: string): number =>
  Math.max(
    text.lastIndexOf("\n\n") === -1 ? 0 : text.lastIndexOf("\n\n") + 2,
    text.lastIndexOf("\r\n\r\n") === -1 ? 0 : text.lastIndexOf("\r\n\r\n") + 4,
  );

/**
 * `json_delta` data is a fragment of the function's JSON result (`{"answer":`
 * from a model's structured output), which the official client concatenates
 * as text. Core's SSE framing JSON-parses every event's data, so each
 * `json_delta` event's data is re-sent as a JSON string of its raw text.
 */
const quoteJsonDeltas = (text: string): string =>
  text
    .split(/(\r\n\r\n|\n\n)/)
    .map((block) => {
      const lines = block.split(/\r\n|\n/);
      const event = lines.find((line) => line.startsWith("event:"));
      if (event === undefined || event.slice("event:".length).trim() !== "json_delta") return block;
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).replace(/^ /, ""))
        .join("\n");
      return [
        ...lines.filter((line) => !line.startsWith("data:")),
        `data: ${JSON.stringify(String(data))}`,
      ].join("\n");
    })
    .join("");

const events = /*@__PURE__*/ makeSse({
  envelope: true,
  ignore: ["start", "done"],
  error: ["error"],
});

/**
 * The body opens with one complete event: an `event:` line, then the rest
 * of that event up to its blank line.
 */
const opensWithEvent = (text: string): boolean =>
  /^event:[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n/.test(text);

/**
 * An eval's stream ends with a `summary` event whose data is the result the
 * unstreamed call returns, so a plain call with `stream: true` returns it.
 */
const summaryOf = (json: unknown): unknown => {
  const items = (json as { readonly items?: unknown } | undefined)?.items;
  if (!Array.isArray(items)) return json;
  const summary = items.find(
    (frame): frame is { readonly event: string; readonly data: unknown } =>
      typeof frame === "object" &&
      frame !== null &&
      (frame as { event?: unknown }).event === "summary",
  );
  return summary === undefined ? json : summary.data;
};

/**
 * The framing of a streamed invoke (`createFunctionInvoke` with `stream: true`):
 * each event is one `{ event, data }`, with `data` a JSON string for
 * `text_delta`, `reasoning_delta` and `error`, the raw text of a fragment
 * for `json_delta`, and an object for `console` and `progress`. `start` and
 * `done` carry empty data and no frame, and an `error` event fails the
 * stream, as the unstreamed call fails (braintrust-sdk-javascript
 * `js/src/functions/stream.ts`). A plain call with `stream: true` returns
 * `{ items }`; core fails it on an `error` event as `.stream()` does.
 */
export const sse: StreamFraming = {
  collect: (text, contentType) => events.collect(quoteJsonDeltas(text), contentType),
  stream: (open) =>
    events.stream(
      Effect.map(open, (framed) => ({
        ...framed,
        body: Stream.suspend(() => {
          let pending = "";
          return framed.body.pipe(
            Stream.decodeText(),
            Stream.map((chunk) => {
              pending += chunk;
              const end = lastEventEnd(pending);
              const complete = pending.slice(0, end);
              pending = pending.slice(end);
              return quoteJsonDeltas(complete);
            }),
            Stream.concat(Stream.suspend(() => Stream.make(quoteJsonDeltas(pending)))),
            Stream.encodeText,
          );
        }),
      })),
    ),
};

/**
 * The framing of a streamed eval (`evalLaunch` with `stream: true`, chosen
 * by the `dev.braintrust#framing` trait in patches/evals/eval-stream): the
 * events of {@link sse}, plus `progress_bar_*` and the closing `summary`,
 * which is what a plain call with `stream: true` returns.
 */
export const evalSse: StreamFraming = {
  // `POST /v1/eval` streams with no `content-type`, so a body without one
  // that opens with a whole event is read as the event stream. The spread
  // keeps core's `error` frame.
  collect: (text, contentType) => {
    const collected = sse.collect(
      text,
      contentType ?? (opensWithEvent(text) ? "text/event-stream" : undefined),
    );
    return collected === undefined || collected.nonJson
      ? collected
      : { ...collected, json: summaryOf(collected.json) };
  },
  stream: sse.stream,
};
