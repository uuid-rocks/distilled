#!/usr/bin/env -S node --conditions=bun
/**
 * generate — compile the Braintrust Smithy models (one per spec tag,
 * converted in-process by scripts/convert.ts) into the Braintrust Effect SDK.
 *
 * Output: src/services/<tag_slug>.ts  +  src/services/index.ts
 *
 * The RFC-6902 patches in patches/<model>/*.json apply to the Smithy models
 * via finalizeConvert in scripts/convert.ts — never here.
 */

import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { type SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { streamsOutput } from "@distilled.cloud/dev/codegen/members";
import {
  ERROR_MATCHERS_TRAIT,
  NULLABLE_TRAIT,
  RAW_RESPONSE_TRAIT,
} from "@distilled.cloud/dev/codegen/openapi";

const SENSITIVE_TRAIT = "smithy.api#sensitive";
/** The src/traits.ts framing a streaming operation uses, set by its patch. */
const FRAMING_TRAIT = "dev.braintrust#framing";

const camel = (slug: string): string =>
  slug
    .split("_")
    .filter(Boolean)
    .map((s, i) => (i === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1)))
    .join("");

const spec: SdkSpec = {
  nullableTrait: NULLABLE_TRAIT,
  errorMatchersTrait: ERROR_MATCHERS_TRAIT,

  extraBindings: [
    {
      trait: RAW_RESPONSE_TRAIT,
      binding: "rawResponse",
      pipe: "T.RawResponse()",
      rootPipe: "T.RawResponseRoot()",
    },
  ],

  memberTraitPipes: {
    [SENSITIVE_TRAIT]: "T.SensitiveValue",
  },

  // `oneOf` unions (function data, prompt messages, automation configs) get
  // a schema per arm: that is what lets the protocol wrap a sensitive member
  // inside one (a websocket function's `credentials_secret`) in Redacted,
  // and what validating response modes check against.
  unionStyle: "untagged",

  paginationProfiles: {
    keyset: {
      strategy: "paginateKeyset",
      itemsFallback: "objects",
    },
    cursor: {
      strategy: "paginateCursor",
      itemsFallback: "events",
    },
    // The two token lists that ignore their paging parameters
    // (patches/*/single-page-lists.patch.json): core's default strategy
    // reads them in one request.
    single: {
      itemsFallback: "objects",
    },
  },
  paginationProfileFor: (trait) => trait?.mode,

  sourceNote: ".generated-specs (specs/spec-mirror-braintrust/specs/openapi.json)",

  // An operation whose patch makes it stream Server-Sent Events
  // (`functions/invoke-function-stream`, `evals/eval-stream`) generates as
  // API.makeStreaming with an SSE framing from src/traits.ts: the one its
  // patch names in FRAMING_TRAIT, else `T.sse`.
  streams: true,
  operationDecl: {
    extraConfig: (ctx) => {
      if (!streamsOutput(ctx.op.def.traits)) return [];
      const framing = ctx.op.def.traits?.[FRAMING_TRAIT] ?? "sse";
      if (typeof framing !== "string" || !/^\w+$/.test(framing)) {
        throw new Error(`${ctx.op.id}: ${FRAMING_TRAIT} must name a framing in src/traits.ts`);
      }
      return [`framing: T.${framing}`];
    },
    contextType: "BraintrustOpContext",
    commonErrorType: "BraintrustOpError",
    serviceErrors: "BraintrustServiceErrors",
    protocol: "BraintrustProtocol",
    retry: "Retry.Retry",
    noAuth: { protocol: "BraintrustPublicProtocol", contextType: "BraintrustPublicOpContext" },
  },

  postProcess: (code) =>
    code.includes("Redacted.Redacted<")
      ? code.replace(
          `import * as S from "@distilled.cloud/core/schema-lite";\n`,
          `import * as S from "@distilled.cloud/core/schema-lite";\nimport * as Redacted from "effect/Redacted";\n`,
        )
      : code,
};

runGeneratorCli({
  description: "Generate the Braintrust Effect SDK from the Smithy models",
  convert: () => import("./convert.ts"),
  root: `${import.meta.dirname}/..`,
  barrelExportName: camel,
  spec: () => spec,
});
