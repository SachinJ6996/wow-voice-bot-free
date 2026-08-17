"use strict";

const talkButton = document.querySelector("#talk-button");
const hindiToggle = document.querySelector("#hindi-toggle");
const languageLabel = document.querySelector("#language-label");
const transcriptLog = document.querySelector("#transcript-log");
const status = document.querySelector("#status");
const voiceSelect = document.querySelector("#voice-select");

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const conversationHistory = [];
const conversationId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
let recognition;
let isListening = false;
let voices = [];
let requestInFlight = false;
let lastSubmittedTranscript = "";
let lastSubmittedAt = 0;
let neuralAudioContext = null;
let neuralAudioSource = null;
let neuralPlaybackToken = 0;
let mediaRecorder = null;
let microphoneStream = null;
let recordedChunks = [];
let recordingStartPending = false;
let recordingStopRequested = false;

function requestedLanguage(text) {
  if (/\b(?:switch|speak|talk|reply|answer)(?:\s+to|\s+in|\s+with)?\s+hindi\b|हिंदी|हिन्दी/iu.test(text)) return "hi-IN";
  if (/\b(?:switch|speak|talk|reply|answer)(?:\s+to|\s+in|\s+with)?\s+english\b|अंग्रेज़ी|अंग्रेजी/iu.test(text)) return "en-IN";
  return null;
}

function setLanguageMode(language, announce = false) {
  const useHindi = language === "hi-IN";
  hindiToggle.checked = useHindi;
  if (recognition) recognition.lang = useHindi ? "hi-IN" : "en-IN";
  localStorage.setItem("wow-listening-language", useHindi ? "hi-IN" : "en-IN");
  voiceSelect.value = "";
  populateVoiceOptions();
  languageLabel.textContent = useHindi
    ? "Current: Hindi / Hinglish — switches automatically"
    : "Current: English — switches automatically";

  if (announce) {
    status.textContent = useHindi
      ? "Hindi listening and replies ready"
      : "English listening and replies ready";
  }
}

// Domain vocabulary improves recognition of Indian names and real-estate terms.
// Boosts are deliberately below the maximum to avoid forcing false matches.
const speechVocabulary = [
  { phrase: "Divyasree Developers", boost: 6 },
  { phrase: "Whispers of the Wind", boost: 6 },
  { phrase: "W O W", boost: 4 },
  { phrase: "Nandi Hills", boost: 6 },
  { phrase: "Devanahalli", boost: 6 },
  { phrase: "Doddaballapura", boost: 6 },
  { phrase: "Kempegowda International Airport", boost: 5 },
  { phrase: "Dibbagiri Betta", boost: 5 },
  { phrase: "Horagina Betta", boost: 5 },
  { phrase: "Heggadihalli", boost: 5 },
  { phrase: "KIADB Aerospace SEZ", boost: 5 },
  { phrase: "Prestige Golfshire", boost: 4 },
  { phrase: "RERA approved", boost: 5 },
  { phrase: "villa plot", boost: 4 },
  { phrase: "private valley", boost: 4 },
  { phrase: "ninety two point four lakh", boost: 4 },
  { phrase: "two point four six crore", boost: 4 },
  { phrase: "दिव्याश्री डेवलपर्स", boost: 5 },
  { phrase: "व्हिस्पर्स ऑफ द विंड", boost: 5 },
  { phrase: "नंदी हिल्स", boost: 5 },
  { phrase: "देवनहल्ली", boost: 5 },
  { phrase: "रेरा अप्रूव्ड", boost: 4 },
];

const transcriptCorrections = [
  [/\bdivya\s*shree\b|\bdivya\s*sri\b|\bdivyasri\b/gi, "Divyasree"],
  [/\bwhisper(?:s)? of (?:the )?wind\b/gi, "Whispers of the Wind"],
  [/\bnandi\s+hill(?:s)?\b/gi, "Nandi Hills"],
  [/\bdeva\s*nahalli\b|\bdevana\s*halli\b|\bdevenahalli\b/gi, "Devanahalli"],
  [/\bdodda\s*ballapura?\b|\bdoddaballapur\b/gi, "Doddaballapura"],
  [/\bkempe\s*gowda\b|\bkempegouda\b/gi, "Kempegowda"],
  [/\bdibba\s*giri\s+betta\b/gi, "Dibbagiri Betta"],
  [/\bhoragina?\s+betta\b/gi, "Horagina Betta"],
  [/\bk\s*i\s*a\s*d\s*b\b/gi, "KIADB"],
  [/\br\s*e\s*r\s*a\b/gi, "RERA"],
  [/दिव्याश्री/gu, "Divyasree"],
  [/व्हिस्पर्स ऑफ द विंड/gu, "Whispers of the Wind"],
  [/नंदी हिल्स/gu, "Nandi Hills"],
  [/देवनहल्ली/gu, "Devanahalli"],
  [/रेरा/gu, "RERA"],
];

function normalizeTranscript(transcript) {
  return transcriptCorrections
    .reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), transcript)
    .replace(/\s{2,}/g, " ")
    .trim();
}

function addToLog(role, text) {
  const entry = document.createElement("p");
  entry.className = `entry ${role}`;

  const speaker = document.createElement("span");
  speaker.className = "speaker";
  speaker.textContent = role === "user" ? "You: " : "Bot: ";

  entry.append(speaker, document.createTextNode(text));
  transcriptLog.appendChild(entry);
  transcriptLog.scrollTop = transcriptLog.scrollHeight;
}

function loadVoices() {
  voices = window.speechSynthesis?.getVoices() || [];
  populateVoiceOptions();

  if (hindiToggle.checked && hasHindiVoice() && /fallback|installing|unavailable/i.test(status.textContent)) {
    status.textContent = "Hindi voice ready";
  }
}

function populateVoiceOptions() {
  const previousSelection = voiceSelect.value;
  const desiredPrefix = hindiToggle.checked ? "hi" : "en";
  const usefulVoices = voices.filter((voice) =>
    voice.lang.toLowerCase().startsWith(desiredPrefix),
  );

  voiceSelect.replaceChildren();
  const automatic = document.createElement("option");
  automatic.value = "";
  automatic.textContent = hindiToggle.checked
    ? "Automatic Hindi fallback"
    : "Automatic Indian-English fallback";
  voiceSelect.appendChild(automatic);

  usefulVoices.forEach((voice) => {
    const option = document.createElement("option");
    option.value = voice.voiceURI;
    option.textContent = `${voice.name} — ${voice.lang}${voice.localService ? "" : " (online)"}`;
    voiceSelect.appendChild(option);
  });

  if ([...voiceSelect.options].some((option) => option.value === previousSelection)) {
    voiceSelect.value = previousSelection;
  }
}

function chooseVoice(languageOverride = "") {
  const manuallySelected = voices.find((voice) => voice.voiceURI === voiceSelect.value);
  if (manuallySelected) return manuallySelected;

  const desiredLanguage = languageOverride || (hindiToggle.checked ? "hi-IN" : "en-IN");
  const desiredPrefix = desiredLanguage.toLowerCase().startsWith("hi") ? "hi" : "en";
  const naturalVoicePattern = /natural|neural|online|google|microsoft|heera|neerja|prabhat|swara/i;
  const indianVoicePattern = /heera|neerja|prabhat|swara|ravi|india/i;

  const matchingLanguageVoices = voices.filter((voice) =>
    voice.lang.toLowerCase().startsWith(desiredPrefix),
  );
  const fallbackVoices = desiredPrefix === "hi"
    ? voices.filter((voice) => voice.lang.toLowerCase() === "en-in")
    : voices;
  const candidates = matchingLanguageVoices.length > 0 ? matchingLanguageVoices : fallbackVoices;

  return [...candidates]
    .map((voice) => {
      const language = voice.lang.toLowerCase();
      let score = 0;
      if (language === desiredLanguage.toLowerCase()) score += 10;
      else if (language.startsWith(desiredPrefix)) score += 5;
      if (naturalVoicePattern.test(voice.name)) score += 6;
      if (indianVoicePattern.test(voice.name)) score += 5;
      if (voice.localService) score += 1;
      return { voice, score };
    })
    .sort((a, b) => b.score - a.score)[0]?.voice || null;
}

function removeInternalLogMarkers(text) {
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/\s*\[LOG:[^\]\r\n]*(?:\]|$)\s*/gi, " ")
    .replace(/\s*\[SPEAK:[^\]\r\n]*(?:\]|$)\s*/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const pronunciationDictionary = [
  [/\bDivyasree\b/gi, "Divyaa shree"],
  [/\bNandi\b/gi, "Nun dee"],
  [/\bDoddaballapura\b/gi, "Dod da bal la pura"],
  [/\bDevanahalli\b/gi, "Dev uh nuh hully"],
  [/\bKempegowda\b/gi, "Kem pey gow da"],
  [/\bDibbagiri\b/gi, "Dibba giri"],
  [/\bHoragina\b/gi, "Hora gina"],
  [/\bRERA\b/g, "R E R A"],
  [/\bWOW\b/g, "W O W"],
];

function prepareTextForSpeech(text, voice) {
  let speechText = removeInternalLogMarkers(text)
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[#*_`>|]/g, "")
    .replace(/[【〖][^】〗]+[】〗]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // High-quality neural voices generally pronounce normal English naturally.
  // Apply phonetic fallbacks only to project-specific terms they commonly miss.
  for (const [pattern, pronunciation] of pronunciationDictionary) {
    speechText = speechText.replace(pattern, pronunciation);
  }

  return speechText;
}

function hasHindiVoice() {
  return voices.some((voice) => voice.lang.toLowerCase().startsWith("hi"));
}

function stopSpeaking() {
  neuralPlaybackToken += 1;
  window.speechSynthesis?.cancel();
  if (neuralAudioSource) {
    try {
      neuralAudioSource.stop();
    } catch {}
    neuralAudioSource.disconnect();
    neuralAudioSource = null;
  }
}

function unlockNeuralAudio() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return null;
  if (!neuralAudioContext) neuralAudioContext = new AudioContext();
  if (neuralAudioContext.state === "suspended") neuralAudioContext.resume().catch(() => {});
  return neuralAudioContext;
}

async function speakReply(reply, finishedStatus = "Ready", romanHindiFallback = null) {
  loadVoices();
  stopSpeaking();

  const replyContainsDevanagari = /[\u0900-\u097F]/u.test(reply);
  const language = replyContainsDevanagari ? "hi-IN" : "en-IN";
  const neuralSpeechText = prepareTextForSpeech(reply, null);

  if (neuralSpeechText) {
    try {
      status.textContent = "Preparing a natural voice…";
      const response = await fetch("/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: neuralSpeechText, language }),
      });
      if (!response.ok) throw new Error("Natural voice request failed");

      const audioBytes = await response.arrayBuffer();
      if (audioBytes.byteLength < 1000) throw new Error("Natural voice returned empty audio");

      const audioContext = unlockNeuralAudio();
      if (!audioContext) throw new Error("Web Audio is unavailable");
      await audioContext.resume();
      const audioBuffer = await audioContext.decodeAudioData(audioBytes.slice(0));
      const playbackToken = neuralPlaybackToken;
      const source = audioContext.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(audioContext.destination);
      neuralAudioSource = source;
      source.addEventListener("ended", () => {
        if (playbackToken === neuralPlaybackToken && neuralAudioSource === source) {
          neuralAudioSource = null;
          source.disconnect();
          status.textContent = finishedStatus;
        }
      });
      status.textContent = "Speaking naturally… hold the button to interrupt";
      source.start(0);
      return true;
    } catch (error) {
      console.warn("Neural speech failed; using the local voice fallback.", error);
      stopSpeaking();
    }
  }

  if (!("speechSynthesis" in window)) return false;

  const voice = chooseVoice(language);
  const useRomanHindi = language === "hi-IN" && !hasHindiVoice() && romanHindiFallback;

  if (language === "hi-IN" && !hasHindiVoice() && !romanHindiFallback) {
    status.textContent = "Hindi reply ready, but no Hindi speaking voice is available yet.";
    return false;
  }

  const speechText = prepareTextForSpeech(useRomanHindi ? romanHindiFallback : reply, voice);
  if (!speechText) return false;

  const utterance = new SpeechSynthesisUtterance(speechText);
  if (voice) utterance.voice = voice;
  utterance.lang = useRomanHindi ? "en-IN" : language;
  const isNaturalVoice = /natural|neural|online|neerja|heera|prabhat|swara/i.test(voice?.name || "");
  utterance.rate = isNaturalVoice ? 0.98 : 0.93;
  utterance.pitch = isNaturalVoice ? 1 : 1.01;
  utterance.volume = 1;
  utterance.addEventListener("start", () => {
    status.textContent = "Speaking… hold the button to interrupt";
  });
  utterance.addEventListener("end", () => {
    status.textContent = finishedStatus;
  });
  utterance.addEventListener("error", () => {
    status.textContent = "Reply ready. Speech playback was interrupted.";
  });
  window.speechSynthesis.speak(utterance);
  return true;
}

async function sendTranscript(transcript, inputLanguage = null) {
  const now = Date.now();
  if (requestInFlight || (transcript === lastSubmittedTranscript && now - lastSubmittedAt < 3000)) return;

  requestInFlight = true;
  lastSubmittedTranscript = transcript;
  lastSubmittedAt = now;
  addToLog("user", transcript);
  status.textContent = "Thinking…";
  talkButton.disabled = true;

  try {
    const response = await fetch("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: transcript,
        history: conversationHistory,
        conversationId,
        needsRomanHindi: hindiToggle.checked && !hasHindiVoice(),
        inputLanguage,
      }),
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The chat request failed.");

    const safeReply = removeInternalLogMarkers(data.reply);
    if (!safeReply) throw new Error("The assistant returned an empty reply.");

    const explicitLanguage = requestedLanguage(transcript);
    if (explicitLanguage) {
      setLanguageMode(explicitLanguage);
    } else if (/[\u0900-\u097F]/u.test(safeReply)) {
      // Keep the next microphone turn in Hindi after a Hindi response.
      setLanguageMode("hi-IN");
    }

    conversationHistory.push(
      { role: "user", content: transcript },
      { role: "assistant", content: safeReply },
    );

    addToLog("assistant", safeReply);
    const finishedStatus = data.followUp?.scheduled_for
      ? `Follow-up saved for ${data.followUp.scheduled_for}`
      : data.searchedWeb
        ? "Live alternatives search complete"
        : "Ready";
    if (!(await speakReply(safeReply, finishedStatus, data.spokenReply))) status.textContent = finishedStatus;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    requestInFlight = false;
    talkButton.disabled = false;
  }
}

function automaticTranscriptionAvailable() {
  return Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}

function preferredRecordingOptions() {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  const mimeType = candidates.find((type) => MediaRecorder.isTypeSupported?.(type));
  return mimeType ? { mimeType, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 };
}

async function startAutomaticRecording() {
  recordingStartPending = true;
  recordingStopRequested = false;
  try {
    microphoneStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (recordingStopRequested) {
      microphoneStream.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      return;
    }

    recordedChunks = [];
    mediaRecorder = new MediaRecorder(microphoneStream, preferredRecordingOptions());
    mediaRecorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) recordedChunks.push(event.data);
    });
    mediaRecorder.addEventListener("start", () => {
      isListening = true;
      talkButton.classList.add("listening");
      talkButton.textContent = "Listening… release to send";
      status.textContent = "Listening — English, Hindi, or Hinglish…";
    });
    mediaRecorder.addEventListener("stop", async () => {
      isListening = false;
      talkButton.classList.remove("listening");
      talkButton.textContent = "Hold to talk";
      talkButton.disabled = true;
      const mimeType = mediaRecorder.mimeType || recordedChunks[0]?.type || "audio/webm";
      const recording = new Blob(recordedChunks, { type: mimeType });
      microphoneStream?.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      mediaRecorder = null;

      if (recording.size < 500) {
        status.textContent = "No speech detected. Hold the button a little longer.";
        talkButton.disabled = false;
        return;
      }

      try {
        status.textContent = "Detecting language and transcribing…";
        const response = await fetch("/transcribe", {
          method: "POST",
          headers: { "Content-Type": mimeType },
          body: recording,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not transcribe the recording");
        const transcript = normalizeTranscript(data.text);
        if (!transcript) throw new Error("No speech was detected");
        setLanguageMode(data.language === "hi-IN" ? "hi-IN" : "en-IN");
        await sendTranscript(transcript, data.language);
      } catch (error) {
        status.textContent = error.message;
        talkButton.disabled = false;
      }
    });
    mediaRecorder.start();
  } catch (error) {
    microphoneStream?.getTracks().forEach((track) => track.stop());
    microphoneStream = null;
    status.textContent = error.name === "NotAllowedError"
      ? "Microphone permission was denied. Allow microphone access and try again."
      : `Could not start microphone: ${error.message}`;
  } finally {
    recordingStartPending = false;
  }
}

function startListening(event) {
  event.preventDefault();
  unlockNeuralAudio();
  if (isListening || recordingStartPending || talkButton.disabled) return;

  stopSpeaking();
  if (automaticTranscriptionAvailable()) {
    startAutomaticRecording();
    return;
  }
  if (!SpeechRecognition) return;
  // Some Chromium builds keep the language chosen when the recognizer was
  // constructed. A fresh instance makes English -> Hindi switching reliable.
  recognition = createRecognition(hindiToggle.checked ? "hi-IN" : "en-IN");

  try {
    recognition.start();
  } catch (error) {
    status.textContent = `Could not start microphone: ${error.message}`;
  }
}

function stopListening(event) {
  event.preventDefault();
  recordingStopRequested = true;
  if (mediaRecorder?.state === "recording") {
    mediaRecorder.stop();
    return;
  }
  if (recognition && isListening) recognition.stop();
}

function createRecognition(language) {
  const instance = new SpeechRecognition();
  instance.continuous = false;
  instance.interimResults = false;
  instance.lang = language;
  instance.maxAlternatives = 3;

  instance.addEventListener("start", () => {
    isListening = true;
    talkButton.classList.add("listening");
    talkButton.textContent = "Listening… release to send";
    status.textContent = language === "hi-IN" ? "Listening in Hindi…" : "Listening in English…";
  });

  instance.addEventListener("result", (event) => {
    if (!event.results[0].isFinal) return;
    const transcript = normalizeTranscript(event.results[0][0].transcript);
    if (transcript) {
      const explicitLanguage = requestedLanguage(transcript);
      if (explicitLanguage) setLanguageMode(explicitLanguage);
      else if (/[\u0900-\u097F]/u.test(transcript)) setLanguageMode("hi-IN");
      sendTranscript(transcript);
    }
  });

  instance.addEventListener("end", () => {
    isListening = false;
    talkButton.classList.remove("listening");
    talkButton.textContent = "Hold to talk";
    if (status.textContent.startsWith("Listening")) status.textContent = "Ready";
  });

  instance.addEventListener("error", (event) => {
    isListening = false;
    talkButton.classList.remove("listening");
    talkButton.textContent = "Hold to talk";
    if (event.error === "phrases-not-supported") {
      status.textContent = "Voice vocabulary switched to compatibility mode. Try again.";
      return;
    }
    status.textContent = event.error === "no-speech" ? "No speech detected. Try again." : `Microphone error: ${event.error}`;
  });

  return instance;
}

if ("speechSynthesis" in window) {
  loadVoices();
  window.speechSynthesis.addEventListener("voiceschanged", loadVoices);
  // Some Chromium builds populate OS voices asynchronously after page load.
  [250, 1000, 3000].forEach((delay) => window.setTimeout(loadVoices, delay));
}

if (SpeechRecognition) {
  recognition = createRecognition("en-IN");

  talkButton.addEventListener("pointerdown", startListening);
  talkButton.addEventListener("pointerup", stopListening);
  talkButton.addEventListener("pointercancel", stopListening);
  talkButton.addEventListener("pointerleave", stopListening);

  talkButton.addEventListener("keydown", (event) => {
    if ((event.key === " " || event.key === "Enter") && !event.repeat) startListening(event);
  });
  talkButton.addEventListener("keyup", (event) => {
    if (event.key === " " || event.key === "Enter") stopListening(event);
  });
} else if (!automaticTranscriptionAvailable()) {
  talkButton.disabled = true;
  status.textContent = "Speech recognition is not supported in this browser.";
} else {
  status.textContent = "Automatic English, Hindi, and Hinglish listening ready";
}

hindiToggle.addEventListener("change", () => {
  setLanguageMode(hindiToggle.checked ? "hi-IN" : "en-IN", true);
});

setLanguageMode(localStorage.getItem("wow-listening-language") === "hi-IN" ? "hi-IN" : "en-IN");
