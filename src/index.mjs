/**
 * Batch pipeline run by an AWS Step Functions state machine (see template.yaml). This one code bundle
 * exports three Lambda handlers, one per step:
 *
 *   prepareBatch   – started when a file named exactly "description-config.json" is uploaded. The folder that
 *                    holds it is the batch folder (${batchPath}), which must contain:
 *                      - avery-indexing-manual.md
 *                      - rubric.md
 *                      - input/*.pdf   (one or more PDFs)
 *                    Checks those files, validates the config, and lists the PDFs.
 *
 *   processPdf     – run once per PDF (in parallel, via a Map state):
 *                      1. Claude (Bedrock, marc_record_creation_model) creates a MARCXML record, validated and
 *                         retried up to marc_record_creation_retries times
 *                         -> ${batchPath}/output/${pdfFileName}.marcxml
 *                      2. Claude (Bedrock, marc_record_assessment_model) assesses that record against rubric.md
 *                         -> ${batchPath}/output/${pdfFileName}-assessment.md
 *                    Returns its errors and token usage instead of writing them anywhere.
 *
 *   finalizeBatch  – runs once after every PDF is done (or right after prepareBatch if the batch is invalid).
 *                    Combines all errors and token counts into ${batchPath}/result.txt and, if anything
 *                    failed, ${batchPath}/errors.txt.
 *
 * Data passed between steps must stay under Step Functions' 256 KB limit, so only S3 keys, config values,
 * error messages and token counts are passed – never file contents.
 */

import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { XMLParser, XMLValidator } from "fast-xml-parser";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const CONFIG_FILENAME = "description-config.json";
const MANUAL_FILENAME = "avery-indexing-manual.md";
const RUBRIC_FILENAME = "rubric.md";

// Model ID -> on-demand Bedrock pricing in USD.
const SUPPORTED_MODELS = {
  "us.anthropic.claude-haiku-5-5": {
    estimatedCostPerMillionInputTokens: 0.10,
    estimatedCostPerMillionOutputTokens: 0.50,
  },
  "us.anthropic.claude-sonnet-5-5": {
    estimatedCostPerMillionInputTokens: 2.00,
    estimatedCostPerMillionOutputTokens: 10.00,
  },
  "us.anthropic.claude-opus-5-5": {
    estimatedCostPerMillionInputTokens: 4.00,
    estimatedCostPerMillionOutputTokens: 20.00,
  },
};
const DEFAULT_RETRIES = 1;
const MAX_TOKENS = 16000;
const MARC_NS = "http://www.loc.gov/MARC21/slim";

const RESULT_SUCCESS = "Success";
const RESULT_ERRORS = "Errors encountered - see errors.txt for details";

const s3 = new S3Client({});
const bedrock = new BedrockRuntimeClient({
  maxAttempts: 4,
  retryMode: "adaptive",
});

// ---------------------------------------------------------------------------
// Prompts (verbatim from the workflow spec)
// ---------------------------------------------------------------------------
const getMarcCreationPrompt = (pdfFileName) =>
  `
  # Background information
  - I have included a file called "${MANUAL_FILENAME}". This manual is a guide for how to properly describe the content in a given document when creating a MARC catalog record for that document.
  - I have also included a "${RUBRIC_FILENAME}" file, which contains guidelines for creating and assessing the quality of MARC records. There are four grades: Excellent, Good, Poor, and Fail. Examine this document as well.
  - I have also included a file called "${pdfFileName}", which is a file that I want to describe in a new MARC record.

  # What I want you to do
  - Create a valid MARCXML record that describes the content given in "${pdfFileName}".
  - Refer to the "${RUBRIC_FILENAME}" and "${MANUAL_FILENAME}" files to create a MARC record with the best possible quality. The MARCXML output that you create will be evaluated at a later time using the Excellent, Good, Poor, or Fail tiers defined in "${RUBRIC_FILENAME}".
  - Return only MARCXML in your response.

  # Some specific instructions to keep in mind when generating the MARC 008 field value

  The 008 control field MUST be exactly 40 characters. Every position must be
  filled; blanks are literal space characters, not omitted. Never collapse,
  trim, or drop spaces.

  Before you write any output, build the 008 field segment by segment,
  following the table below. While building it, think of each blank as "#"
  so that you can count it. Each segment must have exactly the stated number
  of characters:

  | Positions | Len | Element                         | Rules |
  |-----------|-----|---------------------------------|-------|
  | 00-05     | 6   | Date entered on file            | yymmdd (today's date) |
  | 06        | 1   | Type of date / pub status       | usually "s" (single known date); "m" for a range; "n" if unknown |
  | 07-10     | 4   | Date 1                          | 4-digit year; use "u" for unknown digits (e.g., 19uu) |
  | 11-14     | 4   | Date 2                          | "####" if not applicable |
  | 15-17     | 3   | Place of publication            | MARC country code, padded with # to 3 chars (e.g., "nyu", "xx#", "enk") |
  | 18-21     | 4   | Illustrations                   | up to 4 codes, left-justified, padded with # (e.g., "a###"; "####" if none) |
  | 22        | 1   | Target audience                 | "#" if unknown/general |
  | 23        | 1   | Form of item                    | "#" for regular print; "o" for online; "s" for electronic |
  | 24-27     | 4   | Nature of contents              | up to 4 codes, padded with # ("####" if none) |
  | 28        | 1   | Government publication          | "#" if not a government publication |
  | 29        | 1   | Conference publication          | "0" or "1" |
  | 30        | 1   | Festschrift                     | "0" or "1" |
  | 31        | 1   | Index                           | "0" or "1" |
  | 32        | 1   | Undefined                       | always "#" |
  | 33        | 1   | Literary form                   | "0" = not fiction; "1" = fiction; etc. |
  | 34        | 1   | Biography                       | "#" if no biographical material |
  | 35-37     | 3   | Language                        | MARC language code (e.g., "eng") |
  | 38        | 1   | Modified record                 | "#" |
  | 39        | 1   | Cataloging source               | "d" (other) |

  If a value in positions 18-34 or 38-39 cannot be determined from the PDF,
  use the fill character "|" rather than leaving the position out. Never use
  "|" in positions 00-17.

  Check the assembled value segment by segment against these running totals:
  6, 7, 11, 15, 18, 22, 23, 24, 28, 29, 30, 31, 32, 33, 34, 35, 38, 39, 40.
  If the total is not exactly 40, fix the segment that is wrong and check
  again. Then replace every "#" with a single space.

  Worked example (a 2023 nonfiction book published in New York, in English,
  no illustrations, no index):
    With # for blanks: 240115s2023####nyu###########000#0#eng#d   (40 characters)
    In the record:     <controlfield tag="008">240115s2023    nyu           000 0 eng d</controlfield>

  Note that positions 18-28 in this example are 11 consecutive spaces.
  Runs of spaces like this are where errors most often occur. Count them.

  The controlfield must contain exactly 40 characters, with no leading or
  trailing whitespace and no line breaks inside the element.
  `;

const getMarcRetryPrompt = (errMessage) =>
  `That output was not valid MARCXML (${errMessage}). Return only one corrected MARCXML <record> element.`;

const getAssessmentPrompt = (pdfFileName) => {
  const marcFileName = `${pdfFileName}.marcxml`;
  return `I have included a file called "${MANUAL_FILENAME}". This manual is a guide for how to properly describe the content in a given document when creating a MARC catalog record for that document.
I have also included a "${RUBRIC_FILENAME}" file, which contains guidelines for creating and assessing the quality of MARC records. There are four grades: Excellent, Good, Poor, and Fail. Examine this document as well.
I have also included a file called "${marcFileName}" that was generated by an LLM. "${marcFileName}" contains a MARCXML description of the included PDF document "${pdfFileName}".
What I want you to do:
- Create a written assessment of whether the "${marcFileName}" MARC record meets the Excellent, Good, Poor, or Fail tiers defined in "${RUBRIC_FILENAME}". In your analysis, also consider the content of the "${pdfFileName}" file that the "${marcFileName}" is describing, and also consider the "${MANUAL_FILENAME}" file that provides guidance about good cataloging practices. The assessment output should be formatted as Markdown. The first line of the output must be "# Verdict: {qualityTier}", where {qualityTier} is one of the allowed quality tier values: Excellent, Good, Poor, or Fail.`;
};

// ---------------------------------------------------------------------------
// Error and token collection (passed between steps as plain JSON)
// ---------------------------------------------------------------------------
/** Collects timestamped error messages for one step. `messages` is returned to Step Functions. */
class ErrorList {
  constructor() {
    this.messages = [];
  }

  log(message) {
    console.error(message);
    this.messages.push(`[${new Date().toISOString()}] ${message}`);
  }
}

/**
 * Turn a byte count into a short readable size, e.g. 512 -> "512 B", 1536 -> "1.5 KB", 2621440 -> "2.5 MB".
 * Uses 1024 bytes per KB.
 * Returns "unknown" if the given bytes value is < 0 or a non-finite number.
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * Turn milliseconds into a short readable duration, e.g. 5000 -> "5s", 3725000 -> "1h 2m 5s".
 * Returns "unknown" if the given ms value is < 0 or a non-finite number.
 */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const totalSeconds = Math.round(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return [h && `${h}h`, (h || m) && `${m}m`, `${s}s`].filter(Boolean).join(" ");
}

// Pipeline steps that use a model. Token usage is tracked separately for each one.
const STEP_CREATION = "creation";
const STEP_ASSESSMENT = "assessment";
const STEPS = [
  { key: STEP_CREATION, label: "MARC Generation Model", configField: "creationModel" },
  { key: STEP_ASSESSMENT, label: "MARC Assessment Model", configField: "assessmentModel" },
];

/** Processing summary, including token usage per model and item:
 * {
 *   byModel: { [modelId]: { requests, input, output } },
 *   byItem:  { [itemKey]: { requests, size, qualityTier, creation: { input, output }, assessment: { input, output } } }
 * }
 * `config` (the parsed description-config.json) names the model used for each step; it is used for the CSV
 * column headers and per-step cost estimates.
 */
class ProcessingSummary {
  constructor(config = null) {
    this.byModel = {};
    this.byItem = {};
    this.stepModels = Object.fromEntries(
      STEPS.map((s) => [s.key, config?.[s.configField] ?? null]),
    );
  }

  add_by_model(modelId, inputTokens, outputTokens, requests = 1) {
    const t = (this.byModel[modelId] ??= { requests: 0, input: 0, output: 0 });
    t.requests += requests;
    t.input += inputTokens;
    t.output += outputTokens;
  }

  /** Add token usage for one step (STEP_CREATION or STEP_ASSESSMENT) of one item. */
  add_by_item(itemKey, step, inputTokens, outputTokens, requests = 1) {
    const t = this.item_entry(itemKey);
    t.requests += requests;
    t[step].input += inputTokens;
    t[step].output += outputTokens;
  }

  merge(processingSummary) {
    this.merge_by_model(processingSummary.byModel);
    this.merge_by_item(processingSummary.byItem);
  }

  /** Add another tally's `byModel` object (e.g. one returned by a processPdf step). */
  merge_by_model(byModel) {
    for (const [modelId, t] of Object.entries(byModel || {})) {
      this.add_by_model(modelId, t.input ?? 0, t.output ?? 0, t.requests ?? 0);
    }
  }
  merge_by_item(byItem) {
    for (const [itemName, t] of Object.entries(byItem || {})) {
      const entry = this.item_entry(itemName);
      entry.requests += t.requests ?? 0;
      for (const { key } of STEPS) {
        entry[key].input += t[key]?.input ?? 0;
        entry[key].output += t[key]?.output ?? 0;
      }
      this.set_item_size(itemName, t.size ?? 0);
      if (t.qualityTier) this.set_item_quality_tier(itemName, t.qualityTier);
    }
  }

  /** Record an item's file size in bytes. Sizes are set, not added up like token counts. */
  set_item_size(itemKey, bytes) {
    this.item_entry(itemKey).size = bytes;
  }

  /** Record the quality tier from an item's assessment verdict. */
  set_item_quality_tier(itemKey, qualityTier) {
    this.item_entry(itemKey).qualityTier = qualityTier;
  }

  /** The byItem entry for itemKey, created with every field at 0 the first time. */
  item_entry(itemKey) {
    return (this.byItem[itemKey] ??= {
      requests: 0,
      size: 0,
      qualityTier: "",
      ...Object.fromEntries(STEPS.map((s) => [s.key, { input: 0, output: 0 }])),
    });
  }

  /** An item's input and output tokens summed across all steps. */
  static item_totals(t) {
    return STEPS.reduce(
      (acc, { key }) => ({
        input: acc.input + t[key].input,
        output: acc.output + t[key].output,
      }),
      { input: 0, output: 0 },
    );
  }

  format() {
    const models = Object.entries(this.byModel);

    const lines = [
      "Token usage by model:",
    ];
    let totalCost = 0;
    for (const [modelId, t] of models) {
      const estimatedInputTokenCost = estimatedInputTokenCostForModel(modelId, t.input);
      const estimatedOutputTokenCost = estimatedOutputTokenCostForModel(modelId, t.output);
      totalCost += estimatedInputTokenCost;
      totalCost += estimatedOutputTokenCost;
      lines.push(
        `  ${modelId}: input=${t.input} ($${estimatedInputTokenCost.toFixed(4)}) output=${t.output} ($${estimatedOutputTokenCost.toFixed(4)}) (Bedrock requests: ${t.requests})`,
      );
    }

    // Also show total estimated token cost for entire batch
    lines.push(`\nTotal token cost: $${totalCost.toFixed(4)}`);

    return lines.join("\n");
  }

  format_item_summary() {
    const items = Object.entries(this.byItem).map(([itemName, t]) => [
      itemName,
      { ...t, ...ProcessingSummary.item_totals(t) },
    ]);
    const total = items.reduce(
      (acc, [, t]) => ({
        // t is the byItem entry plus its summed { input, output } token counts
        requests: acc.requests + t.requests,
        input: acc.input + t.input,
        output: acc.output + t.output,
      }),
      { requests: 0, input: 0, output: 0 },
    );
    const lines = [
      "Token usage by item:",
      `  Total: input=${total.input} output=${total.output} (${Object.keys(this.byItem).length} Files processed) (Bedrock requests: ${total.requests})`,
      "| File Name | Size | Total Tokens Used | Number of Requests | Input Tokens Used | Output Tokens Used |",
      "| :--- | :---: | :---: | :---: | :---: | :---: |",
    ];
    for (const [itemName, t] of items) {
      lines.push(
        `| ${itemName} | ${formatBytes(t.size)} | ${t.input + t.output} | ${t.requests} | ${t.input} | ${t.output} |`,
      );
    }
    return lines.join("\n");
  }

  /**
   * The byItem data as CSV, one row per file, with input/output tokens and estimated cost (USD) for each step.
   * Size is in raw bytes and costs are plain numbers so spreadsheets can sort and sum them.
   */
  format_csv() {
    // Quote a field if it contains a comma, quote or line break; double any quotes inside it.
    const field = (value) => {
      const s = String(value);
      return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    };
    const stepHeaders = STEPS.flatMap(({ key, label }) => {
      const name = `${label} (${this.stepModels[key] ?? "unknown model"})`;
      return [
        `${name} input tokens`,
        `${name} input token estimated cost`,
        `${name} output tokens`,
        `${name} output token estimated cost`,
      ];
    });
    const rows = [
      [
        "File Name",
        "Size (bytes)",
        "Number of Requests",
        ...stepHeaders,
        "Quality Tier",
      ],
    ];
    for (const [itemName, t] of Object.entries(this.byItem)) {
      const stepValues = STEPS.flatMap(({ key }) => {
        const modelId = this.stepModels[key];
        const { input, output } = t[key];
        return [
          input,
          estimatedInputTokenCostForModel(modelId, input).toFixed(6),
          output,
          estimatedOutputTokenCostForModel(modelId, output).toFixed(6),
        ];
      });
      rows.push([
        itemName,
        t.size,
        t.requests,
        ...stepValues,
        t.qualityTier || "[unavailable]",
      ]);
    }
    return `${rows.map((row) => row.map(field).join(",")).join("\n")}\n`;
  }
}

/* For the given modelId and inputTokenCount, returns the estimated cost */
const estimatedInputTokenCostForModel = (modelId, inputTokenCount) => {
  const modelData = SUPPORTED_MODELS[modelId];
  if (!modelData) { return 0; }

  return modelData.estimatedCostPerMillionInputTokens * (inputTokenCount / 1_000_000);
}

/* For the given modelId and outputTokenCount, returns the estimated cost */
const estimatedOutputTokenCostForModel = (modelId, outputTokenCount) => {
  const modelData = SUPPORTED_MODELS[modelId];
  if (!modelData) { return 0; }

  return modelData.estimatedCostPerMillionOutputTokens * (outputTokenCount / 1_000_000);
}

// ---------------------------------------------------------------------------
// S3 helpers
// ---------------------------------------------------------------------------
async function getObjectBytes(bucket, key) {
  const resp = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  return Buffer.from(await resp.Body.transformToByteArray());
}

/** Fetch an S3 object, or return null if it doesn't exist. */
async function getObjectBytesIfExists(bucket, key) {
  try {
    return await getObjectBytes(bucket, key);
  } catch (err) {
    if (err.name === "NoSuchKey") return null;
    throw err;
  }
}

async function objectExists(bucket, key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    if (err.name === "NotFound" || err.name === "NoSuchKey") return false;
    throw err;
  }
}

async function putText(bucket, key, body, contentType) {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
  console.log(`Wrote s3://${bucket}/${key}`);
}

/** List the .pdf files directly inside `${prefix}input/` (not in nested subfolders). */
async function listInputPdfKeys(bucket, inputPrefix) {
  const keys = [];
  let ContinuationToken;
  do {
    const resp = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: inputPrefix,
        ContinuationToken,
      }),
    );
    for (const obj of resp.Contents || []) {
      const rest = obj.Key.slice(inputPrefix.length);
      if (rest && !rest.includes("/") && rest.toLowerCase().endsWith(".pdf")) {
        keys.push(obj.Key);
      }
    }
    ContinuationToken = resp.IsTruncated
      ? resp.NextContinuationToken
      : undefined;
  } while (ContinuationToken);
  return keys.sort();
}

/**
 * S3 event notifications URL-encode object keys ("my batch" -> "my+batch"). AWS doesn't document whether the
 * EventBridge version does too, so use the key as given if it exists, otherwise the decoded form.
 */
async function resolveEventKey(bucket, rawKey) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    // A "URIError: URI malformed" error can come up when a batch folder has a literal "%" in
    // its name (like "100% batch"). This means that the rawKey wasn't url-encoded and
    // should be used as is without transformation.
    return rawKey;
  }
  if (decoded === rawKey || (await objectExists(bucket, rawKey))) return rawKey;
  return decoded;
}

// ---------------------------------------------------------------------------
// Config validation
// ---------------------------------------------------------------------------
/** Parse and validate description-config.json. Returns { config, errors }. */
function parseConfig(bytes) {
  const errors = [];
  let raw;
  try {
    raw = JSON.parse(bytes.toString("utf-8"));
  } catch (err) {
    return {
      config: null,
      errors: [`${CONFIG_FILENAME} is not valid JSON: ${err.message}`],
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      config: null,
      errors: [`${CONFIG_FILENAME} must contain a JSON object`],
    };
  }

  for (const field of [
    "marc_record_creation_model",
    "marc_record_assessment_model",
  ]) {
    if (raw[field] === undefined) {
      errors.push(`${CONFIG_FILENAME} is missing required field "${field}"`);
    } else if (!Object.hasOwn(SUPPORTED_MODELS, raw[field])) {
      errors.push(
        `${CONFIG_FILENAME} field "${field}" has unsupported value ${JSON.stringify(raw[field])}. Supported models: ${Object.keys(SUPPORTED_MODELS).join(", ")}`,
      );
    }
  }

  let retries = DEFAULT_RETRIES;
  if (raw.marc_record_creation_retries !== undefined) {
    retries = raw.marc_record_creation_retries;
    if (!Number.isInteger(retries) || retries < 0) {
      errors.push(
        `${CONFIG_FILENAME} field "marc_record_creation_retries" must be a non-negative integer (got ${JSON.stringify(retries)})`,
      );
    }
  }

  return {
    config: {
      creationModel: raw.marc_record_creation_model,
      assessmentModel: raw.marc_record_assessment_model,
      retries,
    },
    errors,
  };
}

// ---------------------------------------------------------------------------
// Bedrock helpers
// ---------------------------------------------------------------------------
function textDocumentBlock(title, text) {
  return {
    type: "document",
    title,
    source: { type: "text", media_type: "text/plain", data: text },
  };
}

function pdfDocumentBlock(title, bytes) {
  return {
    type: "document",
    title,
    source: {
      type: "base64",
      media_type: "application/pdf",
      data: bytes.toString("base64"),
    },
  };
}

/**
 * Send one InvokeModel request (Anthropic Messages format). Every call is a fresh, self-contained request:
 * no system prompt and no context beyond the messages passed in.
 *
 * We pass the itemKey of the record the prompt is related to and the pipeline step (STEP_CREATION or STEP_ASSESSMENT),
 * in order to track token usage per item and per step.
 *
 * Token usage is read from the `usage` object in the response body.
 *
 * Returns { content, text } where `content` is the full assistant content array (thinking blocks included,
 * so it can be sent back unchanged in a follow-up turn) and `text` is the concatenated text output.
 */
async function invokeClaude(modelId, itemKey, step, messages, processingSummary) {
  const command = new InvokeModelCommand({
    modelId,
    contentType: "application/json",
    accept: "application/json",
    body: JSON.stringify({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: MAX_TOKENS,
      messages,
    }),
  });

  const resp = await bedrock.send(command);
  const payload = JSON.parse(new TextDecoder().decode(resp.body));

  // Cache fields are 0 today (no prompt caching); included so totals stay right if caching is added.
  const usage = payload.usage || {};
  const inputTokens =
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0);
  const outputTokens = usage.output_tokens ?? 0;
  processingSummary.add_by_model(modelId, inputTokens, outputTokens);
  processingSummary.add_by_item(itemKey, step, inputTokens, outputTokens);
  console.log(
    `${modelId}: input=${inputTokens} output=${outputTokens} stop_reason=${payload.stop_reason} for=${itemKey} step=${step}`,
  );

  if (payload.stop_reason === "refusal") {
    throw new Error(
      `Model declined the request (stop_reason "refusal"${payload.stop_details?.category ? `, category "${payload.stop_details.category}"` : ""})`,
    );
  }

  const content = payload.content || [];
  const text = content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  if (payload.stop_reason === "max_tokens") {
    console.warn(
      `${modelId}: response was cut off at max_tokens (${MAX_TOKENS})`,
    );
  }
  return { content, text, stopReason: payload.stop_reason };
}

// ---------------------------------------------------------------------------
// MARCXML validation
// ---------------------------------------------------------------------------
/** Extract the <record>, check it is well-formed and structurally plausible MARCXML, return a full document. */
function toMarcXmlDocument(text) {
  const match = text.match(/<(?:marc:)?record\b[\s\S]*?<\/(?:marc:)?record>/);
  if (!match) throw new Error("Response contained no <record> element");
  let xml = match[0];

  // Normalize an optional "marc:" prefix to the default namespace, and make sure the namespace is declared.
  xml = xml.replace(/<(\/?)marc:/g, "<$1").replace(/\sxmlns:marc="[^"]*"/, "");
  if (!/^<record[^>]*\sxmlns=/.test(xml))
    xml = xml.replace(/^<record/, `<record xmlns="${MARC_NS}"`);

  const valid = XMLValidator.validate(xml);
  if (valid !== true)
    throw new Error(
      `XML is not well-formed: ${valid.err.msg} (line ${valid.err.line})`,
    );

  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    isArray: (n) => ["controlfield", "datafield", "subfield"].includes(n),
  }).parse(xml);
  const rec = parsed.record;
  const leader =
    typeof rec.leader === "string" ? rec.leader : String(rec.leader ?? "");
  if (leader.length !== 24)
    throw new Error(`Leader must be 24 characters (got ${leader.length})`);
  if (!(rec.controlfield || []).some((f) => f.tag === "008"))
    throw new Error("Missing 008 control field");
  if (!(rec.datafield || []).some((f) => f.tag === "245"))
    throw new Error("Missing 245 title field");
  for (const df of rec.datafield || []) {
    if (!/^\d{3}$/.test(df.tag))
      throw new Error(`Invalid datafield tag "${df.tag}"`);
    if (!df.subfield?.length)
      throw new Error(`Datafield ${df.tag} has no subfields`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<collection xmlns="${MARC_NS}">\n${xml}\n</collection>\n`;
}

// ---------------------------------------------------------------------------
// Per-PDF pipeline steps
// ---------------------------------------------------------------------------
/**
 * Create a MARCXML record for one PDF. Retries up to `retries` times after the first attempt, re-sending the
 * whole conversation plus the retry message each time. Returns the MARCXML document, or null (after
 * logging an error) if no attempt produced valid MARCXML.
 */
async function createMarcRecord({
  pdfFileName,
  pdfBytes,
  manual,
  rubrics,
  config,
  processingSummary,
  errors,
}) {
  const messages = [
    {
      role: "user",
      content: [
        textDocumentBlock(MANUAL_FILENAME, manual),
        textDocumentBlock(RUBRIC_FILENAME, rubrics),
        pdfDocumentBlock(pdfFileName, pdfBytes),
        { type: "text", text: getMarcCreationPrompt(pdfFileName) },
      ],
    },
  ];

  const maxAttempts = 1 + config.retries;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      console.warn(
        `${pdfFileName}: MARCXML attempt ${attempt - 1} invalid (${lastError.message}); retry ${attempt - 1} of ${config.retries}`,
      );
      messages.push({
        role: "user",
        content: getMarcRetryPrompt(lastError.message),
      });
    }
    const { content, text } = await invokeClaude(
      config.creationModel,
      pdfFileName,
      STEP_CREATION,
      messages,
      processingSummary,
    );
    try {
      return toMarcXmlDocument(text);
    } catch (err) {
      lastError = err;
      // Keep the full assistant turn (including any thinking blocks) for the next retry.
      messages.push({ role: "assistant", content });
    }
  }

  errors.log(
    `${pdfFileName}: unable to create a valid MARCXML record after ${maxAttempts} attempt(s) (initial attempt + ${config.retries} retr${config.retries === 1 ? "y" : "ies"}). Last validation error: ${lastError.message}. Skipping assessment for this file.`,
  );
  return null;
}

/** Assess a MARCXML record against rubric.md. Returns the Markdown assessment text. */
async function assessMarcRecord({
  pdfFileName,
  pdfBytes,
  marcXml,
  manual,
  rubrics,
  config,
  processingSummary,
}) {
  const messages = [
    {
      role: "user",
      content: [
        textDocumentBlock(MANUAL_FILENAME, manual),
        textDocumentBlock(RUBRIC_FILENAME, rubrics),
        pdfDocumentBlock(pdfFileName, pdfBytes),
        textDocumentBlock(`${pdfFileName}.marcxml`, marcXml),
        { type: "text", text: getAssessmentPrompt(pdfFileName) },
      ],
    },
  ];
  const { text } = await invokeClaude(
    config.assessmentModel,
    pdfFileName,
    STEP_ASSESSMENT,
    messages,
    processingSummary,
  );
  if (!text.trim()) throw new Error("Assessment response contained no text");
  return text;
}

/** Run both steps for one PDF, logging (not throwing) any failure. */
async function runPdf({ bucket, prefix, pdfKey, config, processingSummary, errors }) {
  const pdfFileName = pdfKey.split("/").pop();
  const marcKey = `${prefix}output/${pdfFileName}.marcxml`;
  const assessmentKey = `${prefix}output/${pdfFileName}-assessment.md`;
  console.log(`Processing s3://${bucket}/${pdfKey}`);

  let manual, rubrics, pdfBytes;
  try {
    [manual, rubrics, pdfBytes] = await Promise.all([
      getObjectBytes(bucket, `${prefix}${MANUAL_FILENAME}`).then((b) =>
        b.toString("utf-8"),
      ),
      getObjectBytes(bucket, `${prefix}${RUBRIC_FILENAME}`).then((b) =>
        b.toString("utf-8"),
      ),
      getObjectBytes(bucket, pdfKey), // TODO : Handle large pdfs (> 15 MB?)
    ]);
  } catch (err) {
    errors.log(
      `${pdfFileName}: could not read input files from S3: ${err.name}: ${err.message}`,
    );
    return;
  }
  processingSummary.set_item_size(pdfFileName, pdfBytes.length);

  // Step A: PDF -> MARCXML
  let marcXml;
  try {
    marcXml = await createMarcRecord({
      pdfFileName,
      pdfBytes,
      manual,
      rubrics,
      config,
      processingSummary,
      errors,
    });
  } catch (err) {
    errors.log(
      `${pdfFileName}: MARC record creation request failed: ${err.name}: ${err.message}`,
    );
    return;
  }
  if (!marcXml) return;
  try {
    await putText(
      bucket,
      marcKey,
      marcXml,
      "application/marcxml+xml; charset=utf-8",
    );
  } catch (err) {
    errors.log(`${pdfFileName}: could not save ${marcKey}: ${err.message}`);
    return;
  }

  // Step B: MARCXML -> assessment
  try {
    const assessmentMarkdownResponse = await assessMarcRecord({
      pdfFileName,
      pdfBytes,
      marcXml,
      manual,
      rubrics,
      config,
      processingSummary,
    });
    await putText(
      bucket,
      assessmentKey,
      assessmentMarkdownResponse,
      "text/markdown; charset=utf-8",
    );
    // The assessmentMarkdownResponse is expected to start with `# Verdict: {qualityTier}`, so we will extract the value from this first line.
    const firstLine = assessmentMarkdownResponse.trimStart().split("\n", 1)[0];
    const qualityTier =
      firstLine.match(/^#\s*Verdict:\s*(.+?)\s*$/)?.[1] ?? null;
    if (qualityTier) processingSummary.set_item_quality_tier(pdfFileName, qualityTier);
  } catch (err) {
    errors.log(
      `${pdfFileName}: assessment failed: ${err.name}: ${err.message}`,
    );
  }
}

/** Check required files and config. Returns { config, pdfKeys } (config is null if invalid); logs problems. */
async function checkBatchInputs(bucket, prefix, errors) {
  const [manualExists, rubricsExist, configBytes, pdfKeys] = await Promise.all([
    objectExists(bucket, `${prefix}${MANUAL_FILENAME}`),
    objectExists(bucket, `${prefix}${RUBRIC_FILENAME}`),
    getObjectBytesIfExists(bucket, `${prefix}${CONFIG_FILENAME}`),
    listInputPdfKeys(bucket, `${prefix}input/`),
  ]);

  if (!manualExists)
    errors.log(`Missing required file: ${prefix}${MANUAL_FILENAME}`);
  if (!rubricsExist)
    errors.log(`Missing required file: ${prefix}${RUBRIC_FILENAME}`);
  if (pdfKeys.length === 0)
    errors.log(`No .pdf files found in ${prefix}input/`);

  let config = null;
  if (!configBytes) {
    errors.log(`Could not read ${prefix}${CONFIG_FILENAME}`);
  } else {
    const parsed = parseConfig(configBytes);
    for (const e of parsed.errors) errors.log(e);
    if (parsed.errors.length === 0) config = parsed.config;
  }
  return { config, pdfKeys };
}

// ---------------------------------------------------------------------------
// Step Functions handlers
// ---------------------------------------------------------------------------
/**
 * Step 1. Input: the EventBridge "Object Created" event for description-config.json.
 * Output: { skip, ok, bucket, prefix, config, pdfKeys, errors }
 *   skip – true if the uploaded file isn't exactly description-config.json (the state machine just ends)
 *   ok   – false if the batch is invalid (the state machine goes straight to finalizeBatch)
 */
export const prepareBatch = async (event) => {
  const bucket = event.detail.bucket.name;
  const configKey = await resolveEventKey(bucket, event.detail.object.key);

  // The EventBridge suffix rule also matches e.g. "old-description-config.json"; only the exact name starts a batch.
  if (configKey.split("/").pop() !== CONFIG_FILENAME) {
    console.log(`Skipping ${configKey}`);
    return { skip: true };
  }

  const batchPath = configKey.includes("/")
    ? configKey.slice(0, configKey.lastIndexOf("/"))
    : "";
  const prefix = batchPath ? `${batchPath}/` : "";
  console.log(`Preparing batch at s3://${bucket}/${prefix}`);

  const errors = new ErrorList();
  let config = null;
  let pdfKeys = [];
  try {
    ({ config, pdfKeys } = await checkBatchInputs(bucket, prefix, errors));
  } catch (err) {
    errors.log(
      `Unexpected error while checking batch inputs: ${err.name}: ${err.message}`,
    );
  }

  const ok = errors.messages.length === 0;
  if (ok) {
    console.log(
      `Config: creation=${config.creationModel} retries=${config.retries} assessment=${config.assessmentModel}; ${pdfKeys.length} PDF(s)`,
    );
  }
  return {
    skip: false,
    ok,
    bucket,
    prefix,
    config,
    pdfKeys,
    errors: errors.messages,
  };
};

/**
 * Step 2 (once per PDF, inside the Map state). Input: { bucket, prefix, config, pdfKey }.
 * Output: { pdfKey, errors, processingSummary } – errors are returned, not thrown, so one PDF never stops the others.
 */
export const processPdf = async ({ bucket, prefix, config, pdfKey }) => {
  const errors = new ErrorList();
  const processingSummary = new ProcessingSummary(config);
  try {
    await runPdf({ bucket, prefix, pdfKey, config, processingSummary, errors });
  } catch (err) {
    errors.log(
      `${pdfKey.split("/").pop()}: unexpected error: ${err.name}: ${err.message}`,
    );
  }
  return { pdfKey, errors: errors.messages, processingSummary };
};

/** Turn a Step Functions Catch result ({ Error, Cause }) into a readable message. */
function describeStepFailure(failure) {
  let detail = failure?.Cause ?? "";
  try {
    const cause = JSON.parse(detail);
    detail = cause.errorMessage || cause.errorType || detail;
  } catch {
    // Cause isn't JSON (e.g. a timeout); use it as-is.
  }
  return `${failure?.Error ?? "Unknown error"}${detail ? `: ${detail}` : ""}`;
}

/**
 * Step 3. Input: { input, executionStartTime } (see the FinalizeBatch state's Parameters in template.yaml).
 * `input` is prepareBatch's output, plus `results` (the Map state's array of processPdf outputs) when
 * PDFs were processed. `executionStartTime` is the state machine's start time ($$.Execution.StartTime).
 * Writes errors.txt (if there are errors) and result.txt.
 */
export const finalizeBatch = async ({ input, executionStartTime }) => {
  const { bucket, prefix, config, errors = [], results = [] } = input;
  // Run time up to this final step, which is effectively the whole execution.
  const runTimeMs = Date.now() - Date.parse(executionStartTime);
  const allErrors = [...errors];
  const processingSummary = new ProcessingSummary(config);

  for (const r of results) {
    if (r.failure) {
      // The processPdf Lambda itself failed (e.g. hit its 30-minute timeout) and the Map's Catch recorded it.
      allErrors.push(
        `[${new Date().toISOString()}] ${r.pdfKey.split("/").pop()}: processing step failed (${describeStepFailure(r.failure)}). Tokens used for this file before the failure are not included in result.txt.`,
      );
      continue;
    }
    allErrors.push(...(r.errors || []));
    processingSummary.merge(r.processingSummary);
  }

  const hasErrors = allErrors.length > 0;
  if (hasErrors) {
    await putText(
      bucket,
      `${prefix}errors.txt`,
      `${allErrors.join("\n")}\n`,
      "text/plain; charset=utf-8",
    );
  }
  // Written before result.txt, so the batch's files are all there once result.txt appears.
  await putText(
    bucket,
    `${prefix}breakdown.csv`,
    processingSummary.format_csv(),
    "text/csv; charset=utf-8",
  );
  const resultText = `${hasErrors ? RESULT_ERRORS : RESULT_SUCCESS}\n\n${processingSummary.format()}\n\nTotal run time: ${formatDuration(runTimeMs)}\n`;
  // TODO: Possibly re-add `\n\n${processingSummary.format_item_summary()}` to the output above if we want to show any per-item information in the result file.
  await putText(
    bucket,
    `${prefix}result.txt`,
    resultText,
    "text/plain; charset=utf-8",
  );
  return { hasErrors, errorCount: allErrors.length };
};
