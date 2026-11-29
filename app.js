'use strict';

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ic.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ic.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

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
  apiKey: '', model: 'gemini-3.1-flash-lite', resume: '', jd: '', vocab: '', style: 'bullets', extra: '',
  lang: 'en-US', speak: false, pauseMs: 1200, sens: 2.5,
};
const settings = Object.assign({}, DEFAULTS, store.get('settings', {}));
const saveSettings = () => store.set('settings', settings);

$$('[data-setting]').forEach((el) => {
  const k = el.dataset.setting;
  if (el.type === 'checkbox') el.checked = !!settings[k];
  else el.value = String(settings[k] ?? '');
  if (el.tagName === 'SELECT' && el.selectedIndex < 0) { el.value = String(DEFAULTS[k]); settings[k] = DEFAULTS[k]; }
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

/* ---------- Gemini ---------- */
const API = GeminiClient.API;
// Key from Settings wins; otherwise fall back to .env (only present when running dev.py locally).
const apiKey = () => (settings.apiKey || window.IC_ENV?.GEMINI_API_KEY || '').trim();
showTab(apiKey() ? 'interview' : 'settings');

/* One call through the hedged client (gemini.js). Resolves { text, model, ms, tries }. */
function ask({ system, contents, onText, signal, temperature = 0.7, maxTokens = 2048, hedgeMs }) {
  return GeminiClient.generate({
    key: apiKey(), model: (settings.model || DEFAULTS.model).trim().replace(/^models\//, ''),
    system, contents, onText, signal, temperature, maxTokens, ...(hedgeMs ? { hedgeMs } : {}),
  });
}
const metaText = (r) => `${(r.ms / 1000).toFixed(1)}s · ${r.model}${r.tries > 1 ? ` · ${r.tries} tries` : ''}`;
const audioPart = (clip) => ({ inlineData: { mimeType: clip.mimeType, data: clip.base64 } });

const LANGS = { 'en-US': 'English', 'en-IN': 'English with an Indian accent', 'en-GB': 'English with a British accent', 'hi-IN': 'Hindi or Hinglish (write Hindi words in Latin script)' };

function contextBlock() {
  let s = '';
  if (settings.vocab.trim()) s += `\n\n<vocabulary>\n${settings.vocab.trim()}\n</vocabulary>`;
  if (settings.resume.trim()) s += `\n\n<resume>\n${settings.resume.trim()}\n</resume>`;
  if (settings.jd.trim()) s += `\n\n<job_description>\n${settings.jd.trim()}\n</job_description>`;
  return s;
}

const STYLES = {
  bullets: 'Format: 3-5 short bullet points the candidate can glance at and say out loud. Lead with the direct answer. No preamble, no headings.',
  star: 'Format: a brief STAR story (**Situation**, **Task**, **Action**, **Result**), one or two lines each, drawn from the resume where possible.',
  script: 'Format: a natural, first-person spoken answer of 60-120 words. No bullets.',
};

function answerRules() {
  return `Answer rules: speak as the candidate in first person, grounded in their resume. Never invent employers, titles, degrees, or metrics that are not in the resume; if the resume lacks a relevant example, suggest what kind of example to use. For technical questions, be accurate and concrete.
${STYLES[settings.style] || STYLES.bullets}${settings.extra.trim() ? '\nExtra instructions: ' + settings.extra.trim() : ''}`;
}

function interviewSystem() {
  return `You are a live interview copilot. Each request has one audio clip: the latest utterance of an ongoing job interview, recorded by the candidate's phone. The interviewer is usually on a laptop speaker (quieter, more distant); the candidate is close to the phone. The interview is in ${LANGS[settings.lang] || 'English'}.
Use the conversation so far to tell who is speaking: questions and prompts come from the interviewer; answers about the candidate's own experience come from the candidate (often close to the suggested answer they were shown).

Reply in exactly this format:
SPEAKER: interviewer | candidate | none
TRANSCRIPT: <verbatim transcript on one line, filler words removed. Spell names and technical terms using the vocabulary, resume and job description. Use "none" for silence, noise or unintelligible audio.>
---
<Only if SPEAKER is interviewer and they asked a question or gave a prompt the candidate should respond to: the suggested answer. If this utterance continues the interviewer's previous unfinished question, answer the combined question. Otherwise write nothing after the --- line.>

${answerRules()}${contextBlock()}`;
}

function textSystem() {
  return `You help a job candidate answer interview questions. The input may be a rough transcript. Work out the actual question and answer it.
${answerRules()}${contextBlock()}`;
}

/* Split "SPEAKER: …\nTRANSCRIPT: …\n---\nanswer" (possibly still streaming). */
function parseTurn(t) {
  const sep = t.search(/^\s*---\s*$/m);
  const head = sep >= 0 ? t.slice(0, sep) : t;
  const answer = sep >= 0 ? t.slice(sep).replace(/^\s*---\s*\n?/, '').trim() : '';
  const speaker = (head.match(/SPEAKER:\s*(interviewer|candidate|none)/i) || [])[1]?.toLowerCase() || null;
  const trLine = head.match(/TRANSCRIPT:\s*(.*)/i);
  return { speaker, transcript: trLine ? trLine[1].trim() : '', transcriptDone: !!trLine && /TRANSCRIPT:.*\n/i.test(head), answer };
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

/* ---------- shared mic + screen wake lock ---------- */
const mic = new Recorder.Mic();
let micOwner = null; // 'interview' | 'practice' | null
function setMicPill(on) { const el = $('#micState'); el.textContent = on ? 'mic on' : 'mic off'; el.classList.toggle('on', on); }

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not critical */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && micOwner) keepAwake(true);
});

function micError(e) {
  if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'Microphone blocked. Allow mic access for this site in the browser settings.';
  if (e && e.name === 'NotFoundError') return 'No microphone found.';
  return 'Could not start the microphone: ' + (e?.message || e);
}

let meterRaf = 0;
function meterUpdater(el) {
  return (level, speech) => {
    if (meterRaf) return;
    meterRaf = requestAnimationFrame(() => {
      meterRaf = 0;
      el.firstElementChild.style.width = Math.round(level * 100) + '%';
      el.classList.toggle('speech', speech);
    });
  };
}
function resetMeter(el) { el.firstElementChild.style.width = '0'; el.classList.remove('speech'); }

/* ---------- interview mode ---------- */
const iv = { active: false, speaking: false, pending: 0, turns: [], seq: 0, current: 0, startedAt: 0 };

function setStatus() {
  const el = $('#ivStatus');
  if (!iv.active) el.innerHTML = iv.pending ? 'Finishing…' : 'Not listening';
  else if (iv.speaking) el.innerHTML = '<span class="live-dot"></span>Hearing speech';
  else if (iv.pending) el.innerHTML = '<span class="live-dot"></span>Transcribing…';
  else el.innerHTML = '<span class="live-dot"></span>Listening';
}

function conversationSoFar(beforeId) {
  const done = iv.turns.filter((t) => t.id < beforeId && t.text && (t.speaker === 'interviewer' || t.speaker === 'candidate')).slice(-14);
  if (!done.length) return 'Conversation so far: (the interview has just started)';
  const lines = done.map((t) => {
    let l = `${t.speaker === 'interviewer' ? 'Interviewer' : 'Candidate'}: ${t.text}`;
    if (t.answer) l += `\n  (suggested answer shown to the candidate: ${t.answer.replace(/\s+/g, ' ').slice(0, 300)})`;
    return l;
  });
  return 'Conversation so far:\n' + lines.join('\n');
}

function renderTimeline() {
  const shown = iv.turns.filter((t) => t.speaker !== 'none');
  $('#turnCount').textContent = shown.length ? `${shown.length} turns` : '';
  if (!shown.length) { $('#timeline').innerHTML = '<p class="muted">The conversation appears here, newest first.</p>'; return; }
  $('#timeline').innerHTML = shown.slice().reverse().map((t) => {
    const who = t.speaker === 'interviewer' ? '<b>Interviewer</b>' : t.speaker === 'candidate' ? 'You' : 'Listening…';
    const body = t.error ? `<span class="error">${esc(t.error)}</span>`
      : t.text ? esc(t.text) : '<span class="muted">transcribing…</span>';
    const action = t.text && !t.answer ? `<button class="link ghost" data-answer="${t.id}">Answer this</button>`
      : t.answer && t.id !== iv.current ? `<button class="link ghost" data-show="${t.id}">Show answer</button>` : '';
    return `<div class="turn ${t.speaker || ''}"><div class="who"><span>${who} · ${clock(t.t)}</span>${action}</div><div class="said">${body}</div></div>`;
  }).join('');
}

function showAnswer(turn) {
  iv.current = turn.id;
  $('#answerQ').textContent = turn.text || '…';
  $('#answerQ').classList.remove('muted');
  $('#answer').innerHTML = md(turn.answer);
  $('#answerMeta').textContent = turn.meta || '';
}

async function onUtterance(clip) {
  const turn = { id: ++iv.seq, t: Date.now(), speaker: null, text: '', answer: '', meta: '' };
  iv.turns.push(turn); iv.pending++;
  setStatus(); renderTimeline();
  try {
    const r = await ask({
      system: interviewSystem(), temperature: 0.3, hedgeMs: 3500,
      contents: [{ role: 'user', parts: [{ text: conversationSoFar(turn.id) + '\n\nThe audio clip is the latest utterance.' }, audioPart(clip)] }],
      onText: (t) => {
        const p = parseTurn(t);
        turn.speaker = p.speaker || turn.speaker;
        if (p.transcript) turn.text = p.transcript;
        if (turn.speaker === 'interviewer' && p.answer) {
          turn.answer = p.answer;
          if (turn.id >= iv.current) showAnswer(turn); // a newer question always takes over
        }
        renderTimeline();
      },
    });
    const p = parseTurn(r.text);
    turn.speaker = p.speaker || 'none';
    turn.text = p.transcript && !/^none\.?$/i.test(p.transcript) ? p.transcript : '';
    if (!turn.text) turn.speaker = 'none';
    turn.answer = turn.speaker === 'interviewer' ? p.answer : '';
    turn.meta = metaText(r);
    if (turn.answer && turn.id === iv.current) showAnswer(turn);
  } catch (e) {
    turn.error = e.message;
    turn.speaker = turn.speaker === 'none' ? null : turn.speaker;
  } finally {
    iv.pending--;
    setStatus(); renderTimeline();
  }
}

async function startInterview() {
  if (!apiKey()) { showTab('settings'); $('#settingsStatus').textContent = 'Add your Gemini API key first.'; return; }
  if (micOwner === 'practice') await stopRecording(false);
  try {
    await mic.start({
      mode: 'vad', pauseMs: settings.pauseMs || 1200, sensitivity: settings.sens || 2.5,
      onLevel: meterUpdater($('#meter')),
      onState: (s) => { iv.speaking = s === 'speech'; setStatus(); },
      onUtterance,
    });
  } catch (e) {
    $('#ivStatus').innerHTML = `<span class="error">${esc(micError(e))}</span>`;
    return;
  }
  micOwner = 'interview'; setMicPill(true);
  iv.active = true;
  if (!iv.startedAt) iv.startedAt = Date.now();
  $('#interviewBtn').textContent = '■ End interview';
  $('#interviewBtn').classList.add('stop');
  $('#cutBtn').disabled = false;
  keepAwake(true);
  setStatus();
}

async function endInterview() {
  iv.active = false; iv.speaking = false;
  micOwner = null; setMicPill(false);
  await mic.stop(); // flushes the utterance in progress, if any
  resetMeter($('#meter'));
  $('#interviewBtn').textContent = '▶ Start interview';
  $('#interviewBtn').classList.remove('stop');
  $('#cutBtn').disabled = true;
  keepAwake(false);
  setStatus();
  saveInterviewSoon();
}

/* Save once the last in-flight transcriptions have finished. */
function saveInterviewSoon() {
  if (iv.pending) { setTimeout(saveInterviewSoon, 500); return; }
  const turns = iv.turns.filter((t) => t.text && t.speaker !== 'none');
  if (!turns.length || iv.saved === iv.seq) return;
  iv.saved = iv.seq;
  const qs = turns.filter((t) => t.speaker === 'interviewer').length;
  const body = turns.map((t) => `**${t.speaker === 'interviewer' ? 'Interviewer' : 'You'}:** ${t.text}` + (t.answer ? `\n\n${t.answer}` : '')).join('\n\n');
  addHistory({ q: `Interview · ${qs} interviewer turns · started ${clock(iv.startedAt)}`, a: body, mode: 'interview' });
}

$('#interviewBtn').addEventListener('click', () => (iv.active ? endInterview() : startInterview()));
$('#cutBtn').addEventListener('click', () => mic.cut());
$('#ivClearBtn').addEventListener('click', () => {
  if (iv.active) saveInterviewSoon();
  iv.turns = []; iv.current = 0; iv.startedAt = iv.active ? Date.now() : 0; iv.saved = iv.seq;
  $('#answerQ').textContent = 'Questions and suggested answers appear here.';
  $('#answerQ').classList.add('muted');
  $('#answer').innerHTML = ''; $('#answerMeta').textContent = '';
  renderTimeline();
});
$('#timeline').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const turn = iv.turns.find((t) => t.id === Number(b.dataset.answer || b.dataset.show));
  if (!turn) return;
  if (b.dataset.show) { showAnswer(turn); renderTimeline(); return; }
  answerText(turn.text, turn);
});

/* Typed questions, and "Answer this" on a turn that was not treated as a question. */
let textAbort = null;
async function answerText(q, turn = null) {
  q = q.trim(); if (!q) return;
  textAbort?.abort();
  const ctrl = new AbortController(); textAbort = ctrl;
  const t = turn || { id: ++iv.seq, t: Date.now(), speaker: 'interviewer', text: q, answer: '', typed: true };
  if (!turn) iv.turns.push(t);
  t.speaker = 'interviewer';
  t.answer = '';
  showAnswer(t);
  $('#answer').innerHTML = '<p class="muted">Thinking…</p>';
  renderTimeline();
  try {
    const r = await ask({
      system: textSystem(), signal: ctrl.signal,
      contents: [{ role: 'user', parts: [{ text: `${conversationSoFar(t.id)}\n\nQuestion to answer now: ${q}` }] }],
      onText: (x) => { t.answer = x; if (iv.current === t.id) $('#answer').innerHTML = md(x); },
    });
    t.answer = r.text; t.meta = metaText(r);
    if (iv.current === t.id) showAnswer(t);
  } catch (e) {
    if (e.name !== 'AbortError') $('#answer').innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
  renderTimeline();
}
$('#askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#askInput').value;
  $('#askInput').value = '';
  answerText(q);
});

/* ---------- practice ---------- */
let practiceQ = '';
let asked = store.get('asked', []);
let recTimer = null; let recStart = 0;
const Q_TYPES = ['behavioral', 'technical', 'situational', 'motivation / culture fit', 'role-specific deep dive', 'resume walk-through'];

function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = settings.lang || 'en-US';
  speechSynthesis.speak(u);
}

$('#newQBtn').addEventListener('click', async () => {
  const btn = $('#newQBtn'); const el = $('#practiceQ');
  btn.disabled = true;
  el.classList.remove('muted'); el.textContent = '…';
  $('#myAnswer').value = '';
  $('#feedback').innerHTML = '<p class="muted">Stop recording and feedback appears here automatically.</p>';
  const type = Q_TYPES[Math.floor(Math.random() * Q_TYPES.length)];
  const avoid = asked.slice(-20);
  try {
    const r = await ask({
      system: `You are an experienced interviewer hiring for the role in the job description (or a role matching the resume if no job description is given). Ask ONE realistic interview question. Output only the question itself, with no preamble or quotes.${contextBlock()}`,
      contents: [{ role: 'user', parts: [{ text: `Question type: ${type}. Difficulty: ${$('#difficulty').value}.${avoid.length ? '\nDo not repeat or rephrase any of these:\n- ' + avoid.join('\n- ') : ''}` }] }],
      temperature: 1.0, maxTokens: 1024,
      onText: (t) => { el.textContent = t; },
    });
    practiceQ = r.text.trim();
    el.textContent = practiceQ;
    asked.push(practiceQ); asked = asked.slice(-50); store.set('asked', asked);
    if (settings.speak) speak(practiceQ);
  } catch (e) {
    el.innerHTML = `<span class="error">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
});
$('#speakQBtn').addEventListener('click', () => speak(practiceQ));

function setRecordBtn(on) {
  const b = $('#recordBtn');
  b.textContent = on ? '⏹ Stop and get feedback' : '🎙 Record answer';
  b.classList.toggle('stop', on);
}

async function startRecording() {
  if (!practiceQ) { $('#feedback').innerHTML = '<p class="error">Get a question first.</p>'; return; }
  if (micOwner === 'interview') { $('#feedback').innerHTML = '<p class="error">End the interview first; it is using the mic.</p>'; return; }
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  try {
    await mic.start({ mode: 'manual', onLevel: meterUpdater($('#pMeter')) });
  } catch (e) { $('#feedback').innerHTML = `<p class="error">${esc(micError(e))}</p>`; return; }
  micOwner = 'practice'; setMicPill(true);
  $('#myAnswer').value = '';
  recStart = Date.now();
  const tick = () => { const s = Math.floor((Date.now() - recStart) / 1000); $('#recInfo').innerHTML = `<span class="live-dot"></span>${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  tick(); recTimer = setInterval(tick, 500);
  setRecordBtn(true);
  keepAwake(true);
}

async function stopRecording(sendIt = true) {
  clearInterval(recTimer);
  $('#recInfo').textContent = '';
  setRecordBtn(false);
  micOwner = null; setMicPill(false);
  const clip = await mic.stop();
  resetMeter($('#pMeter'));
  keepAwake(false);
  if (sendIt && clip) getFeedback(clip);
}

$('#recordBtn').addEventListener('click', () => (micOwner === 'practice' ? stopRecording() : startRecording()));
$('#feedbackBtn').addEventListener('click', () => getFeedback(null));

function coachSystem(fromAudio) {
  return `You are a candid, supportive interview coach. Evaluate the candidate's answer to the interview question.${fromAudio ? ` The answer is an audio recording in ${LANGS[settings.lang] || 'English'}.` : ' The answer may be a rough transcript; ignore transcription errors.'}
Use exactly this format:
${fromAudio ? 'TRANSCRIPT: <verbatim transcript of the answer on one line, filler words kept so the candidate can see them>\n---\n' : ''}**Score: X/10**

**What worked**
- ...

**Improve**
- ...

**Stronger answer**
A concise first-person model answer grounded in the candidate's resume. Do not invent facts that are not in the resume.${contextBlock()}`;
}

async function getFeedback(clip) {
  const out = $('#feedback');
  const typed = $('#myAnswer').value.trim();
  if (!practiceQ) { out.innerHTML = '<p class="error">Get a question first.</p>'; return; }
  if (!clip && !typed) { out.innerHTML = '<p class="error">Record or type an answer first.</p>'; return; }
  out.innerHTML = `<p class="muted">${clip ? 'Transcribing and reviewing…' : 'Reviewing…'}</p>`;
  const parts = clip
    ? [{ text: `Question: ${practiceQ}\n\nThe audio clip is the candidate's spoken answer.` }, audioPart(clip)]
    : [{ text: `Question: ${practiceQ}\n\nCandidate's answer: ${typed}` }];
  const split = (t) => {
    if (!clip) return { transcript: typed, body: t };
    const p = parseTurn(t);
    return { transcript: p.transcript, body: p.answer };
  };
  try {
    const r = await ask({
      system: coachSystem(!!clip), contents: [{ role: 'user', parts }], temperature: 0.5, maxTokens: 2048, hedgeMs: clip ? 4000 : undefined,
      onText: (t) => {
        const s = split(t);
        if (clip && s.transcript) $('#myAnswer').value = s.transcript;
        if (s.body) out.innerHTML = md(s.body);
      },
    });
    const s = split(r.text);
    if (clip) $('#myAnswer').value = s.transcript;
    out.innerHTML = md(s.body) + `<p class="hint">${esc(metaText(r))}</p>`;
    addHistory({ q: practiceQ, a: `**My answer:** ${s.transcript}\n\n${s.body}`, mode: 'practice' });
  } catch (e) { out.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
}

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
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/i.test(m.name) && !/tts|image|robotics|computer-use|transcribe/i.test(m.name))
      .map((m) => m.name.replace(/^models\//, ''));
    $('#modelList').innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join('');
    st.textContent = `${names.length} models loaded. Tap the Model field to pick one.`;
  } catch (e) { st.innerHTML = `<span class="error">${esc(e.message)}</span>`; }
});

$('#testBtn').addEventListener('click', async () => {
  const st = $('#settingsStatus');
  st.textContent = 'Testing…';
  try {
    const r = await ask({ contents: [{ role: 'user', parts: [{ text: 'Reply with just: OK' }] }], maxTokens: 512 });
    st.innerHTML = `<span class="okc">Works: ${esc(r.text.trim())} · ${esc(metaText(r))}${r.model !== settings.model ? ' (fallback)' : ''}</span>`;
  } catch (e) { st.innerHTML = `<span class="error">${esc(e.message)}</span>`; }
});

/* ---------- PWA ---------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
