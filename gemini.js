'use strict';
/*
 * Gemini client with hedging, written for the free tier's behaviour:
 * most requests stream their first words in ~1.5s, but some hang for 45-60s or
 * return 503 "high demand". So:
 *   - if no words arrive within `hedgeMs` (2s; normal first words take ~1.2s), the same request goes to the next model too,
 *     and whichever streams first wins (the loser is cancelled);
 *   - an attempt with no words after `stallMs` is abandoned;
 *   - 429 / 503 / 404 / network errors move straight on to the next model;
 *   - a bad key fails immediately instead of trying every model.
 * No DOM here, so it can be tested in Node.
 */
(function (root) {
  const API = 'https://generativelanguage.googleapis.com/v1beta';
  const FALLBACKS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'];
  const noThinkingCfg = new Set(); // models that rejected our thinking setting

  function thinkingFor(model) {
    if (noThinkingCfg.has(model)) return null;
    if (/lite/.test(model) && /gemini-(3|4)|latest/.test(model)) return { thinkingLevel: 'MINIMAL' };
    if (/gemini-(3|4)|latest/.test(model)) return { thinkingLevel: 'LOW' };
    if (/2\.5-flash/.test(model)) return { thinkingBudget: 0 };
    return null;
  }

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  // Errors that will be the same whichever model we try.
  const isFatal = (e) => e instanceof ApiError && (e.status === 401 || e.status === 403 || (e.status === 400 && /api key/i.test(e.message)));

  async function streamOnce({ key, model, system, contents, temperature, maxTokens, signal, onText, idleMs, fetchImpl }) {
    const gc = { temperature, maxOutputTokens: maxTokens };
    const thinking = thinkingFor(model);
    if (thinking) gc.thinkingConfig = thinking;
    const body = { contents, generationConfig: gc };
    if (system) body.systemInstruction = { parts: [{ text: system }] };

    const res = await fetchImpl(`${API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).error?.message || ''; } catch { /* ignore */ }
      if (res.status === 400 && thinking && /thinking/i.test(msg)) {
        noThinkingCfg.add(model); // retry this model without a thinking setting
        return streamOnce({ key, model, system, contents, temperature, maxTokens, signal, onText, idleMs, fetchImpl });
      }
      throw new ApiError(res.status, `${model}: ${res.status} ${msg}`.trim());
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = ''; let full = '';
    for (;;) {
      let idle;
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, rej) => { idle = setTimeout(() => rej(new Error(`${model}: stream stalled`)), idleMs); }),
      ]).finally(() => clearTimeout(idle));
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        let j;
        try { j = JSON.parse(line.slice(5)); } catch { continue; }
        if (j.promptFeedback?.blockReason) throw new ApiError(400, 'Blocked by Gemini: ' + j.promptFeedback.blockReason);
        for (const p of j.candidates?.[0]?.content?.parts || []) {
          if (p.text && !p.thought) { full += p.text; onText(full); }
        }
      }
    }
    return full;
  }

  /*
   * Resolves { text, model, ms, tries }. onText(fullTextSoFar, model) only fires for the winner.
   */
  function generate({
    key, model, system, contents, temperature = 0.7, maxTokens = 2048, onText, signal,
    hedgeMs = 2000, stallMs = 12000, idleMs = 10000, maxParallel = 2, fetchImpl = root.fetch.bind(root),
  }) {
    const chain = [model, ...FALLBACKS.filter((m) => m !== model)];
    chain.push(model); // one last retry of the chosen model
    const t0 = Date.now();

    return new Promise((resolve, reject) => {
      if (!key) { reject(new Error('Add your Gemini API key in Settings.')); return; }
      const live = new Set();
      let winner = null; let done = false; let lastErr = null; let hedgeTimer = null; let tries = 0;

      const finish = (ok, value) => {
        if (done) return;
        done = true;
        clearTimeout(hedgeTimer);
        for (const a of live) if (a !== winner) a.ctrl.abort();
        ok ? resolve(value) : reject(value);
      };

      const launch = () => {
        if (done || winner || live.size >= maxParallel) return;
        const m = chain.shift();
        if (!m) {
          if (live.size === 0) finish(false, lastErr || new Error('No Gemini model answered.'));
          return;
        }
        tries++;
        const a = { model: m, ctrl: new AbortController() };
        live.add(a);
        clearTimeout(hedgeTimer);
        hedgeTimer = setTimeout(launch, hedgeMs);
        const stall = setTimeout(() => a.ctrl.abort(), stallMs);

        streamOnce({
          key, model: m, system, contents, temperature, maxTokens, idleMs, fetchImpl, signal: a.ctrl.signal,
          onText: (t) => {
            if (done) return;
            if (!winner) {
              winner = a;
              clearTimeout(hedgeTimer);
              clearTimeout(stall);
              for (const b of live) if (b !== a) b.ctrl.abort();
            }
            if (winner === a) onText?.(t, m);
          },
        }).then((text) => {
          clearTimeout(stall);
          live.delete(a);
          if (winner === a) finish(true, { text, model: m, ms: Date.now() - t0, tries });
          else if (!winner && !done) { lastErr = new Error(`${m}: empty answer`); launch(); }
        }).catch((err) => {
          clearTimeout(stall);
          live.delete(a);
          if (done) return;
          if (winner === a) { finish(false, err); return; }
          if (winner) return; // a cancelled loser
          if (err.name !== 'AbortError') lastErr = err;
          else lastErr = lastErr || new Error(`${m}: no response in ${stallMs / 1000}s`);
          if (isFatal(err)) { finish(false, err); return; }
          launch();
        });
      };

      if (signal) {
        if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        signal.addEventListener('abort', () => {
          for (const a of live) a.ctrl.abort();
          finish(false, new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      }
      launch();
    });
  }

  root.GeminiClient = { generate, FALLBACKS, API };
  if (typeof module !== 'undefined') module.exports = root.GeminiClient;
})(typeof window !== 'undefined' ? window : globalThis);
