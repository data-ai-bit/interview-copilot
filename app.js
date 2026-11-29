'use strict';

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ic.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ic.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const words = (s) => (s.trim().match(/\S+/g) || []).length;

/* Tiny, safe markdown renderer (input is escaped first). */
function md(src) {
  const inline = (t) => t
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<em>$2</em>');
  let out = ''; let list = null;
  const close = () => { if (list) { out += `</${list}>`; list = null; } };
  for (const raw of esc(src).split('\n')) {
    const line = raw.trimEnd(); let m;
    if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { close(); out += '<ul>'; list = 'ul'; } out += `<li>${inline(m[1])}</li>`; }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); out += '<ol>'; list = 'ol'; } out += `<li>${inline(m[1])}</li>`; }
    else if ((m = line.match(/^#{1,6}\s+(.*)/))) { close(); out += `<h4>${inline(m[1])}</h4>`; }
    else if (!line.trim()) close();
    else { close(); out += `<p>${inline(line)}</p>`; }
  }
  close();
  return out;
}

/* ---------- settings ---------- */
const DEFAULTS = {
  apiKey: '', model: 'gemini-3.1-flash-lite', resume: '', jd: '', style: 'bullets', extra: '',
  lang: 'en-US', autoAnswer: true, speak: false, pauseMs: 1500,
};
const settings = Object.assign({}, DEFAULTS, store.get('settings', {}));
const saveSettings = () => store.set('settings', settings);

$$('[data-setting]').forEach((el) => {
  const k = el.dataset.setting;
  if (el.type === 'checkbox') el.checked = !!settings[k];
  else el.value = String(settings[k] ?? '');
  el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
    settings[k] = el.type === 'checkbox' ? el.checked : el.dataset.type === 'number' ? Number(el.value) : el.value;
    saveSettings();
  });
});

/* ---------- tabs ---------- */
function showTab(name) {
  $$('nav.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('main > section').forEach((s) => { s.hidden = s.id !== 'tab-' + name; });
  if (name === 'history') renderHistory();
}
$$('nav.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
showTab(settings.apiKey || window.IC_ENV?.GEMINI_API_KEY ? 'copilot' : 'settings');

/* ---------- Gemini ---------- */
const API = 'https://generativelanguage.googleapis.com/v1beta';
// Key from Settings wins; otherwise fall back to .env (only present when running dev.py locally).
const apiKey = () => (settings.apiKey || window.IC_ENV?.GEMINI_API_KEY || '').trim();

async function gemini({ system, contents, onText, signal, temperature = 0.7, maxTokens = 2048 }) {
  if (!apiKey()) throw new Error('Add your Gemini API key in Settings.');
  const model = (settings.model || DEFAULTS.model).trim().replace(/^models\//, '');
  const body = { contents, generationConfig: { temperature, maxOutputTokens: maxTokens } };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  // Gemini 3 and 2.5 Flash "think" by default, which adds latency and eats output tokens.
  // Keep thinking low so answers arrive fast (same setting Comet uses in production).
  if (/gemini-3/.test(model)) body.generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
  else if (/2\.5-flash/.test(model)) body.generationConfig.thinkingConfig = { thinkingBudget: 0 };

  const res = await fetch(`${API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey() },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let msg = `Error ${res.status}`;
    try { const j = await res.json(); msg += ': ' + (j.error?.message || JSON.stringify(j)); } catch { /* ignore */ }
    if (res.status === 429) msg += ' (Free-tier rate limit. Wait a minute or pick another model.)';
    throw new Error(msg);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = ''; let full = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.promptFeedback?.blockReason) throw new Error('Blocked by Gemini: ' + j.promptFeedback.blockReason);
      for (const p of j.candidates?.[0]?.content?.parts || []) {
        if (p.text && !p.thought) { full += p.text; onText?.(full); }
      }
    }
  }
  return full;
}

function candidateContext() {
  let s = '';
  if (settings.resume.trim()) s += `\n\n<resume>\n${settings.resume.trim()}\n</resume>`;
  if (settings.jd.trim()) s += `\n\n<job_description>\n${settings.jd.trim()}\n</job_description>`;
  return s;
}

const STYLES = {
  bullets: 'Reply with 3-5 short bullet points the candidate can glance at and say out loud. Lead with the direct answer. No preamble, no headings.',
  star: 'Reply as a brief STAR story (**Situation**, **Task**, **Action**, **Result**), one or two lines each, drawn from the resume where possible.',
  script: 'Reply as a natural, first-person spoken answer of 60-120 words. No bullets.',
};

function copilotSystem() {
  return `You help a job candidate answer interview questions. The input is a rough speech transcript of what the interviewer said. It may contain transcription errors, filler words, or several sentences. Work out the actual question and answer it as the candidate, in first person, grounded in their resume.
Never invent employers, titles, degrees, or metrics that are not in the resume. If the resume lacks a relevant example, suggest what kind of example to use or give a framework.
For technical questions, be accurate and concrete.
If the transcript contains no question at all, reply with exactly: (no question detected)
${STYLES[settings.style] || STYLES.bullets}${settings.extra.trim() ? '\nExtra instructions: ' + settings.extra.trim() : ''}${candidateContext()}`;
}

/* ---------- history ---------- */
let history = store.get('history', []);
function addHistory(entry) {
  history.unshift({ ...entry, t: Date.now() });
  history = history.slice(0, 150);
  store.set('history', history);
}
function renderHistory() {
  $('#historyCount').textContent = history.length ? `${history.length} saved` : 'Nothing yet';
  $('#historyList').innerHTML = history.map((h) => `
    <div class="hist">
      <div class="meta"><span class="badge">${esc(h.mode)}</span>${new Date(h.t).toLocaleString()}</div>
      <div class="q">${esc(h.q)}</div>
      <div class="md">${md(h.a)}</div>
    </div>`).join('');
}
$('#clearHistoryBtn').addEventListener('click', () => {
  if (!history.length) return;
  history = []; store.set('history', history); renderHistory();
});

/* ---------- speech recognition ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

class Listener {
  constructor() { this.active = false; this.rec = null; this.handlers = {}; this.errors = 0; }

  start(handlers) {
    if (!SR) throw new Error('Speech recognition is not supported in this browser. Use Chrome on Android or desktop.');
    this.stop();
    this.handlers = handlers; this.active = true; this.errors = 0;
    this._spawn();
    setMic(true);
    keepAwake(true);
  }

  _spawn() {
    const r = new SR();
    this.rec = r; this.lastFinal = '';
    r.lang = settings.lang || 'en-US';
    r.interimResults = true;
    r.continuous = true;
    r.maxAlternatives = 1;
    r.onresult = (e) => {
      this.errors = 0;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const text = res[0].transcript.trim();
        if (res.isFinal) {
          // Some Android Chrome versions repeat earlier text inside later final results.
          let fresh = text;
          if (this.lastFinal && text.toLowerCase().startsWith(this.lastFinal.toLowerCase())) fresh = text.slice(this.lastFinal.length).trim();
          this.lastFinal = text;
          if (fresh) this.handlers.onFinal?.(fresh);
        } else {
          interim += res[0].transcript;
        }
      }
      this.handlers.onInterim?.(interim.trim());
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.stop(); toast('Microphone permission denied. Allow mic access for this site.');
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
        if (++this.errors > 5) { this.stop(); toast('Speech recognition keeps failing: ' + e.error); }
      }
    };
    // Mobile browsers end recognition after silence. Restart while we're active.
    r.onend = () => { if (this.active && this.rec === r) setTimeout(() => { if (this.active && this.rec === r) this._spawn(); }, 150); };
    try { r.start(); } catch { /* already started */ }
  }

  stop() {
    const wasActive = this.active;
    this.active = false;
    const r = this.rec; this.rec = null;
    try { r?.stop(); } catch { /* ignore */ }
    if (wasActive) { setMic(false); keepAwake(false); this.handlers.onStop?.(); }
  }
}
const listener = new Listener();

function setMic(on) {
  const el = $('#micState');
  el.textContent = on ? 'listening' : 'mic off';
  el.classList.toggle('on', on);
}
function toast(msg) {
  $('#settingsStatus').textContent = msg;
  const tgt = !$('#tab-practice').hidden ? $('#feedback') : $('#answer');
  tgt.innerHTML = `<p class="error">${esc(msg)}</p>`;
}

/* Keep the screen on while listening. */
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not critical */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && listener.active) keepAwake(true);
});

/* ---------- copilot ---------- */
let buffer = '';
let pauseTimer = null;
let recentTurns = [];
let currentAbort = null;

function renderTranscript(interim = '') {
  const el = $('#transcript');
  el.innerHTML = (buffer || interim)
    ? esc(buffer) + (interim ? ` <span class="interim">${esc(interim)}</span>` : '')
    : '<span class="muted">Start listening, or type a question below.</span>';
  el.scrollTop = el.scrollHeight;
}
renderTranscript();

function scheduleAutoAnswer() {
  clearTimeout(pauseTimer);
  if (!settings.autoAnswer || !buffer) return;
  pauseTimer = setTimeout(() => { if (words(buffer) >= 3) flush(); }, settings.pauseMs || 1500);
}
function flush() {
  clearTimeout(pauseTimer);
  const q = buffer.trim();
  if (!q) return;
  buffer = '';
  renderTranscript();
  answerQuestion(q);
}

async function answerQuestion(q) {
  q = q.trim();
  if (!q) return;
  currentAbort?.abort();
  const ctrl = new AbortController();
  currentAbort = ctrl;
  $('#answerQ').textContent = q;
  $('#answerQ').classList.remove('muted');
  const out = $('#answer');
  out.innerHTML = '<p class="muted">Thinking…</p>';

  // Include the last few turns so follow-ups ("tell me more about that") make sense.
  const contents = [];
  for (const t of recentTurns.slice(-3)) {
    contents.push({ role: 'user', parts: [{ text: t.q }] }, { role: 'model', parts: [{ text: t.a }] });
  }
  contents.push({ role: 'user', parts: [{ text: q }] });

  try {
    const a = await gemini({ system: copilotSystem(), contents, signal: ctrl.signal, onText: (t) => { out.innerHTML = md(t); } });
    if (!a.trim()) out.innerHTML = '<p class="muted">(empty response)</p>';
    else if (!a.startsWith('(no question')) { recentTurns.push({ q, a }); recentTurns = recentTurns.slice(-6); addHistory({ q, a, mode: 'copilot' }); }
  } catch (e) {
    if (e.name !== 'AbortError') out.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

function setListenBtn(on) {
  const b = $('#listenBtn');
  b.textContent = on ? '⏸ Pause listening' : '🎙 Start listening';
  b.classList.toggle('stop', on);
}
$('#listenBtn').addEventListener('click', () => {
  if (listener.active && listener.handlers.mode === 'copilot') { listener.stop(); return; }
  try {
    listener.start({
      mode: 'copilot',
      onFinal: (t) => { buffer = (buffer + ' ' + t).trim(); renderTranscript(); scheduleAutoAnswer(); },
      onInterim: (t) => { renderTranscript(t); if (t) clearTimeout(pauseTimer); else scheduleAutoAnswer(); },
      onStop: () => setListenBtn(false),
    });
    setListenBtn(true);
    setRecordBtn(false);
  } catch (e) { toast(e.message); }
});
$('#answerNowBtn').addEventListener('click', flush);
$('#clearBtn').addEventListener('click', () => { clearTimeout(pauseTimer); buffer = ''; recentTurns = []; renderTranscript(); });
$('#askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#askInput').value;
  $('#askInput').value = '';
  answerQuestion(q);
});

/* ---------- practice ---------- */
let practiceQ = '';
let asked = store.get('asked', []);
const Q_TYPES = ['behavioral', 'technical', 'situational', 'motivation / culture fit', 'role-specific deep dive', 'resume walk-through'];

function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = settings.lang || 'en-US';
  speechSynthesis.speak(u);
}

$('#newQBtn').addEventListener('click', async () => {
  const btn = $('#newQBtn');
  const el = $('#practiceQ');
  btn.disabled = true;
  el.classList.remove('muted');
  el.textContent = '…';
  $('#myAnswer').value = '';
  $('#feedback').innerHTML = '<p class="muted">Feedback appears here.</p>';
  const type = Q_TYPES[Math.floor(Math.random() * Q_TYPES.length)];
  const avoid = asked.slice(-20);
  try {
    practiceQ = (await gemini({
      system: `You are an experienced interviewer hiring for the role in the job description (or a role matching the resume if no job description is given). Ask ONE realistic interview question. Output only the question itself, with no preamble or quotes.${candidateContext()}`,
      contents: [{ role: 'user', parts: [{ text: `Question type: ${type}. Difficulty: ${$('#difficulty').value}.${avoid.length ? '\nDo not repeat or rephrase any of these:\n- ' + avoid.join('\n- ') : ''}` }] }],
      temperature: 1.0, maxTokens: 1024,
      onText: (t) => { el.textContent = t; },
    })).trim();
    asked.push(practiceQ); asked = asked.slice(-50); store.set('asked', asked);
    if (settings.speak) speak(practiceQ);
  } catch (e) {
    el.innerHTML = `<span class="error">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
});
$('#speakQBtn').addEventListener('click', () => speak(practiceQ));

function setRecordBtn(on) {
  const b = $('#recordBtn');
  b.textContent = on ? '⏹ Stop recording' : '🎙 Record answer';
  b.classList.toggle('stop', on);
}
$('#recordBtn').addEventListener('click', () => {
  if (listener.active && listener.handlers.mode === 'practice') { listener.stop(); return; }
  speechSynthesis?.cancel();
  const ta = $('#myAnswer');
  const base = ta.value.trim();
  let finals = base;
  try {
    listener.start({
      mode: 'practice',
      onFinal: (t) => { finals = (finals + ' ' + t).trim(); ta.value = finals; },
      onInterim: (t) => { ta.value = (finals + ' ' + t).trim(); },
      onStop: () => { setRecordBtn(false); ta.value = finals; },
    });
    setRecordBtn(true);
    setListenBtn(false);
  } catch (e) { toast(e.message); }
});

$('#feedbackBtn').addEventListener('click', async () => {
  if (listener.active) listener.stop();
  const answer = $('#myAnswer').value.trim();
  const out = $('#feedback');
  if (!practiceQ) { out.innerHTML = '<p class="error">Get a question first.</p>'; return; }
  if (!answer) { out.innerHTML = '<p class="error">Record or type an answer first.</p>'; return; }
  out.innerHTML = '<p class="muted">Reviewing…</p>';
  try {
    const fb = await gemini({
      system: `You are a candid, supportive interview coach. Evaluate the candidate's answer to the interview question. The answer is a speech transcript, so ignore transcription errors and filler words. Use exactly this format:
**Score: X/10**

**What worked**
- ...

**Improve**
- ...

**Stronger answer**
A concise first-person model answer grounded in the candidate's resume. Do not invent facts that are not in the resume.${candidateContext()}`,
      contents: [{ role: 'user', parts: [{ text: `Question: ${practiceQ}\n\nCandidate's answer: ${answer}` }] }],
      temperature: 0.5, maxTokens: 2048,
      onText: (t) => { out.innerHTML = md(t); },
    });
    addHistory({ q: practiceQ, a: `**My answer:** ${answer}\n\n${fb}`, mode: 'practice' });
  } catch (e) { out.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
});

/* ---------- settings actions ---------- */
$('#toggleKey').addEventListener('click', () => {
  const i = $('#apiKey');
  i.type = i.type === 'password' ? 'text' : 'password';
  $('#toggleKey').textContent = i.type === 'password' ? 'Show' : 'Hide';
});

$('#loadModelsBtn').addEventListener('click', async () => {
  const st = $('#settingsStatus');
  if (!apiKey()) { st.textContent = 'Enter your API key first.'; return; }
  st.textContent = 'Loading…';
  try {
    const res = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey() } });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error?.message || res.status);
    const names = (j.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/i.test(m.name))
      .map((m) => m.name.replace(/^models\//, ''));
    $('#modelList').innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
    st.textContent = `${names.length} models loaded. Tap the Model field to pick one.`;
  } catch (e) { st.innerHTML = `<span class="error">${esc(e.message)}</span>`; }
});

$('#testBtn').addEventListener('click', async () => {
  const st = $('#settingsStatus');
  st.textContent = 'Testing…';
  const t0 = performance.now();
  try {
    const r = await gemini({ contents: [{ role: 'user', parts: [{ text: 'Reply with just: OK' }] }], maxTokens: 512 });
    st.innerHTML = `<span class="okc">Works (${settings.model}, ${Math.round(performance.now() - t0)} ms): ${esc(r.trim())}</span>`;
  } catch (e) { st.innerHTML = `<span class="error">${esc(e.message)}</span>`; }
});

/* ---------- PWA ---------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
