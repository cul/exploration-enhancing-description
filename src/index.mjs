/**
 * S3-triggered pipeline (Node.js Lambda):
 *   1. New architectural-drawing image or PDF lands in S3.
 *   2. Claude (Bedrock) describes it as a MARC record -> saved as <name>.marcxml
 *   3. Claude (Bedrock) grades that MARCXML against rubric documents -> saved as <name>-assessment.txt
 */

import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Configuration (Lambda environment variables)
// ---------------------------------------------------------------------------
const GENERATOR_MODEL_ID = process.env.GENERATOR_MODEL_ID;           // Bedrock inference profile ID
const ASSESSOR_MODEL_ID = process.env.ASSESSOR_MODEL_ID || GENERATOR_MODEL_ID;
const RUBRIC_BUCKET = process.env.RUBRIC_BUCKET;
const RUBRIC_PREFIX = process.env.RUBRIC_PREFIX || "rubrics/";
const MAX_IMAGE_EDGE = parseInt(process.env.MAX_IMAGE_EDGE || "2000", 10);
const BUNDLED_RUBRIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "rubrics");
const INCLUDE_IMAGE_IN_ASSESSMENT = (process.env.INCLUDE_IMAGE_IN_ASSESSMENT || "true").toLowerCase() === "true";

const IMAGE_SUFFIXES = [".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".gif"];
const PDF_SUFFIXES = [".pdf"];
const SOURCE_SUFFIXES = [...IMAGE_SUFFIXES, ...PDF_SUFFIXES];
const MAX_IMAGE_BYTES = 3_700_000; // stay under Bedrock's ~3.75 MB per-image limit
const MARC_NS = "http://www.loc.gov/MARC21/slim";
// Rubric files looked up under RUBRIC_PREFIX in S3, with fallback to the copies bundled in src/rubrics.
const RUBRIC_FILES = ["excellent.docx", "good.docx", "poor.docx", "fail.docx"];

const s3 = new S3Client({});
const bedrock = new BedrockRuntimeClient({ maxAttempts: 4, retryMode: "adaptive" });

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
const CATALOGER_SYSTEM = `You are an expert archival and visual-materials cataloger creating MARC 21 bibliographic records for architectural drawings.

Output rules:
- Respond with exactly one MARCXML <record> element in the namespace ${MARC_NS}, and nothing else (no prose, no markdown fences).
- Include a <leader> with Leader/06 = "k" (two-dimensional nonprojectable graphic), Leader/07 = "m" or "c" as appropriate, and Leader/09 = "a" (UCS/Unicode). Use zeros for the record length and base address positions.
- Include an 008 control field using the Visual Materials layout (type of visual material "l" for technical drawing where appropriate). Use "|" for positions you cannot determine.
- Include an 007 field for nonprojected graphics where you can.
- Escape XML special characters (&, <, >) in field content.

Content rules:
- Transcribe titles, architect/firm names, project names, addresses, dates, sheet numbers, scales and other text exactly as they appear on the drawing (especially in the title block).
- Supply a devised title in square brackets in 245 if no formal title appears.
- Use 300 for extent and physical description; 255 for scale if stated; 520 for a summary of what is depicted (plan, elevation, section, detail, etc.).
- Use 100/110 and 700/710 for architects, firms, delineators, with relator terms ($e) where clear.
- Use 650 and 655 (e.g. Art & Architecture Thesaurus terms with $2 aat) for subject and genre/form.
- Never invent facts. If something is inferred rather than read from the drawing, bracket it and/or explain it in a 500 note. If text is illegible, say so in a note rather than guessing.`;

const ASSESSOR_SYSTEM = `You are a senior cataloging quality reviewer. You will be given rubric documents that define four quality levels for MARC records: excellent, good, poor, and fail. Apply those rubrics faithfully and consistently; they take precedence over your own preferences.

Your response MUST begin with a single line in exactly this form:
RATING: <excellent|good|poor|fail>

After that line, give a concise justification that cites specific fields and specific rubric criteria, followed by a short list of the most important corrections that would raise the rating.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function getObjectBytes(bucket, key) {
  const resp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return Buffer.from(await resp.Body.transformToByteArray());
}

/** Normalize any supported image (incl. large/CMYK/multi-page TIFF) to a JPEG Claude accepts. */
async function prepareImage(raw) {
  let quality = 92;
  while (true) {
    const data = await sharp(raw, { limitInputPixels: false, page: 0 })
      .rotate() // honor EXIF orientation
      .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
    if (data.length <= MAX_IMAGE_BYTES || quality <= 50) {
      return { kind: "image", mediaType: "image/jpeg", b64: data.toString("base64") };
    }
    quality -= 8;
  }
}

/** PDFs are sent to Claude as-is, base64-encoded (assumes the PDF fits within the request limits). */
function preparePdf(raw) {
  // return { kind: "pdf", mediaType: "application/pdf", b64: raw.toString("base64") };
  return { kind: "pdf", mediaType: "application/pdf", b64: raw };
}

/** Normalize an uploaded source file (image or PDF) into { kind, mediaType, b64 }. */
async function prepareSource(raw, key) {
  return PDF_SUFFIXES.some(s => key.toLowerCase().endsWith(s)) ? preparePdf(raw) : prepareImage(raw);
}

/** InvokeModel (Anthropic Messages format) content block for the source file. */
function sourceContentBlock(source) {
  const type = source.kind === "pdf" ? "document" : "image";
  return { type, source: { type: "base64", media_type: source.mediaType, data: source.b64 } };
}

async function callClaude(modelId, system, messages, maxTokens = 8000) {
  const body = {
    anthropic_version: "bedrock-2023-05-31",
    max_tokens: maxTokens,
    system,
    messages,
  };
  const resp = await bedrock.send(new InvokeModelCommand({
    modelId,
    contentType: "application/json",
    accept: "application/json",
    body: JSON.stringify(body),
  }));
  const payload = JSON.parse(new TextDecoder().decode(resp.body));
  return (payload.content || []).filter(b => b.type === "text").map(b => b.text).join("");
}

/** Extract the <record>, check it is well-formed and structurally plausible MARCXML, return a full document. */
function toMarcXmlDocument(text) {
  const match = text.match(/<(?:marc:)?record\b[\s\S]*?<\/(?:marc:)?record>/);
  if (!match) throw new Error("Response contained no <record> element");
  let xml = match[0];

  // Normalize an optional "marc:" prefix to the default namespace, and make sure the namespace is declared.
  xml = xml.replace(/<(\/?)marc:/g, "<$1").replace(/\sxmlns:marc="[^"]*"/, "");
  if (!/^<record[^>]*\sxmlns=/.test(xml)) xml = xml.replace(/^<record/, `<record xmlns="${MARC_NS}"`);

  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error(`XML is not well-formed: ${valid.err.msg} (line ${valid.err.line})`);

  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", isArray: n => ["controlfield", "datafield", "subfield"].includes(n) }).parse(xml);
  const rec = parsed.record;
  const leader = typeof rec.leader === "string" ? rec.leader : String(rec.leader ?? "");
  if (leader.length !== 24) throw new Error(`Leader must be 24 characters (got ${leader.length})`);
  if (!(rec.controlfield || []).some(f => f.tag === "008")) throw new Error("Missing 008 control field");
  if (!(rec.datafield || []).some(f => f.tag === "245")) throw new Error("Missing 245 title field");
  for (const df of rec.datafield || []) {
    if (!/^\d{3}$/.test(df.tag)) throw new Error(`Invalid datafield tag "${df.tag}"`);
    if (!df.subfield?.length) throw new Error(`Datafield ${df.tag} has no subfields`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<collection xmlns="${MARC_NS}">\n${xml}\n</collection>\n`;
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

/**
 * Load each rubric in RUBRIC_FILES from s3://RUBRIC_BUCKET/RUBRIC_PREFIX<filename>,
 * falling back to the copy bundled in src/rubrics when the S3 object is missing.
 */
async function loadRubricBlocks() {
  const blocks = [];
  for (const filename of RUBRIC_FILES) {
    const key = `${RUBRIC_PREFIX}${filename}`;
    let bytes = await getObjectBytesIfExists(RUBRIC_BUCKET, key);
    if (bytes) {
      console.log(`Using rubric s3://${RUBRIC_BUCKET}/${key}`);
    } else {
      console.log(`Rubric s3://${RUBRIC_BUCKET}/${key} not found; using bundled ${filename}`);
      bytes = await readFile(path.join(BUNDLED_RUBRIC_DIR, filename));
    }
    const name = `${filename.replace(/\.docx$/i, "")} rubric`; // e.g. "excellent rubric"
    blocks.push({ document: { format: "docx", name, source: { bytes } } });
  }
  // Some models reject a cache point directly after a document block, so end the cached prefix with text.
  blocks.push({ text: "The four documents above are the rubrics (excellent, good, poor, fail)." });
  blocks.push({ cachePoint: { type: "default" } }); // cache rubrics across invocations
  return blocks;
}

// ---------------------------------------------------------------------------
// Pipeline steps
// ---------------------------------------------------------------------------
async function generateMarcXml(source, filename) {
  const messages = [{
    role: "user",
    content: [
      sourceContentBlock(source),
      { type: "text", text: `Catalog this architectural drawing (source file: ${filename}). Return MARCXML only.` },
    ],
  }];
  const text = await callClaude(GENERATOR_MODEL_ID, CATALOGER_SYSTEM, messages);
  try {
    return toMarcXmlDocument(text);
  } catch (err) { // one repair attempt, telling Claude what went wrong
    console.warn(`First MARCXML attempt failed (${err.message}); retrying`);
    messages.push(
      { role: "assistant", content: text },
      { role: "user", content: `That output was not valid MARCXML (${err.message}). Return only one corrected MARCXML <record> element.` },
    );
    return toMarcXmlDocument(await callClaude(GENERATOR_MODEL_ID, CATALOGER_SYSTEM, messages));
  }
}

async function assessMarcXml(marcXml, source) {
  // Uses the Converse API (rather than InvokeModel) because it accepts DOCX rubric documents natively.
  const content = await loadRubricBlocks();
  if (INCLUDE_IMAGE_IN_ASSESSMENT) {
    content.push({ text: "The original drawing the record describes:" });
    const bytes = Buffer.from(source.b64, "base64");
    content.push(source.kind === "pdf"
      ? { document: { format: "pdf", name: "original drawing", source: { bytes } } }
      : { image: { format: "jpeg", source: { bytes } } });
  }
  content.push({ text: `Assess this MARC record (MARCXML) against the rubrics:\n\n${marcXml}` });

  const resp = await bedrock.send(new ConverseCommand({
    modelId: ASSESSOR_MODEL_ID,
    system: [{ text: ASSESSOR_SYSTEM }],
    messages: [{ role: "user", content }],
    inferenceConfig: { maxTokens: 4000 },
  }));
  const u = resp.usage || {};
  console.log(`Assessor tokens: input=${u.inputTokens} cacheWrite=${u.cacheWriteInputTokens ?? 0} cacheRead=${u.cacheReadInputTokens ?? 0} output=${u.outputTokens}`);
  let text = (resp.output?.message?.content || []).filter(b => b.text).map(b => b.text).join("");
  const match = text.match(/RATING:\s*(excellent|good|poor|fail)\b/i);
  const rating = match ? match[1].toLowerCase() : "fail";
  if (!match) text = `RATING: fail\n(Assessor response did not contain a valid rating line.)\n\n${text}`;
  return { rating, text };
}

// ---------------------------------------------------------------------------
// Lambda entry point
// ---------------------------------------------------------------------------
export const handler = async (event) => {
  for (const rec of event.Records || []) {
    const bucket = rec.s3.bucket.name;
    const key = decodeURIComponent(rec.s3.object.key.replace(/\+/g, " "));

    // Defensive guard against re-triggering on our own outputs or on rubric files.
    if (!SOURCE_SUFFIXES.some(s => key.toLowerCase().endsWith(s)) || key.startsWith(RUBRIC_PREFIX)) {
      console.log(`Skipping ${key}`);
      continue;
    }

    const base = key.slice(0, key.lastIndexOf("."));
    const marcKey = `${base}.marcxml`;
    const assessmentKey = `${base}-assessment.txt`;
    const filename = key.split("/").pop();
    console.log(`Processing s3://${bucket}/${key}`);

    const source = await prepareSource(await getObjectBytes(bucket, key), key);

    // Step 1: image or PDF -> MARCXML
    const marcXml = await generateMarcXml(source, filename);
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: marcKey, Body: marcXml, ContentType: "application/marcxml+xml; charset=utf-8",
    }));
    console.log(`Wrote s3://${bucket}/${marcKey}`);

    // Step 2: MARCXML -> quality assessment
    const { rating, text } = await assessMarcXml(marcXml, source);
    await s3.send(new PutObjectCommand({
      Bucket: bucket, Key: assessmentKey, Body: text, ContentType: "text/plain; charset=utf-8",
      Metadata: { "quality-rating": rating },
    }));
    console.log(`Wrote s3://${bucket}/${assessmentKey} (rating=${rating})`);
  }
  return { status: "ok" };
};
