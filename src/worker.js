// Low-Tox Scanner server: serves the page from ./public and handles POST /api/analyze,
// which sends a label photo to Gemini using the GEMINI_API_KEY secret (never sent to visitors).

const GEMINI_MODEL = "gemini-3.5-flash-lite"; // gemini-2.5-flash is closed to new API keys
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BASE64_CHARS = 8 * 1024 * 1024; // about 6 MB of image data

// Keep in sync with ANALYSIS_PROMPT in public/index.html (used there only when running inside Claude).
const ANALYSIS_PROMPT = `You are a precautionary "low-tox" ingredient auditor. The attached photo should show a product's ingredient label (cosmetics, personal care, household cleaning, or food).

1. Read the ingredient list exactly as printed (OCR). Correct obvious OCR typos to the standard INCI name. If the list is cut off or partly illegible, analyse what you can read and say so in the summary.
2. Assess EVERY ingredient you read, in label order, against well-known references: EU endocrine disruptor lists (EDLists), DEDuCT, ChemSec SIN List, ECHA assessments, Campaign for Safe Cosmetics Red List, EWG Skin Deep, and IARC classifications. Only cite a list if you are reasonably confident the ingredient appears on it. Use an empty array when nothing applies.
3. risk_level rules:
   - HIGH_RISK: confirmed or suspected endocrine disruptors, undisclosed "fragrance/parfum", formaldehyde releasers, known carcinogens/reproductive toxicants, strong sensitizers.
   - MODERATE_RISK: ethoxylated ingredients (PEGs, laureth/ceteareth, polysorbates) due to 1,4-dioxane/ethylene oxide contamination, harsh sulfates, silicones (precautionary), high-VOC solvents, common irritants.
   - LOW_RISK: well-studied benign ingredients.
   - UNKNOWN: you cannot identify the ingredient confidently.
4. overall_verdict: "AVOID" if any HIGH_RISK ingredient or any endocrine disruptor; "CAUTION" if any MODERATE_RISK or UNKNOWN; otherwise "LOW_TOX_APPROVED".
5. overall_score_out_of_10: integer 0-10 (10 = cleanest). AVOID scores 0-3, CAUTION 4-7, LOW_TOX_APPROVED 8-10.
6. product_name: brand/product name if visible on the photo, otherwise a short descriptive name like "Scanned Face Cream".
7. summary: 1-2 plain sentences naming the key concerns (or why it is clean).
8. reason: one short sentence per ingredient.

If the photo does not show a readable ingredient list, return {"error": "<short explanation of what is wrong, e.g. blurry, no ingredient list visible>"}.

Respond with ONLY a JSON object, no markdown, in this exact shape:
{"product_name": string, "overall_verdict": "AVOID"|"CAUTION"|"LOW_TOX_APPROVED", "overall_score_out_of_10": number, "summary": string, "ingredients": [{"scanned_name": string, "inci_name": string, "risk_level": "HIGH_RISK"|"MODERATE_RISK"|"LOW_RISK"|"UNKNOWN", "is_endocrine_disruptor": boolean, "flagged_by": string[], "reason": string}]}`;

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

async function analyze(request, env) {
  // Only accept requests made by this site's own page.
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return reply({ code: "forbidden" }, 403);
  }

  if (!env.GEMINI_API_KEY) return reply({ code: "not_configured" }, 500);

  if (env.SCAN_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.SCAN_LIMITER.limit({ key: ip });
    if (!success) return reply({ code: "too_many" }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ code: "bad_request", message: "Invalid request." }, 400);
  }
  const image = typeof body.image === "string" ? body.image : "";
  const mediaType = ALLOWED_TYPES.includes(body.mediaType) ? body.mediaType : "image/jpeg";
  if (!image) return reply({ code: "bad_request", message: "No photo received." }, 400);
  if (image.length > MAX_IMAGE_BASE64_CHARS) {
    return reply({ code: "bad_request", message: "That photo is too large." }, 413);
  }

  let res;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [
            { inline_data: { mime_type: mediaType, data: image } },
            { text: ANALYSIS_PROMPT }
          ] }],
          generationConfig: {
            responseMimeType: "application/json",
            maxOutputTokens: 8192,
            temperature: 0.2,
            thinkingConfig: { thinkingBudget: 1024 }
          }
        })
      }
    );
  } catch {
    return reply({ code: "upstream", message: "Couldn't reach Gemini." }, 502);
  }

  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 429) return reply({ code: "rate_limited" }, 429);
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test((data.error && data.error.message) || ""))) {
    console.error("Gemini rejected the API key:", res.status);
    return reply({ code: "not_configured" }, 500);
  }
  if (!res.ok) {
    console.error("Gemini error:", res.status, data.error && data.error.message);
    return reply({ code: "upstream", message: "The AI service returned an error." }, 502);
  }

  const cand = (data.candidates || [])[0] || {};
  const text = ((cand.content && cand.content.parts) || [])
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
  if (!text) return reply({ code: "upstream", message: "No answer returned." }, 502);
  return reply({ text, truncated: cand.finishReason === "MAX_TOKENS" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/analyze") {
      if (request.method !== "POST") return reply({ code: "method_not_allowed" }, 405);
      return analyze(request, env);
    }
    return env.ASSETS.fetch(request);
  }
};
