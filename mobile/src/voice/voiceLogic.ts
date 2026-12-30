/**
 * Unified Voice Harness v42 Voice Logic (Quick Correct, Android/iOS Dedup,
 * Wake Phrases, and Live/Post-Transcript Buzzword Commands).
 */

const QUICK_CORRECTIONS: Array<[RegExp, string]> = [
  [/\bvoice\s+(?:honest|harnest|harnis|harnes|artists?)\b/gi, "Voice Harness"],
  [/\bget\s+(status|diff|commit|push|pull|log|branch|checkout|stash|reset|merge|rebase)\b/gi, "git $1"],
  [/\bpie\s*test\b/gi, "pytest"],
  [/\bread\s+me\b/gi, "README"],
  [/\bnode\s+jay\s*ess\b/gi, "Node.js"],
  [/\bcloud\s+flare\b/gi, "Cloudflare"],
  [/\bhey\s+mike\b/gi, "Hey Mic"],
];

export const ABORT_CMD_RE =
  /(?:^|[\s,;.!?-]+)(cancel(?:\s+cancel)+|stop(?:\s+stop)+|stop everything|stop all|cancel everything|cancel the request|cancel this request|cancel request|cancel this|cancel all|cancel|abort|stand down)[\s,.!?]*$/i;

export const CLEAR_CMD_RE =
  /(?:^|[\s,;.!?-]+)(no\s+delete\s+all|delete\s+everything|delete\s+all|let'?s\s+start\s+again|lets\s+start\s+again|let'?s\s+restart|lets\s+restart|clear\s+everything|clear\s+all|erase\s+everything|wipe\s+everything|clear\s+that|start\s+over|reset)[\s,.!?]*$/i;

export const HOLD_EMPHATIC_RE =
  /(?:^|[\s,;.!?-]+)(wait\s+don'?t\s+send\s+yet|no\s+don'?t\s+send\s+yet|don'?t\s+send\s+yet|no\s+don'?t\s+send|wait\s+don'?t\s+send|hold\s+on\s+don'?t\s+send|don'?t\s+send|no\s+i\s+mean|i\s+mean|wrong\s+word|wait wait|wait a second|wait a sec|hold on|hold up|hold everything|no no no|no no|oh wait|oh no|oh stop)[\s,.!?]*$/i;

export const CONTINUE_CMD_RE =
  /(?:^|[\s,;.!?-]+)(ok(?:ay)?\s+continue|ok(?:ay)?\s+keep\s+going|continue|keep\s+going|resume|go\s+on|carry\s+on)[\s,.!?]*$/i;

const NUM_WORD_PAT =
  "(a|one|won|two|to|too|three|four|for|five|six|seven|eight|ate|nine|ten|\\d+)";

export const DELETE_WORDS_CMD_RE = new RegExp(
  `(?:^|[\\s,;.!?-]+)(?:(?:delete|remove|undo|erase)\\s+(?:the\\s+)?last\\s+(?:${NUM_WORD_PAT}\\s+)?words?|(?:go\\s+)?back\\s+${NUM_WORD_PAT}\\s+words?|no\\s+go\\s+back|no\\s+back|go\\s+back|back\\s+back|no\\s+delete|(?:delete|remove|erase)\\s+(?:that\\s+|the\\s+)?word|backspace)[\\s,.!?]*$`,
  "i"
);

export const SIGN_OFF_RE =
  /(?:^|[\s,;.!?-]+)(over and out|roger that|copy that|go ahead|go do it|that'?s all|that is all|that'?s it|that is it|run it|send it|process it|process that|submit it|execute it|send|go)[\s,.!?]*$/i;

const PURE_FILLER_STRIP_RE = /\b(?:h+m+|u+m+|u+h+|e+r+)\b[\s,]*/gi;
const THINKING_FILLER_RE =
  /(?:^|[\s,;.!?-]+)(?:h+m+|u+m+|u+h+|e+r+|a+h+|let me think|let'?s see|one sec|one second|give me a sec|well|actually|basically|you know|so+|like)[\s,.!?]*$/i;
const TRAILING_CONNECTOR_RE =
  /(?:^|[\s,;.!?-]+)(?:and|but|or|so|because|with|to|for|in|on|at|of|the|a|an|my|your|our|is|are|was|were|can|could|would|should|will|about|from|into|that|which|if|when|while|then|what|how|where|who|why|hey|hi|mic|mike)[\s,.!?]*$/i;

const SPOKEN_NUMS: Record<string, number> = {
  a: 1, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4,
  five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9, ten: 10,
};

export function parseSpokenCount(tok: string): number {
  const k = String(tok || "").toLowerCase().trim();
  if (SPOKEN_NUMS[k]) return SPOKEN_NUMS[k];
  const n = parseInt(k, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 20) : 1;
}

export function deleteLastNWords(text: string, count = 1): string {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  return words.slice(0, Math.max(0, words.length - Math.max(1, count))).join(" ");
}

export function dedupConsecutiveWords(raw: string): string {
  return String(raw || "")
    .replace(/\b([a-zA-Z]{2,})(?:[\s,]+\1\b)+/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function dedupRepeatedPhrases(raw: string): string {
  const words = String(raw || "").replace(/\s+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length < 4) return words.join(" ");
  const normWord = (w: string) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, "");
  const wordMatch = (a: string, b: string, allowPrefix: boolean) => {
    if (!a || !b) return false;
    if (a === b) return true;
    return allowPrefix && a.length >= 3 && b.length >= 3 && (b.startsWith(a) || a.startsWith(b));
  };
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 24) {
    changed = false;
    const norms = words.map(normWord);
    outer: for (let i = 0; i < words.length - 3; i++) {
      if (!norms[i] || !norms[i + 1]) continue;
      const maxJ = Math.min(words.length - 2, i + 16);
      for (let j = i + 2; j <= maxJ; j++) {
        if (norms[j] !== norms[i] || norms[j + 1] !== norms[i + 1]) continue;
        const span = j - i;
        const searchEnd = Math.min(words.length, j + span + 4);
        let matched = 2;
        let bPos = j + 2;
        for (let aPos = i + 2; aPos < j && bPos < searchEnd; aPos++) {
          const isLast = aPos === j - 1;
          let found = -1;
          for (let scan = bPos; scan < searchEnd; scan++) {
            if (wordMatch(norms[aPos], norms[scan], isLast || span >= 4)) {
              found = scan;
              break;
            }
          }
          if (found >= 0) {
            matched++;
            bPos = found + 1;
          }
        }
        const needed = span <= 3 ? span : Math.ceil(span * 0.8);
        if (matched >= needed) {
          words.splice(i, span);
          changed = true;
          break outer;
        }
      }
    }
  }
  return words.join(" ");
}

export function stripLeadingCommandFillers(raw: string): string {
  return String(raw || "")
    .replace(/^(?:(?:so|ok(?:ay)?)[,\s]+)+(?=\S)/i, "")
    .trim();
}

export function stripThinkingFillers(raw: string): string {
  return String(raw || "")
    .replace(PURE_FILLER_STRIP_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;.!?-]+|[\s,;]+$/g, "")
    .trim();
}

export function isUserThinking(text: string): boolean {
  const clean = String(text || "").trim();
  if (!clean) return false;
  return THINKING_FILLER_RE.test(clean) || TRAILING_CONNECTOR_RE.test(clean);
}

export function quickLocalCorrect(raw: string): string {
  let s = dedupRepeatedPhrases(dedupConsecutiveWords(String(raw || "")));
  s = stripLeadingCommandFillers(s);
  for (const [re, rep] of QUICK_CORRECTIONS) {
    s = s.replace(re, rep);
  }
  return dedupRepeatedPhrases(s).replace(/\s+/g, " ").trim();
}

export function mergeTranscriptSegments(baseText: string, nextText: string): string {
  const a = dedupRepeatedPhrases(String(baseText || "").replace(/\s+/g, " ").trim());
  const b = dedupRepeatedPhrases(String(nextText || "").replace(/\s+/g, " ").trim());
  if (!a) return b;
  if (!b) return a;
  const aCmp = stripLeadingCommandFillers(a) || a;
  const bCmp = stripLeadingCommandFillers(b) || b;
  const aLow = aCmp.toLowerCase();
  const bLow = bCmp.toLowerCase();
  if (bLow === aLow) return a;
  if (bLow.startsWith(aLow)) return bCmp;
  if (aLow.startsWith(bLow) && aLow.length - bLow.length <= 28) return a;
  const aWords = aCmp.split(/\s+/);
  const bWords = bCmp.split(/\s+/);
  const aNorm = aWords.map((w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, ""));
  const bNorm = bWords.map((w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, ""));
  let common = 0;
  const minLen = Math.min(aNorm.length, bNorm.length);
  while (common < minLen && aNorm[common] && aNorm[common] === bNorm[common]) common++;
  if (common >= 2 && common >= Math.ceil(aNorm.length * 0.5)) return bCmp;
  const maxK = Math.min(aNorm.length, bNorm.length);
  for (let k = maxK; k >= 2; k--) {
    let ok = true;
    for (let j = 0; j < k; j++) {
      const pw = aNorm[aNorm.length - k + j];
      const nw = bNorm[j];
      const isLast = j === k - 1;
      if (pw === nw) continue;
      if (isLast && pw && nw && (nw.startsWith(pw) || pw.startsWith(nw))) continue;
      ok = false;
      break;
    }
    if (ok) {
      return dedupRepeatedPhrases([...aWords.slice(0, aWords.length - k), ...bWords].join(" ")).trim();
    }
  }
  return dedupRepeatedPhrases(`${a} ${b}`.replace(/\s+/g, " ").trim());
}

export function parseSignOff(rawText: string, existingBuf = ""): { matched: boolean; trigger: string; prompt: string } {
  const text = String(rawText || "").trim();
  if (!text) return { matched: false, trigger: "", prompt: "" };
  const m = text.match(SIGN_OFF_RE);
  if (!m) return { matched: false, trigger: "", prompt: text };
  const trig = m[1].toLowerCase();
  const before = text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim();
  if ((trig === "go" || trig === "send") && !before && !existingBuf.trim()) {
    return { matched: false, trigger: "", prompt: text };
  }
  return { matched: true, trigger: trig, prompt: before };
}

export type BuzzResult =
  | { kind: "abort"; trigger: string; before: string }
  | { kind: "clear"; trigger: string; before: string }
  | { kind: "hold"; trigger: string; before: string }
  | { kind: "delete_words"; count: number; trigger: string; before: string }
  | { kind: "signoff"; trigger: string; prompt: string };

export function parseLiveBuzzCommand(chunkText: string, existingBuf = ""): BuzzResult | null {
  const text = String(chunkText || "").trim();
  if (!text) return null;
  let m: RegExpMatchArray | null;
  if ((m = text.match(ABORT_CMD_RE))) {
    return { kind: "abort", trigger: m[1].toLowerCase(), before: text.slice(0, m.index).trim() };
  }
  if ((m = text.match(CLEAR_CMD_RE))) {
    return { kind: "clear", trigger: m[1].toLowerCase(), before: "" };
  }
  if ((m = text.match(HOLD_EMPHATIC_RE))) {
    return { kind: "hold", trigger: m[1].toLowerCase(), before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim() };
  }
  if ((m = text.match(DELETE_WORDS_CMD_RE))) {
    const numTok = m[1] || m[2] || "";
    const isDoubleBack = /\bback\s+back\b/i.test(m[0] || "");
    const count = numTok ? parseSpokenCount(numTok) : isDoubleBack ? 2 : 1;
    return {
      kind: "delete_words",
      count,
      trigger: m[0].trim(),
      before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim(),
    };
  }
  const so = parseSignOff(text, existingBuf);
  if (so.matched) {
    return { kind: "signoff", trigger: so.trigger, prompt: so.prompt };
  }
  return null;
}

export function applyPostTranscriptBuzzwords(rawStr: string): { aborted: boolean; text: string } {
  let s = String(rawStr || "").replace(/\s+/g, " ").trim();
  if (!s) return { aborted: false, text: "" };
  if (ABORT_CMD_RE.test(s)) return { aborted: true, text: "" };
  const clearRe =
    /(?:^|[\s,;.!?-]+)(?:no\s+delete\s+all|delete\s+everything|delete\s+all|let'?s\s+start\s+again|lets\s+start\s+again|let'?s\s+restart|lets\s+restart|start\s+over)\b[\s,;.!?-]*/gi;
  let mClear: RegExpExecArray | null;
  let lastClearEnd = -1;
  while ((mClear = clearRe.exec(s)) !== null) {
    lastClearEnd = mClear.index + mClear[0].length;
  }
  if (lastClearEnd >= 0) s = s.slice(lastClearEnd).trim();
  if (!s) return { aborted: false, text: "" };
  let delM: RegExpMatchArray | null;
  while ((delM = s.match(DELETE_WORDS_CMD_RE))) {
    const numTok = delM[1] || delM[2] || "";
    const isDoubleBack = /\bback\s+back\b/i.test(delM[0] || "");
    const count = numTok ? parseSpokenCount(numTok) : isDoubleBack ? 2 : 1;
    const before = s.slice(0, delM.index).replace(/[\s,;.!?-]+$/, "").trim();
    s = deleteLastNWords(before, count);
    if (!s) break;
  }
  if (!s) return { aborted: false, text: "" };
  const so = parseSignOff(s);
  if (so.matched && so.prompt) s = so.prompt;
  return { aborted: false, text: stripThinkingFillers(quickLocalCorrect(s)) };
}

function escapeRegex(s: string): string {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandWakeVariants(phrase: string): string[] {
  const clean = String(phrase || "").trim().replace(/\s+/g, " ");
  if (!clean) return [];
  const out = new Set<string>([clean]);
  if (/\bmic\b/i.test(clean)) {
    for (const alt of ["mike", "mick", "mac", "myke", "mark", "make", "might", "max", "nike", "my"]) {
      out.add(clean.replace(/\bmic\b/gi, alt));
    }
  }
  if (/^hey\s+/i.test(clean)) {
    const rest = clean.replace(/^hey\s+/i, "");
    out.add(`hi ${rest}`);
    out.add(`okay ${rest}`);
    out.add(`ok ${rest}`);
    out.add(`a ${rest}`);
  }
  return Array.from(out);
}

export function getWakeMatchers(agentName = "Mic", customWakeWords = ""): { display: string[]; matchers: string[] } {
  const base: string[] = [];
  if (customWakeWords.trim()) {
    customWakeWords
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2)
      .forEach((s) => base.push(s));
  } else {
    const name = (agentName || "Mic").trim() || "Mic";
    base.push(`Hey ${name}`, `My ${name}`);
  }
  const seen = new Set<string>();
  const matchers: string[] = [];
  for (const p of base) {
    for (const v of expandWakeVariants(p)) {
      const k = v.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        matchers.push(v);
      }
    }
  }
  matchers.sort((a, b) => b.length - a.length);
  return { display: base.slice(0, 3), matchers };
}

export function matchWakePhrase(
  transcript: string,
  agentName = "Mic",
  customWakeWords = ""
): { matched: boolean; phrase: string; remainder: string } {
  const text = String(transcript || "").trim();
  if (!text) return { matched: false, phrase: "", remainder: text };
  const { matchers } = getWakeMatchers(agentName, customWakeWords);
  for (const phrase of matchers) {
    const pat = phrase.split(/\s+/).map(escapeRegex).join("[\\s,.-]+");
    const re = new RegExp(`(?:^|[\\s,;.!?-])(${pat})(?:$|[\\s,;.!?-]+)`, "i");
    const m = text.match(re);
    if (m && typeof m.index === "number") {
      const remainder = text.slice(m.index + m[0].length).replace(/^[\s,;.!?-]+/, "").trim();
      return { matched: true, phrase: m[1], remainder };
    }
  }
  return { matched: false, phrase: "", remainder: text };
}

export function matchWakePhraseFromAlternatives(
  transcripts: string[],
  agentName = "Mic",
  customWakeWords = ""
): { matched: boolean; phrase: string; remainder: string } {
  for (const raw of transcripts) {
    const res = matchWakePhrase(raw, agentName, customWakeWords);
    if (res.matched) return res;
  }
  return { matched: false, phrase: "", remainder: transcripts[0] || "" };
}

export function parseLiveBuzzFromAlternatives(
  transcripts: string[],
  existingBuf = ""
): BuzzResult | null {
  for (const raw of transcripts) {
    const res = parseLiveBuzzCommand(dedupRepeatedPhrases(raw), existingBuf);
    if (res) return res;
  }
  return null;
}
