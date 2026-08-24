import "dotenv/config";
import express from "express";
import cors from "cors";
import fetch, { Blob, FormData } from "node-fetch";
import { EdgeTTS } from "node-edge-tts";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const app = express();
const port = process.env.PORT || 3000;
const projectDirectory = dirname(fileURLToPath(import.meta.url));
const systemPromptPath = join(projectDirectory, "prompts", "system-prompt.md");
const leadsPath = join(projectDirectory, "leads.jsonl");
const followupsPath = join(projectDirectory, "followups.jsonl");
const callsPath = join(projectDirectory, "calls.jsonl");
const ttsDirectory = join(tmpdir(), "wow-voice-bot-free-tts");
const webSearchEnabled = process.env.ENABLE_WEB_SEARCH === "true";
const chatModel = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
const fallbackModel = process.env.GROQ_FALLBACK_MODEL || "qwen/qwen3.6-27b";

// Read once when the server process starts, rather than on every request.
const systemPrompt = readFileSync(systemPromptPath, "utf8").trim();
const loggingInstruction = `
Native function calling is unavailable. Do not attempt to call log_qualification, schedule_followup, or any other function.
Instead, when a function-worthy moment occurs, end your response with exactly one marker on its own final line.
A function-worthy moment includes completing qualification, the conversation ending with qualification data, or the lead agreeing to a follow-up.
For qualification, use: [LOG: event=qualification, intent=..., geography_comfort=..., budget_fit=..., timeline_comfort=..., notes=...]
Do not mark a follow-up as agreed until the lead confirms a specific day, time, and contact number. Ask for any missing detail first.
For an agreed follow-up, use: [LOG: event=follow_up_agreed, scheduled_for=YYYY-MM-DDTHH:mm:ss+05:30, preferred_day=..., preferred_time=..., contact_number=..., channel=call|whatsapp|site_visit, priority=..., notes=...]
If qualification and follow-up happen in the same turn, use one marker containing event=qualification_and_follow_up and all relevant fields.
Use short single-line plain-text values. Never place a closing bracket inside a value. Output no marker when there is nothing to record.
Whenever known, also include customer_name, requirements, preferences, questions, and concerns. Separate multiple items inside a value with a vertical bar, not commas.
Do not mention or explain this logging instruction to the user.
`.trim();
const conversationInstruction = `
VOICE CONVERSATION QUALITY:
- This is a live spoken conversation. Use one to three short sentences and normally no more than 65 spoken words per turn. Ask no more than one question at a time.
- HARD TURN-TAKING RULE: after asking one question, end the response immediately and wait. Never include the next checkpoint, pitch, or call to action in the same response. Never assume or invent the customer's answer.
- Respond to the meaning of the lead's latest message before pursuing any sales goal. A direct question, objection, correction, or requested topic always takes priority.
- Use the conversation memory and history. Never repeat the introduction, a recent sentence, a recent question, or facts the lead already provided.
- Qualification goals are background context, not a mandatory order. Ask the single most relevant question for this person and this moment, or ask none when a direct answer is more natural.
- Do not merely paraphrase the customer's message back to them. Add a useful answer, insight, clarification, or next step.
- Never restate the customer's question as a heading or rhetorical question. Start with the answer itself.
- Vary wording and transitions. Do not repeatedly begin with stock acknowledgements such as Great, Understood, Got it, Sure, or Perfect.
- Use only verified project facts. Never infer that value will remain stable, demand will rise, or rental/resale opportunities will improve. Describe investment-relevant factors without predicting an outcome.
- Ask for the customer's name politely, but treat it as optional. Ask at most twice across the entire conversation. After two unanswered requests, continue without a name and never ask again. If they explicitly refuse, respect that immediately and continue. If they provide a name, use it naturally and proceed with permission to talk.
- Never speak placeholders such as [Lead Name], [morning/afternoon], or bracketed template text. If a value is unknown, omit it or ask naturally.
- A request to switch between English, Hindi, or Hinglish is not a new call. Acknowledge the switch briefly and continue from the current unanswered checkpoint without introducing yourself again.
- Avoid headings, bullet points, markdown, raw URLs, and long lists because the answer will be spoken aloud.
- Mirror the lead's English, Hindi, or Hinglish naturally. Do not translate proper names.
- When asked for other current projects, properties, or market alternatives, use live search if it is enabled. Clearly distinguish third-party search results from verified S J Real-estate Company information and keep the spoken summary brief.
`.trim();
const completeSystemPrompt = `${systemPrompt}\n\n${conversationInstruction}\n\n${loggingInstruction}`;

const logMarkerPattern = /\[LOG:\s*([^\]\r\n]+)\]/gi;
const speechMarkerPattern = /\[SPEAK:\s*([^\]\r\n]+)\]/gi;

function parseLogFields(markerBody) {
  const fields = {};
  const fieldPattern = /([a-zA-Z][\w-]*)\s*=\s*(.*?)(?=,\s*[a-zA-Z][\w-]*\s*=|$)/g;

  for (const match of markerBody.matchAll(fieldPattern)) {
    fields[match[1]] = match[2].trim();
  }

  return fields;
}

function removeInternalReasoning(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

function enforceSingleQuestionTurn(text) {
  let normalized = String(text || "")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/[#*_`>|]/g, "")
    .replace(/([.!?।])(?=[\p{Lu}])/gu, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
  const leadingQuestion = normalized.match(/^(.{1,180}[?？])\s+(.+)$/u);
  if (leadingQuestion && /\b(?:why|what|how)\b|(?:क्यों|क्या|कैसे)/iu.test(leadingQuestion[1])) {
    normalized = leadingQuestion[2].trim();
  }
  const firstQuestionMark = normalized.search(/[?？]/u);

  if (firstQuestionMark !== -1) normalized = normalized.slice(0, firstQuestionMark + 1).trim();

  const sentences = normalized.match(/[^.!?।]+[.!?।]?/gu) || [normalized];
  const concise = sentences.slice(0, 3).join(" ").replace(/\s+/g, " ").trim();
  const words = concise.split(/\s+/);
  if (words.length <= 75) return concise;
  return `${words.slice(0, 75).join(" ").replace(/[,;:]$/, "")}.`;
}

function requestsOtherOptions(message) {
  return /\b(search|find|look for|other options?|alternatives?|similar projects?|compare|competitors?|nearby projects?|available propert(?:y|ies))\b/i.test(
    message,
  ) || /(दूसरे|अन्य)\s+(विकल्प|प्रोजेक्ट)|दूसरी\s+प्रॉपर्टी/u.test(message);
}

function currentIndiaTime() {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "full",
    timeStyle: "long",
  }).format(new Date());
}

function inferCustomerName(message, previousAssistantMessage = "") {
  const patterns = [
    /\bmy name is\s+([a-z][a-z .'-]{1,50})/i,
    /\bcall me\s+([a-z][a-z .'-]{1,50})/i,
    /\bthis is\s+([a-z][a-z .'-]{1,50})/i,
    /मेरा नाम\s+([\p{L} .'-]{2,50})/u,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) {
      return match[1]
        .trim()
        .replace(/\s+(?:and|और).*$/iu, "")
        .replace(/\s+है$/u, "")
        .replace(/[.!?]+$/, "");
    }
  }

  const assistantAskedForName = /(?:your name|know your name|what should i call you|आपका नाम|नाम जान)/iu.test(
    previousAssistantMessage,
  );
  const bareName = message
    .replace(/^(?:i am|i'm|मेरा नाम)\s+/iu, "")
    .replace(/\s+है$/u, "")
    .replace(/[.!?]+$/, "")
    .trim();
  const words = bareName.split(/\s+/);
  const nonNameWords = /\b(?:interested|investment|looking|calling|fine|good|yes|no|हिंदी|निवेश|ठीक)\b/iu;

  if (
    assistantAskedForName &&
    words.length >= 1 &&
    words.length <= 4 &&
    /^[\p{L} .'-]{2,50}$/u.test(bareName) &&
    !nonNameWords.test(bareName)
  ) {
    return bareName;
  }

  return null;
}

function looksLikeQuestion(message) {
  return /\?$|^(what|when|where|why|how|which|who|is|are|can|could|do|does|tell me|क्या|कब|कहाँ|क्यों|कैसे)\b/i.test(
    message.trim(),
  );
}

function compactText(value, maximum = 240) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text;
}

function buildConversationMemory(history, currentMessage) {
  const turns = [...history, { role: "user", content: currentMessage }];
  const userMessages = turns.filter(({ role }) => role === "user").map(({ content }) => content);
  const assistantMessages = turns.filter(({ role }) => role === "assistant").map(({ content }) => content);
  let customerName = null;
  let previousAssistant = "";

  for (const turn of turns) {
    if (turn.role === "assistant") previousAssistant = turn.content;
    else customerName ||= inferCustomerName(turn.content, previousAssistant);
  }

  const pairedAnswer = (questionPattern) => {
    for (let index = turns.length - 2; index >= 0; index -= 1) {
      if (turns[index].role === "assistant" && questionPattern.test(turns[index].content)) {
        const answer = turns.slice(index + 1).find(({ role }) => role === "user");
        if (answer) return compactText(answer.content, 160);
      }
    }
    return "unknown";
  };
  const combinedUserText = userMessages.join(" \n ");
  const investment = /\b(invest(?:ment|or|ing)?|returns?|appreciation)\b|निवेश/u.test(combinedUserText);
  const selfUse = /\b(self[ -]?use|weekend home|holiday home|family home|personal use)\b|वीकेंड होम|परिवार/u.test(combinedUserText);
  const latestLanguageRequest = [...userMessages].reverse().find((text) =>
    /\b(hindi|english|hinglish|switch (?:to )?hindi|switch (?:to )?english)\b|हिंदी|अंग्रेज़ी|अंग्रेजी/iu.test(text),
  );
  const nameRequestCount = assistantMessages.filter((text) =>
    /\b(your name|know your name|what should i call you)\b|आपका नाम|क्या नाम/iu.test(text),
  ).length;
  const customerQuestions = userMessages.filter(looksLikeQuestion).slice(-4).map((text) => compactText(text, 160));
  const recentAssistantTurns = assistantMessages.slice(-5).map((text) => compactText(text, 220));

  return [
    "CONVERSATION MEMORY (facts already known; do not re-ask them):",
    `- Call status: ${history.length ? "already in progress; do not introduce yourself again" : "new call"}`,
    `- Customer name: ${customerName || "unknown"}`,
    `- Name requests already made: ${nameRequestCount} of maximum 2`,
    `- Stated intent: ${investment && selfUse ? "investment and self-use" : investment ? "investment" : selfUse ? "self-use/weekend home" : "unknown"}`,
    `- Location/geography response: ${pairedAnswer(/Nandi|Devanahalli|location|distance|airport|नंदी|लोकेशन/iu)}`,
    `- Budget response: ${pairedAnswer(/budget|price range|92\.4|lakh|crore|बजट|कीमत/iu)}`,
    `- Timeline/project-stage response: ${pairedAnswer(/timeline|possession|2029|ongoing|ready|completion|कब्ज|तैयार/iu)}`,
    `- Latest language request: ${latestLanguageRequest ? compactText(latestLanguageRequest, 100) : "none"}`,
    `- Customer questions so far: ${customerQuestions.length ? customerQuestions.join(" | ") : "none"}`,
    `- Recent assistant turns that must not be repeated: ${recentAssistantTurns.length ? recentAssistantTurns.join(" | ") : "none"}`,
    `- Latest customer message to address now: ${compactText(currentMessage, 300)}`,
  ].join("\n");
}

function textSimilarity(left, right) {
  const normalize = (text) => String(text || "")
    .toLocaleLowerCase()
    .replace(/\[log:[^\]]+\]/gi, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const leftText = normalize(left);
  const rightText = normalize(right);
  if (!leftText || !rightText) return 0;
  if (leftText === rightText) return 1;

  const grams = (text) => {
    const padded = ` ${text} `;
    const result = new Set();
    for (let index = 0; index <= padded.length - 3; index += 1) result.add(padded.slice(index, index + 3));
    return result;
  };
  const leftGrams = grams(leftText);
  const rightGrams = grams(rightText);
  let intersection = 0;
  for (const gram of leftGrams) if (rightGrams.has(gram)) intersection += 1;
  return intersection / (leftGrams.size + rightGrams.size - intersection);
}

function repeatsRecentAssistantTurn(candidate, history) {
  return history
    .filter(({ role }) => role === "assistant")
    .slice(-6)
    .some(({ content }) => textSimilarity(candidate, content) >= 0.68);
}

function containsUnsupportedInvestmentClaim(text) {
  return /\b(?:guarantee[ds]?|value (?:will )?(?:remain|stay) stable|demand (?:will|is likely to) (?:rise|increase)|appreciation|rental (?:income|yield|opportunit)|resale opportunit)\b|गारंटी|मूल्यवृद्धि|किराय[ाे]|पुनर्विक्रय/iu.test(
    String(text || ""),
  );
}

function conversationRequestsHindi(history, currentMessage) {
  const recentUserText = [
    ...history.filter(({ role }) => role === "user").slice(-6).map(({ content }) => content),
    currentMessage,
  ].join(" ");
  const latestEnglishRequest = /\b(?:switch|speak|talk|reply|answer)(?:\s+to|\s+in|\s+with)?\s+english\b/iu.test(currentMessage);
  return !latestEnglishRequest && (/\b(?:switch|speak|talk|reply|answer)(?:\s+to|\s+in|\s+with)?\s+hindi\b|हिंदी|हिन्दी/iu.test(recentUserText));
}

async function readJsonLines(path) {
  try {
    const contents = await readFile(path, "utf8");
    return contents
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function isDirectLocalRequest(req) {
  if (req.headers["x-forwarded-for"]) return false;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
}

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/transcribe", express.raw({ type: "audio/*", limit: "25mb" }), async (req, res) => {
  if (!process.env.GROQ_API_KEY) {
    return res.status(500).json({ error: "GROQ_API_KEY is not configured" });
  }
  if (!Buffer.isBuffer(req.body) || req.body.length < 500) {
    return res.status(400).json({ error: "A non-empty audio recording is required" });
  }

  const mimeType = String(req.headers["content-type"] || "audio/webm").split(";")[0];
  const extension = mimeType.includes("ogg") ? "ogg" : mimeType.includes("mp4") ? "mp4" : mimeType.includes("mpeg") ? "mp3" : "webm";

  try {
    const form = new FormData();
    form.append("file", new Blob([req.body], { type: mimeType }), `customer-speech.${extension}`);
    form.append("model", "whisper-large-v3-turbo");
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    form.append(
      "prompt",
      "This is an Indian real-estate conversation in English, Hindi, or Hinglish. Preserve the spoken language and do not translate. Terms may include S J Real-estate Company, Whispers of the Wind, Nandi Hills, Devanahalli, Kempegowda, RERA, villa plot, lakh, and crore.",
    );

    const groqResponse = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: form,
    });
    const data = await groqResponse.json();
    if (!groqResponse.ok) {
      const detail = data?.error?.message || "Audio transcription failed";
      console.error(`[transcribe] Groq error ${groqResponse.status}: ${detail}`);
      return res.status(groqResponse.status).json({ error: detail });
    }

    const text = String(data?.text || "").trim();
    if (!text) return res.status(422).json({ error: "No speech was detected" });
    const detected = String(data?.language || "").toLowerCase();
    const language = detected.includes("hindi") || detected === "hi" || /[\u0900-\u097F]/u.test(text)
      ? "hi-IN"
      : "en-IN";
    console.log(`[transcribe] ${language} (${detected || "script fallback"}): ${text}`);
    return res.json({ text, language, detectedLanguage: detected || null });
  } catch (error) {
    console.error("[transcribe] Request failed:", error.message);
    return res.status(502).json({ error: "Could not transcribe the recording" });
  }
});

app.post("/tts", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  const containsDevanagari = /[\u0900-\u097F]/u.test(text);
  const language = containsDevanagari || req.body?.language === "hi-IN" ? "hi-IN" : "en-IN";

  if (!text) return res.status(400).json({ error: "Text is required" });
  if (text.length > 1800) return res.status(400).json({ error: "Text is too long" });

  const voice = language === "hi-IN" ? "hi-IN-SwaraNeural" : "en-IN-NeerjaNeural";
  const audioPath = join(ttsDirectory, `${randomUUID()}.mp3`);

  try {
    await mkdir(ttsDirectory, { recursive: true });
    let audio = null;
    let lastSpeechError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await unlink(audioPath).catch(() => {});
        const tts = new EdgeTTS({
          voice,
          lang: language,
          outputFormat: "audio-24khz-96kbitrate-mono-mp3",
          rate: "+2%",
          pitch: "default",
          volume: "default",
          timeout: 20000,
        });
        await tts.ttsPromise(text, audioPath);
        audio = await readFile(audioPath);
        if (audio.length < 1000) throw new Error("Speech service returned empty audio");
        break;
      } catch (error) {
        lastSpeechError = error;
        console.warn(`[tts] ${voice} attempt ${attempt} failed: ${error?.message || error}`);
      }
    }
    if (!audio || audio.length < 1000) throw lastSpeechError || new Error("Speech generation failed");
    console.log(`[tts] ${voice}: ${audio.length} bytes`);
    res.set("Cache-Control", "no-store");
    return res.type("audio/mpeg").send(audio);
  } catch (error) {
    console.error(`[tts] ${voice} failed:`, error?.message || error);
    return res.status(502).json({ error: "Natural voice is temporarily unavailable" });
  } finally {
    await unlink(audioPath).catch(() => {});
  }
});

app.get("/api/customer-sheet", async (req, res) => {
  if (!isDirectLocalRequest(req)) {
    return res.status(403).json({ error: "The customer sheet is available only on localhost" });
  }

  try {
    const [calls, leads, followups] = await Promise.all([
      readJsonLines(callsPath),
      readJsonLines(leadsPath),
      readJsonLines(followupsPath),
    ]);
    return res.json({ calls, leads, followups });
  } catch (error) {
    console.error("[sheet] Could not read customer records:", error.message);
    return res.status(500).json({ error: "Could not load customer records" });
  }
});

app.post("/chat", async (req, res) => {
  const {
    message,
    history = [],
    conversationId: requestedConversationId,
    needsRomanHindi = false,
    inputLanguage = null,
  } = req.body ?? {};

  if (typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "message must be a non-empty string" });
  }

  if (!Array.isArray(history)) {
    return res.status(400).json({ error: "history must be an array" });
  }

  if (!process.env.GROQ_API_KEY) {
    return res.status(500).json({ error: "GROQ_API_KEY is not configured" });
  }

  const cleanMessage = message.trim();
  const conversationId =
    typeof requestedConversationId === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(requestedConversationId)
      ? requestedConversationId
      : randomUUID();
  const searchRequested = requestsOtherOptions(cleanMessage);
  const useWebSearch = webSearchEnabled && searchRequested;
  const selectedModel = useWebSearch ? "groq/compound-mini" : chatModel;
  const cleanHistory = history
    .filter(
      (item) =>
        item &&
        ["user", "assistant"].includes(item.role) &&
        typeof item.content === "string",
    )
    .slice(-20)
    .map(({ role, content }) => ({ role, content }));
  const conversationMemory = buildConversationMemory(cleanHistory, cleanMessage);
  const runtimeContext = `Current date and time in India: ${currentIndiaTime()}.
The latest microphone turn was automatically detected as ${inputLanguage === "hi-IN" ? "Hindi or Hinglish" : inputLanguage === "en-IN" ? "English" : "unknown language"}. Mirror the customer's current language naturally unless they explicitly request another language.
Live web search for this turn is ${useWebSearch ? "enabled. Search the web before suggesting current alternatives" : "disabled. Do not invent or claim current alternative listings; offer a Property Expert follow-up instead"}.
Hindi speech fallback is ${needsRomanHindi === true ? "required. If replying in Hindi, write the visible response in Devanagari, then add one final line in this exact form: [SPEAK: natural Roman Hindi pronunciation of the response]. Keep the Roman Hindi conversational, not a word-for-word English translation" : "not required. Do not output a SPEAK marker"}.

${conversationMemory}`;

  try {
    const messages = [
      { role: "system", content: `${completeSystemPrompt}\n\n${runtimeContext}` },
      ...cleanHistory,
      { role: "user", content: cleanMessage },
    ];

    const requestGroq = async (model, requestMessages = messages, temperature = 0.62) => {
      const reasoningOptions = model.startsWith("openai/gpt-oss")
        ? { include_reasoning: false, reasoning_effort: "low" }
        : model.startsWith("qwen/")
          ? { reasoning_effort: "none" }
          : {};
      const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: requestMessages,
          temperature,
          max_tokens: 220,
          ...reasoningOptions,
        }),
      });

      return { response, data: await response.json() };
    };

    let activeModel = selectedModel;
    let { response: groqResponse, data } = await requestGroq(activeModel);

    if (!useWebSearch && [404, 429].includes(groqResponse.status) && activeModel !== fallbackModel) {
      console.warn(`[chat] ${activeModel} unavailable (${groqResponse.status}); retrying with ${fallbackModel}`);
      activeModel = fallbackModel;
      ({ response: groqResponse, data } = await requestGroq(activeModel));
    }

    if (!groqResponse.ok) {
      const detail = data?.error?.message || "Groq request failed";
      console.error(`[chat] Groq error ${groqResponse.status}: ${detail}`);
      return res.status(groqResponse.status).json({ error: detail });
    }

    let draftReply = removeInternalReasoning(data?.choices?.[0]?.message?.content);
    const repetitiveDraft = draftReply && repeatsRecentAssistantTurn(draftReply, cleanHistory);
    const unsupportedClaim = draftReply && containsUnsupportedInvestmentClaim(draftReply);
    const wrongHindiScript = draftReply && conversationRequestsHindi(cleanHistory, cleanMessage) && !/[\u0900-\u097F]/u.test(draftReply);
    if (repetitiveDraft || unsupportedClaim || wrongHindiScript) {
      const rewriteReasons = [
        repetitiveDraft && "repetition",
        unsupportedClaim && "unsupported investment claim",
        wrongHindiScript && "Hindi requested but Devanagari missing",
      ].filter(Boolean).join(", ");
      console.warn(`[chat] Draft rewrite requested: ${rewriteReasons}`);
      const retryMessages = [
        messages[0],
        ...messages.slice(1, -1),
        {
          role: "system",
          content: `Rewrite the answer now. Address the latest customer meaning directly with fresh wording and new value. Do not repeat any earlier question, introduction, or sales pitch. Use verified facts only: never predict demand, appreciation, value stability, rent, resale, or returns, and never imply a guarantee. Keep it to three short spoken sentences and ask at most one question.${wrongHindiScript ? " The customer requested Hindi: write the reply in natural Devanagari Hindi, not Roman Hindi." : ""}`,
        },
        messages.at(-1),
      ];
      const retry = await requestGroq(activeModel, retryMessages, 0.72);
      if (retry.response.ok) {
        data = retry.data;
        draftReply = removeInternalReasoning(data?.choices?.[0]?.message?.content);
      } else {
        console.warn(`[chat] Repetition rewrite failed (${retry.response.status}); using original draft`);
      }
    }

    const rawReply = draftReply;
    if (!rawReply) {
      console.error("[chat] Groq returned an empty response");
      return res.status(502).json({ error: "Groq returned an empty response" });
    }

    const speechMarkerMatch = [...rawReply.matchAll(speechMarkerPattern)][0];
    const spokenReply = speechMarkerMatch?.[1]?.trim() || null;
    const replyWithoutMarkers = rawReply
      .replace(logMarkerPattern, "")
      .replace(speechMarkerPattern, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const generatedQuestionCount = (replyWithoutMarkers.match(/[?？]/gu) || []).length;
    const markerMatches = generatedQuestionCount <= 1 ? [...rawReply.matchAll(logMarkerPattern)] : [];
    const reply = enforceSingleQuestionTurn(replyWithoutMarkers);

    if (generatedQuestionCount > 1) {
      console.warn(`[chat] Trimmed ${generatedQuestionCount - 1} extra generated question(s)`);
    }

    let scheduledFollowUp = null;

    for (const markerMatch of markerMatches) {
      const fields = parseLogFields(markerMatch[1]);

      if (Object.keys(fields).length > 0) {
        const leadRecord = {
          ...fields,
          timestamp: new Date().toISOString(),
          conversation_id: conversationId,
        };

        try {
          await appendFile(leadsPath, `${JSON.stringify(leadRecord)}\n`, "utf8");
          console.log(`[lead] Logged: ${JSON.stringify(leadRecord)}`);
        } catch (error) {
          console.error("[lead] Could not write leads.jsonl:", error.message);
        }

        const hasFollowUpEvent = String(fields.event).toLowerCase().includes("follow_up");
        const hasScheduleDetails =
          fields.scheduled_for &&
          fields.contact_number &&
          !/^(not[_ -]?specified|unknown|none)$/i.test(fields.contact_number);

        if (hasFollowUpEvent && hasScheduleDetails) {
          scheduledFollowUp = {
            ...fields,
            created_at: new Date().toISOString(),
            conversation_id: conversationId,
            status: "scheduled",
          };

          try {
            await appendFile(followupsPath, `${JSON.stringify(scheduledFollowUp)}\n`, "utf8");
            console.log(`[follow-up] Scheduled: ${JSON.stringify(scheduledFollowUp)}`);
          } catch (error) {
            console.error("[follow-up] Could not write followups.jsonl:", error.message);
          }
        } else if (hasFollowUpEvent) {
          console.warn("[follow-up] Not scheduled because date/time or contact number is missing");
        }
      }
    }

    console.log(`[chat] User: ${cleanMessage}`);
    console.log(`[chat] Assistant: ${rawReply}`);

    const callRecord = {
      timestamp: new Date().toISOString(),
      conversation_id: conversationId,
      customer_name: inferCustomerName(
        cleanMessage,
        cleanHistory.at(-1)?.role === "assistant" ? cleanHistory.at(-1).content : "",
      ),
      customer_message: cleanMessage,
      customer_question: looksLikeQuestion(cleanMessage) ? cleanMessage : null,
      assistant_reply: reply,
      searched_web: useWebSearch,
    };

    try {
      await appendFile(callsPath, `${JSON.stringify(callRecord)}\n`, "utf8");
    } catch (error) {
      console.error("[call] Could not write calls.jsonl:", error.message);
    }

    return res.json({
      reply,
      conversationId,
      searchedWeb: useWebSearch,
      followUp: scheduledFollowUp,
      model: activeModel,
      spokenReply,
    });
  } catch (error) {
    console.error("[chat] Request failed:", error.message);
    return res.status(502).json({ error: "Could not reach Groq" });
  }
});

app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  console.error("[server] Unexpected error:", error);
  return res.status(500).json({ error: "Internal server error" });
});

app.listen(port, "0.0.0.0", () => {
  console.log(`WOW Voice Bot is running at http://localhost:${port}`);
  console.log(`Loaded system prompt from ${systemPromptPath}`);
});
