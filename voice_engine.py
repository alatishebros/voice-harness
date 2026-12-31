"""
Gemini-powered Voice Intelligence Engine for VoiceHarness.

Uses current Google GenAI SDK (`google-genai` >= 3.8.0) & Interactions API:
  - Repo-aware STT:  `gemini-transcribe-1` (`v1beta`, `custom_vocabulary`)
  - Summarizer:      `gemini-4-hydrogen` (`v1`) — distills raw CLI spam into a crisp 2-sentence voice reply
  - Natural TTS:     `gemini-3.8-flash-lite-tts` (`v1beta`, `output_audio`)

Gracefully degrades with zero errors when GEMINI_API_KEY is unset:
  - STT falls back to mobile browser Web Speech API
  - Summarizer falls back to clean deterministic log distillation
  - TTS falls back to browser speechSynthesis
"""

from __future__ import annotations

import base64
import json
import os
import re
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from google import genai
except Exception:
    genai = None  # type: ignore

try:
    import edge_tts  # type: ignore
except Exception:
    edge_tts = None  # type: ignore

from providers import GEMINI_FREE_FALLBACK_CHAIN, is_rate_limit_error, make_fast_genai_client

IGNORE_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build",
    ".next", ".cache", "logs", ".mypy_cache", ".pytest_cache",
    "Library", "Pictures", "Movies", "Music", "Applications", "Public", "AppData", "OneDrive",
}

_VOCAB_CACHE: Dict[str, Tuple[float, List[str]]] = {}


def extract_repo_vocabulary(workspace: str, max_terms: int = 200) -> List[str]:
    """Scan workspace filenames & top-level identifiers for custom STT vocabulary (cached 60s)."""
    cache_key = f"{workspace}|{max_terms}"
    cached = _VOCAB_CACHE.get(cache_key)
    now_m = time.monotonic()
    if cached and (now_m - cached[0]) < 60.0:
        return list(cached[1])

    terms: List[str] = []
    seen = set()

    def _add(tok: str):
        t = tok.strip()
        if len(t) < 2 or len(t) > 48:
            return
        low = t.lower()
        if low in seen:
            return
        seen.add(low)
        terms.append(t)

    # Always include product and core technical terms
    for base in ("Voice Harness", "Big Mic", "Mic", "Antigravity", "PowerShell", "pytest", "git"):
        _add(base)

    # Optional user custom_vocab.txt inside workspace
    vocab_file = os.path.join(workspace, "custom_vocab.txt")
    if os.path.isfile(vocab_file):
        try:
            with open(vocab_file, "r", encoding="utf-8", errors="ignore") as f:
                for ln in f:
                    _add(ln)
                    if len(terms) >= max_terms:
                        _VOCAB_CACHE[cache_key] = (now_m, list(terms))
                        return terms
        except OSError:
            pass

    if not workspace or not os.path.isdir(workspace):
        _VOCAB_CACHE[cache_key] = (now_m, list(terms))
        return terms

    # Never recursively walk an entire home directory (/Users/<name> or C:\Users\<name>)
    try:
        is_home_root = Path(workspace).resolve() == Path.home().resolve()
    except Exception:
        is_home_root = False
    if is_home_root:
        _VOCAB_CACHE[cache_key] = (now_m, list(terms))
        return terms

    try:
        for root, dirs, files in os.walk(workspace):
            # Keep depth shallow (<= 2 levels) so startup stays instant on huge folders
            rel = os.path.relpath(root, workspace)
            depth = 0 if rel == "." else rel.count(os.sep) + 1
            dirs[:] = [d for d in dirs if d not in IGNORE_DIRS and not d.startswith(".")]
            if depth > 2:
                dirs[:] = []
                continue
            for d in dirs:
                _add(d)
            for fn in files:
                if fn.startswith("."):
                    continue
                _add(fn)
                stem = os.path.splitext(fn)[0]
                if stem != fn:
                    _add(stem)
                if len(terms) >= max_terms:
                    out = terms[:max_terms]
                    _VOCAB_CACHE[cache_key] = (now_m, out)
                    return out
    except OSError:
        pass

    out = terms[:max_terms]
    _VOCAB_CACHE[cache_key] = (now_m, out)
    return out


def clean_spoken_reply(text: str) -> str:
    """Strip markdown symbols, literal escapes, and raw tool/JSON lines so replies read naturally."""
    if not text:
        return ""
    # Unescape literal JSON-escaped newlines/quotes only when not part of a Windows path (\new_folder, \temp)
    raw = str(text).replace("\\r\\n", "\n")
    raw = re.sub(r"(?<![A-Za-z0-9_:\\/])\\n(?![A-Za-z0-9_.-])", "\n", raw)
    raw = raw.replace('\\"', '"').replace("\\'", "'")
    out_lines: List[str] = []
    for raw_ln in raw.splitlines():
        ln = raw_ln.strip()
        if not ln:
            continue
        if ln.startswith(("[tool] ", "[vision] ", "```")):
            continue
        if (ln.startswith("{") and ln.endswith("}")) or (ln.startswith("[{") and ln.endswith("}]")):
            continue
        # Strip inline markdown formatting & markdown links [label](url) -> label
        ln = re.sub(r"^#{1,6}\s+", "", ln)
        ln = re.sub(r"^[-*•]\s+", "", ln)
        ln = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", ln)
        ln = re.sub(r"\*\*([^*]+)\*\*", r"\1", ln)
        ln = re.sub(r"__([^_]+)__", r"\1", ln)
        ln = re.sub(r"`([^`]+)`", r"\1", ln)
        ln = ln.strip()
        if ln:
            out_lines.append(ln)
    joined = " ".join(out_lines)
    joined = re.sub(r"\s+", " ", joined).strip()
    return joined


def prepare_text_for_tts(text: str) -> str:
    """Convert any reply into clean, natural spoken prose (never says 'backslash', raw paths, or code noise)."""
    s = clean_spoken_reply(text)
    if not s:
        return ""
    # 1. Collapse full Windows paths (e.g. C:\Users\Admin\Desktop\btc_bot\portfolio.log -> portfolio.log)
    def _short_win_path(m: re.Match) -> str:
        parts = [p for p in re.split(r"[\\/]+", m.group(0).strip("\"'`")) if p and not re.match(r"^[A-Za-z]:$", p)]
        if not parts:
            return ""
        return parts[-1]

    s = re.sub(r"[A-Za-z]:\\(?:[^\s,;\"'`()<>|]+\\)*[^\s,;\"'`()<>|]*", _short_win_path, s)
    # 2. Collapse UNC or multi-segment backslash paths (\folder\file.py -> file.py)
    s = re.sub(r"(?:^|\s)\\+(?:[^\s,;\"'`()<>|\\]+\\+)+([^\s,;\"'`()<>|\\]+)", r" \1", s)
    # 3. Collapse deep Unix paths (/Users/foo/bar/app.py -> app.py)
    s = re.sub(r"(?:^|\s)/(?:[\w.-]+/){2,}([\w.-]+)", r" \1", s)
    # 4. Shorten raw https:// URLs to domain name so TTS doesn't read 'h t t p s colon slash slash...'
    s = re.sub(r"https?://(?:www\.)?([^/\s]+)(?:/[^\s]*)?", r"\1", s)
    # 5. Strip ISO timestamps like 2026-12-30T14:22:11.348Z or [INFO] log prefixes
    s = re.sub(r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b", "", s)
    s = re.sub(r"\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\]\s*", "", s, flags=re.IGNORECASE)
    # 6. Never allow any literal backslash to reach TTS (so it NEVER says "backslash"!)
    s = s.replace("\\", " ")
    # 7. Make snake_case identifiers sound natural (btc_portfolio_log -> btc portfolio log)
    s = re.sub(r"(?<=[A-Za-z0-9])_(?=[A-Za-z0-9])", " ", s)
    # 8. Remove stray markdown/code punctuation that TTS reads awkwardly
    s = re.sub(r"[`*~|^<>]", "", s)
    s = re.sub(r"\s+([,.;:!?])", r"\1", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def fallback_summarize(prompt: str, raw_output: str, exit_code: int) -> str:
    """Clean deterministic summary when Gemini summarizer is not configured (never leaks raw tool JSON)."""
    clean_lines: List[str] = []
    for raw_ln in (raw_output or "").splitlines():
        ln = raw_ln.strip()
        if not ln:
            continue
        if ln.startswith(("[tool] ", "[vision] ", "```")):
            continue
        if (ln.startswith("{") and ln.endswith("}")) or (ln.startswith("[{") and ln.endswith("}]")):
            continue
        clean_lines.append(ln)
    if not clean_lines:
        return (
            "All done."
            if exit_code == 0
            else f"Stopped with exit code {exit_code}."
        )
    # Use the AI's clean final message directly without robotic "Finished cleanly." prefixes
    tail = clean_spoken_reply("\n".join(clean_lines[-3:]))
    if len(tail) > 420:
        tail = tail[:417].rsplit(" ", 1)[0] + "..."
    if exit_code != 0 and not tail.lower().startswith(("error", "failed", "could not", "cannot", "sorry")):
        return f"Stopped with an error: {tail}"
    return tail


VOICE_LANGUAGES: Dict[str, str] = {
    "en-US": "English (US)",
    "en-GB": "English (UK)",
    "en-NG": "English (Nigeria)",
    "yo-NG": "Yoruba (Nigeria)",
    "de-DE": "German",
    "nl-NL": "Dutch",
    "es-ES": "Spanish",
    "fr-FR": "French",
    "it-IT": "Italian",
    "pt-BR": "Portuguese",
    "hi-IN": "Hindi",
    "ja-JP": "Japanese",
    "ko-KR": "Korean",
    "zh-CN": "Chinese",
    "ar-SA": "Arabic",
}


def normalize_voice_lang(lang: str) -> str:
    raw = str(lang or "").strip()
    if raw in VOICE_LANGUAGES:
        return raw
    low = raw.lower()
    for code in VOICE_LANGUAGES:
        if code.lower() == low:
            return code
    return "en-US"


TTS_VOICE_PRESETS: Dict[Tuple[str, str], Tuple[str, str]] = {
    ("female", "calm"): ("Kore", "calm, clear, composed, and concise"),
    ("female", "upbeat"): ("Zephyr", "warm, bright, upbeat, and concise"),
    ("male", "calm"): ("Charon", "calm, deep, composed, and concise"),
    ("male", "upbeat"): ("Puck", "warm, energetic, upbeat, and concise"),
}

EDGE_VOICE_PRESETS: Dict[Tuple[str, str], Tuple[str, str, str]] = {
    ("female", "calm"): ("en-US-AvaMultilingualNeural", "+2%", "+0Hz"),
    ("female", "upbeat"): ("en-US-EmmaMultilingualNeural", "+7%", "+2Hz"),
    ("male", "calm"): ("en-US-AndrewMultilingualNeural", "+2%", "-2Hz"),
    ("male", "upbeat"): ("en-US-BrianMultilingualNeural", "+7%", "+2Hz"),
}


VOICE_BANK_SCRIPTS: Dict[str, List[str]] = {
    "ack": [
        "I'll get right on that.",
        "On it right away.",
        "Sure thing, getting started now.",
        "Got it, handling that now.",
    ],
    "stop": [
        "Okay, stopped. What would you like me to do instead?",
        "Got it, stopping that now.",
    ],
    "wake_idle": [
        "Yeah? I'm listening.",
        "I'm here, go ahead.",
        "Hey, what can I do for you?",
    ],
    "checkin": [
        "Still working on it, wrapping up shortly.",
        "Hang tight, almost ready.",
    ],
    "approval": [
        "Quick approval needed on your PC.",
    ],
    "offline": [
        "I'm having trouble connecting to your desktop app. I saved your prompt so you can tap Retry.",
    ],
    "timeout": [
        "That request timed out. Your prompt is saved if you'd like to retry.",
    ],
}


def resolve_tts_voice(gender: str = "female", tone: str = "calm", fallback_voice: str = "Kore") -> Tuple[str, str]:
    g = "male" if str(gender or "").strip().lower() == "male" else "female"
    t = "upbeat" if str(tone or "").strip().lower() == "upbeat" else "calm"
    voice, style = TTS_VOICE_PRESETS.get((g, t), (fallback_voice or "Kore", "clear, concise, and helpful"))
    return voice, style


class VoiceEngine:
    def __init__(
        self,
        tts_voice: str = "Kore",
        agent_name: str = "Mic",
        user_name: str = "",
        tts_gender: str = "female",
        tts_tone: str = "calm",
        voice_lang: str = "en-US",
    ):
        self.tts_gender = "male" if str(tts_gender or "").strip().lower() == "male" else "female"
        self.tts_tone = "upbeat" if str(tts_tone or "").strip().lower() == "upbeat" else "calm"
        self.voice_lang = normalize_voice_lang(voice_lang)
        resolved_voice, _ = resolve_tts_voice(self.tts_gender, self.tts_tone, tts_voice or "Kore")
        self.tts_voice = resolved_voice
        self.agent_name = (agent_name or "Mic").strip() or "Mic"
        self.user_name = (user_name or "").strip()
        self.api_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
        self._client_v1 = None
        self._client_beta = None
        if self.api_key and genai is not None:
            try:
                self._client_v1 = make_fast_genai_client(self.api_key)
                self._client_beta = make_fast_genai_client(self.api_key, api_version="v1beta")
            except Exception:
                self._client_v1 = None
                self._client_beta = None

    @property
    def gemini_ready(self) -> bool:
        return self._client_v1 is not None and self._client_beta is not None

    def transcribe_audio(
        self,
        audio_bytes: bytes,
        mime_type: str = "audio/webm",
        workspace: str = "",
    ) -> Dict[str, Any]:
        """Transcribe voice note using `gemini-transcribe-1` (`v1beta`) with repo custom_vocabulary."""
        if not self.gemini_ready:
            return {
                "ok": False,
                "provider": "none",
                "text": "",
                "error": "GEMINI_API_KEY not configured on host PC — use browser voice dictation or set GEMINI_API_KEY.",
            }
        vocab = extract_repo_vocabulary(workspace, max_terms=200)
        ext = ".webm"
        if "wav" in mime_type:
            ext = ".wav"
        elif "mp4" in mime_type or "m4a" in mime_type:
            ext = ".m4a"
        elif "ogg" in mime_type:
            ext = ".ogg"
        elif "mpeg" in mime_type or "mp3" in mime_type:
            ext = ".mp3"

        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tf:
                tf.write(audio_bytes)
                tmp_path = tf.name

            uploaded = self._client_beta.files.upload(file=tmp_path)
            interaction = self._client_beta.interactions.create(
                model="gemini-transcribe-1",
                input=[{"type": "audio", "uri": uploaded.uri, "mime_type": uploaded.mime_type or mime_type}],
                generation_config={
                    "transcription_config": {
                        "mode": "smart",
                        "custom_vocabulary": vocab,
                    }
                },
            )
            text = (interaction.output_text or "").strip()
            return {"ok": True, "provider": "gemini-transcribe-1", "text": text, "vocab_count": len(vocab)}
        except Exception as e:
            return {"ok": False, "provider": "gemini-transcribe-1", "text": "", "error": str(e)}
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    def summarize_output(self, prompt: str, raw_output: str, exit_code: int, harness_label: str) -> Dict[str, Any]:
        """Distill raw harness terminal output into a spoken-friendly 1-2 sentence summary."""
        if not self.gemini_ready:
            return {
                "provider": "fallback",
                "summary": fallback_summarize(prompt, raw_output, exit_code),
            }
        trimmed = (raw_output or "").strip()
        if len(trimmed) > 8000:
            trimmed = trimmed[:2000] + "\n...[truncated]...\n" + trimmed[-5500:]
        aname = (self.agent_name or "Mic").strip() or "Mic"
        uname_hint = f" Address the user as {self.user_name} naturally when fitting." if self.user_name else ""
        lang_name = VOICE_LANGUAGES.get(self.voice_lang, "English (US)")
        lang_rule = (
            f"- Reply naturally in {lang_name} (keep code/app names accurate; handle mixed English code-switching smoothly).\n"
            if not self.voice_lang.startswith("en-")
            else ""
        )
        sys_prompt = (
            f"You are {aname}, the AI voice assistant inside Voice Harness. "
            "Produce a razor-sharp, concise spoken reply to the user based on the output below.\n"
            "Rules:\n"
            f"- Speak directly in first person as {aname} (never refer to 'Hydrogen', 'Gemini', 'the harness', or 'exit code 0' unless an error occurred).{uname_hint}\n"
            f"{lang_rule}"
            "- Keep it to 1-2 short natural spoken sentences (ideally under 30-35 words). Zero filler, zero markdown, zero code fences, zero bullet points.\n"
            "- NEVER read raw log lines, timestamps, JSON, or full Windows/Unix file paths (never include backslashes like C:\\Users\\...). Refer to files by short natural names only.\n"
            "- ANALYZE & SYNTHESIZE: If the output contains logs, metrics, trading/portfolio entries, or status dumps, interpret the actual bottom line directly (e.g., whether they're up or down, net P&L, active status, latest event) instead of reciting raw lines.\n"
            f"- If the output is already a direct conversational answer from {aname}, return that exact concise answer cleanly without meta-narration.\n"
            "- For commands or tool runs, state the concrete outcome, exact numbers, short file names, or error directly."
        )
        user_msg = (
            f"Assistant: {aname} (App: Voice Harness)\n"
            f"User prompt: {prompt}\n"
            f"Exit code: {exit_code}\n"
            f"Raw interaction output:\n{trimmed or '(no output)'}"
        )
        for m_name in GEMINI_FREE_FALLBACK_CHAIN:
            try:
                interaction = self._client_v1.interactions.create(
                    model=m_name,
                    system_instruction=sys_prompt,
                    input=user_msg,
                )
                text = (interaction.output_text or "").strip()
                if text:
                    return {"provider": m_name, "summary": text}
            except Exception as e:
                if is_rate_limit_error(e):
                    continue
                break
        return {
            "provider": "fallback",
            "summary": fallback_summarize(prompt, raw_output, exit_code),
        }

    def set_voice_prefs(self, gender: str = "female", tone: str = "calm", voice_lang: Optional[str] = None) -> Tuple[str, str, str]:
        self.tts_gender = "male" if str(gender or "").strip().lower() == "male" else "female"
        self.tts_tone = "upbeat" if str(tone or "").strip().lower() == "upbeat" else "calm"
        if voice_lang is not None:
            self.voice_lang = normalize_voice_lang(voice_lang)
        v, _ = resolve_tts_voice(self.tts_gender, self.tts_tone)
        self.tts_voice = v
        return self.tts_gender, self.tts_tone, self.tts_voice

    @property
    def tts_available(self) -> bool:
        return bool(self.gemini_ready or edge_tts is not None)

    def _synthesize_edge_tts(self, text: str, gender: str, tone: str) -> Dict[str, Any]:
        """Generate crisp human neural MP3 speech via Microsoft Edge Neural Voices (free, ~300ms)."""
        if edge_tts is None or not (text or "").strip():
            return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}
        voice_id, rate, pitch = EDGE_VOICE_PRESETS.get(
            (gender, tone),
            ("en-US-AvaMultilingualNeural", "+2%", "+0Hz"),
        )
        if self.voice_lang == "en-NG":
            voice_id = "en-NG-AbeoNeural" if gender == "male" else "en-NG-EzinneNeural"
        clean = prepare_text_for_tts(text)[:800]
        if not clean:
            return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}

        import asyncio as _aio

        async def _gen() -> bytes:
            comm = edge_tts.Communicate(clean, voice=voice_id, rate=rate, pitch=pitch)
            chunks: List[bytes] = []
            async for chunk in comm.stream():
                if chunk.get("type") == "audio" and chunk.get("data"):
                    chunks.append(chunk["data"])
            return b"".join(chunks)

        try:
            loop = _aio.new_event_loop()
            try:
                audio_bytes = loop.run_until_complete(_aio.wait_for(_gen(), timeout=8.0))
            finally:
                loop.close()
            if audio_bytes:
                return {
                    "ok": True,
                    "provider": "edge-tts",
                    "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                    "mime_type": "audio/mpeg",
                    "voice": voice_id,
                    "gender": gender,
                    "tone": tone,
                }
        except Exception:
            pass
        return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}

    def synthesize_speech(
        self,
        text: str,
        voice: Optional[str] = None,
        gender: Optional[str] = None,
        tone: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Generate natural speech via Gemini HD TTS when available, else fast Edge Neural TTS."""
        if not (text or "").strip():
            return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}
        spoken_text = prepare_text_for_tts(text)[:800]
        if not spoken_text:
            return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}
        use_gender = gender if gender in ("female", "male") else self.tts_gender
        use_tone = tone if tone in ("calm", "upbeat") else self.tts_tone
        if not self.gemini_ready:
            return self._synthesize_edge_tts(spoken_text, use_gender, use_tone)
        preset_voice, style_desc = resolve_tts_voice(use_gender, use_tone, self.tts_voice or "Kore")
        chosen_voice = voice or preset_voice

        def _call_tts(vname: str) -> Dict[str, Any]:
            interaction = self._client_beta.interactions.create(
                model="gemini-3.8-flash-lite-tts",
                input=[{
                    "type": "user_input",
                    "content": [{
                        "type": "text",
                        "text": spoken_text,
                        "annotations": [{
                            "type": "speech_metadata",
                            "style": style_desc,
                        }],
                    }],
                }],
                response_format={"type": "audio"},
                generation_config={
                    "speech_config": [{"voice": vname}],
                },
            )
            if interaction.output_audio and interaction.output_audio.data:
                data = interaction.output_audio.data
                b64 = data if isinstance(data, str) else base64.b64encode(data).decode("ascii")
                return {
                    "ok": True,
                    "provider": "gemini-3.8-flash-lite-tts",
                    "audio_b64": b64,
                    "mime_type": interaction.output_audio.mime_type or "audio/wav",
                    "voice": vname,
                    "gender": use_gender,
                    "tone": use_tone,
                }
            return {"ok": False, "provider": "browser", "audio_b64": "", "mime_type": ""}

        try:
            res = _call_tts(chosen_voice)
            if res.get("ok"):
                return res
        except Exception:
            fallback_v = "Puck" if use_gender == "male" else "Kore"
            if chosen_voice != fallback_v:
                try:
                    res = _call_tts(fallback_v)
                    if res.get("ok"):
                        return res
                except Exception:
                    pass
        # Seamless fallback to Edge Neural TTS so voice never turns robotic!
        return self._synthesize_edge_tts(text, use_gender, use_tone)

    def get_voice_bank(
        self,
        cache_dir: Path,
        gender: Optional[str] = None,
        tone: Optional[str] = None,
        category: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Build & cache the 6-category studio-quality Gemini HD voice clip bank once per (gender, tone).
        Pass `category` to fetch a single lightweight category (keeps every WebSocket frame < 300 KB)."""
        use_gender = gender if gender in ("female", "male") else self.tts_gender
        use_tone = tone if tone in ("calm", "upbeat") else self.tts_tone
        voice_name, _ = resolve_tts_voice(use_gender, use_tone, self.tts_voice or "Kore")
        bank_key = f"{use_gender}_{use_tone}_{voice_name.lower()}_v1"
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache_file = cache_dir / f"{bank_key}.json"

        req_cat = str(category or "").strip().lower()
        target_scripts = (
            {req_cat: VOICE_BANK_SCRIPTS[req_cat]}
            if req_cat and req_cat in VOICE_BANK_SCRIPTS
            else VOICE_BANK_SCRIPTS
        )

        cached: Dict[str, List[Dict[str, str]]] = {}
        if cache_file.is_file():
            try:
                loaded = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict) and isinstance(loaded.get("clips"), dict):
                    cached = loaded["clips"]
            except Exception:
                cached = {}

        # Return instantly if requested category/categories are already cached on disk (0 API calls!)
        complete = all(
            isinstance(cached.get(cat), list) and len(cached[cat]) >= len(phrases)
            for cat, phrases in target_scripts.items()
        )
        if complete:
            out_clips = {cat: cached[cat] for cat in target_scripts}
            return {
                "ok": True,
                "bank_key": bank_key,
                "category": req_cat,
                "gender": use_gender,
                "tone": use_tone,
                "voice": voice_name,
                "clips": out_clips,
                "cached": True,
            }

        if not self.tts_available:
            return {"ok": False, "bank_key": bank_key, "category": req_cat, "clips": {}, "error": "Neural TTS unavailable"}

        from concurrent.futures import ThreadPoolExecutor

        missing: List[Tuple[str, int, str]] = []
        clips: Dict[str, List[Optional[Dict[str, str]]]] = {}
        for cat, phrases in target_scripts.items():
            existing = list(cached.get(cat) or [])
            arr: List[Optional[Dict[str, str]]] = []
            for idx, phrase in enumerate(phrases):
                if idx < len(existing) and isinstance(existing[idx], dict) and existing[idx].get("audio_b64"):
                    arr.append(existing[idx])
                else:
                    arr.append(None)
                    missing.append((cat, idx, phrase))
            clips[cat] = arr

        def _synth_one(item: Tuple[str, int, str]) -> Tuple[str, int, Optional[Dict[str, str]]]:
            cat, idx, phrase = item
            res = self.synthesize_speech(phrase, voice=voice_name, gender=use_gender, tone=use_tone)
            if res.get("ok") and res.get("audio_b64"):
                return cat, idx, {
                    "text": phrase,
                    "audio_b64": str(res["audio_b64"]),
                    "mime_type": str(res.get("mime_type") or "audio/wav"),
                }
            return cat, idx, None

        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                for cat, idx, clip in pool.map(_synth_one, missing):
                    if clip:
                        clips[cat][idx] = clip
        except Exception:
            pass

        out_clips: Dict[str, List[Dict[str, str]]] = {
            cat: [c for c in arr if c is not None]
            for cat, arr in clips.items()
        }
        merged_cache = dict(cached)
        for cat, arr in out_clips.items():
            if arr:
                merged_cache[cat] = arr
        try:
            cache_file.write_text(
                json.dumps({"bank_key": bank_key, "voice": voice_name, "clips": merged_cache}),
                encoding="utf-8",
            )
        except Exception:
            pass

        return {
            "ok": any(bool(v) for v in out_clips.values()),
            "bank_key": bank_key,
            "category": req_cat,
            "gender": use_gender,
            "tone": use_tone,
            "voice": voice_name,
            "clips": out_clips,
            "cached": False,
        }

    def refine_transcript(
        self,
        text: str,
        workspace: str = "",
        app_dir: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """
        Real-time contextual sentence auto-correction.
        Reads the entire spoken sentence for full context and corrects misheard homophones,
        wrong synonyms/sound-alikes, broken technical terms, and workspace filenames using
        the user's active BYOK AI provider (Gemini, OpenAI, Anthropic, DeepSeek, xAI, Ollama).
        """
        original = re.sub(r"\s+", " ", str(text or "")).strip()
        if len(original) < 3:
            return {"ok": True, "text": original, "changed": False, "provider": "none"}

        # Layer 1: Quick Correct — instant deterministic tech/product fixes, stutter dedup & leading filler trim
        quick = original
        quick = re.sub(r"^(?:(?:so|ok(?:ay)?)[,\s]+)+(?=\S)", "", quick, flags=re.IGNORECASE).strip()
        quick = re.sub(r"\b([a-zA-Z]{2,})(?:[\s,]+\1\b)+", r"\1", quick, flags=re.IGNORECASE)
        quick_rules = [
            (r"\bvoice\s+(?:honest|harnest|harnis|harnes|artists?)\b", "Voice Harness"),
            (r"\bget\s+(status|diff|commit|push|pull|log|branch|checkout|stash|reset|merge|rebase)\b", r"git \1"),
            (r"\bpie\s*test\b", "pytest"),
            (r"\bread\s+me\b", "README"),
            (r"\bnode\s+jay\s*ess\b", "Node.js"),
            (r"\bcloud\s+flare\b", "Cloudflare"),
        ]
        for pat, rep in quick_rules:
            quick = re.sub(pat, rep, quick, flags=re.IGNORECASE)

        vocab = extract_repo_vocabulary(workspace, max_terms=55)
        sys_prompt = (
            "You are a real-time speech-to-text contextual auto-corrector (Deep Correct) for Voice Harness. "
            "Read the ENTIRE spoken sentence carefully to understand full grammar and intent, then fix misheard "
            "homophones, near-homophones, oronyms (e.g. 'there/their/they're', 'piece/peace', 'write/right', "
            "'to/two/too', 'hear/here', 'quiet/quite', 'loose/lose', 'affect/effect', 'then/than', 'your/you're', "
            "'wait/weight', 'weather/whether', 'ice cream / I scream', 'a name / an aim'), wrong sound-alike words, "
            "misheard idioms/proverbs/famous quotes (e.g. 'if wishes were horses, vegas would ride' -> "
            "'if wishes were horses, beggars would ride'), broken technical terms, and workspace filenames/paths.\n"
            "Also resolve back-to-back speech-correction stutters and natural self-repairs cleanly:\n"
            "- If the speaker repeats a homophone or sound-alike back-to-back trying to fix STT "
            "(e.g. 'put it their there' -> 'put it there', 'save a piece peace of text' -> 'save a piece of text', "
            "'there their file' -> 'their file'), collapse the duplicate pair into the SINGLE contextually right word.\n"
            "- If the speaker corrects themselves mid-sentence using cues like 'I mean ...', 'I meant ...', "
            "'correction, ...', 'sorry, ...', or 'actually, ...' (e.g. 'deploy to staging, I mean production' -> "
            "'deploy to production'), keep only the intended corrected phrasing.\n"
            "Strict rules:\n"
            "- Output ONLY the corrected sentence. Zero quotes, zero markdown, zero explanations.\n"
            "- Preserve the user's exact meaning and command — NEVER answer the prompt or add extra words.\n"
            "- If the sentence is genuinely garbled gibberish whose intent cannot be safely inferred, return it unchanged so the assistant can ask the user to repeat.\n"
            "- If the sentence already makes full sense in context, return it unchanged."
        )
        vocab_hint = ", ".join(vocab[:45]) if vocab else "Voice Harness, git, Python"
        user_msg = f"Workspace terms: {vocab_hint}\nSpoken sentence: {quick}"

        corrected = ""
        used_provider = "local"

        # 1) Try user's active BYOK config from providers.py first
        ai_cfg: Dict[str, Any] = {}
        try:
            from providers import PROVIDERS, load_ai_config
            ai_cfg = load_ai_config(app_dir) if app_dir else load_ai_config()
        except Exception:
            ai_cfg = {}

        pid = str(ai_cfg.get("provider") or "").strip().lower()
        api_key = str(ai_cfg.get("api_key") or "").strip()
        model = str(ai_cfg.get("model") or "").strip()
        base_url = str(ai_cfg.get("base_url") or "").strip()

        # 2) If Gemini is active (either BYOK or env), call Gemini Interactions API with fast 429 fallback
        if (pid == "gemini" or (not pid and self.gemini_ready)) and (api_key or self.api_key) and genai is not None:
            client = self._client_v1 if (not api_key or api_key == self.api_key) and self._client_v1 else make_fast_genai_client(api_key)
            gem_model = model or os.environ.get("GEMINI_MODEL") or "gemini-4-hydrogen"
            candidates = [gem_model] + [m for m in GEMINI_FREE_FALLBACK_CHAIN if m != gem_model]
            for cand in candidates:
                try:
                    inter = client.interactions.create(
                        model=cand,
                        system_instruction=sys_prompt,
                        input=user_msg,
                    )
                    corrected = (getattr(inter, "output_text", None) or "").strip()
                    used_provider = f"gemini:{cand}"
                    break
                except Exception as e:
                    corrected = ""
                    if is_rate_limit_error(e):
                        continue
                    break
        elif pid == "anthropic" and api_key:
            try:
                body = {
                    "model": model or "claude-sonnet-4-5",
                    "max_tokens": 180,
                    "system": sys_prompt,
                    "messages": [{"role": "user", "content": user_msg}],
                }
                req = urllib.request.Request(
                    base_url or "https://api.anthropic.com/v1/messages",
                    data=json.dumps(body).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                    },
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=4.0) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                    blocks = res.get("content") or []
                    corrected = "".join(b.get("text", "") for b in blocks if isinstance(b, dict)).strip()
                    used_provider = f"anthropic:{body['model']}"
            except Exception:
                corrected = ""
        elif pid in ("openai", "deepseek", "xai", "ollama"):
            try:
                from providers import PROVIDERS
                pmeta = PROVIDERS[pid]
                url = base_url or pmeta["base_url"]
                if pid == "ollama" and url and not url.endswith("/v1/chat/completions"):
                    url = url.rstrip("/") + "/v1/chat/completions"
                body = {
                    "model": model or pmeta["default_model"],
                    "max_tokens": 180,
                    "temperature": 0.0,
                    "messages": [
                        {"role": "system", "content": sys_prompt},
                        {"role": "user", "content": user_msg},
                    ],
                }
                headers = {"Content-Type": "application/json"}
                if api_key:
                    headers["Authorization"] = f"Bearer {api_key}"
                req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=4.0) as resp:
                    res = json.loads(resp.read().decode("utf-8"))
                    corrected = str(((res.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
                    used_provider = f"{pid}:{body['model']}"
            except Exception:
                corrected = ""

        # Strip accidental surrounding quotes / newlines and guard against runaway answers
        if corrected:
            corrected = corrected.splitlines()[0].strip().strip('"').strip("'").strip()
            if not corrected or len(corrected) > max(len(quick) * 2.2, len(quick) + 60):
                corrected = quick
        else:
            corrected = quick

        return {
            "ok": True,
            "text": corrected,
            "changed": corrected.lower() != original.lower(),
            "provider": used_provider,
        }
