# Interview Copilot

A free, installable web app (PWA) for interview practice and live answer suggestions, powered by the Gemini API free tier.

- **Interview**: tap Start once. The app listens for the whole interview, cuts the audio into turns at each pause, and sends each turn to Gemini. Gemini transcribes it, decides whether the interviewer or you were speaking, and suggests an answer for the interviewer's questions. A single request does all of this, in about 2-3 s.
- **Practice**: the AI asks role-specific questions. You answer out loud, and when you stop it transcribes the answer, scores it and suggests a stronger one.
- **History**: interviews and practice answers are saved on the device.

**Transcription accuracy:** speech is transcribed by Gemini from the raw audio, not the browser's speech recognizer. It uses your resume, the job description and the **Vocabulary** setting to spell names and technical terms. Add company names, product names and your interviewer's name to Vocabulary.

No backend. Your API key, resume and history stay in your browser's localStorage.

## Setup
1. Get a free API key at https://aistudio.google.com/apikey
2. Open the app → Settings → paste the key → **Test key**.
3. Paste your resume and the job description.

## Deploy to GitHub Pages
```bash
git remote add origin https://github.com/<you>/interview-copilot.git
git push -u origin main
```
Then go to repo **Settings → Pages → Deploy from branch → main / (root)**. The app is served at `https://<you>.github.io/interview-copilot/`.

On Android Chrome, open that URL, then use **⋮ → Add to Home screen / Install app**.

## Lock down your key (recommended)
In Google Cloud Console → APIs & Services → Credentials → your key → **Application restrictions: Websites**, add `https://<you>.github.io/*`. Then a leaked key won't work from other sites.

## Run locally
```bash
python3 dev.py   # then open http://localhost:8123 (reads GEMINI_API_KEY from .env)
```
The mic needs HTTPS or localhost.

## Notes
- Audio clips of the interview are sent to Google's Gemini API.
- Put the phone near the laptop speaker. If quiet interviewers get missed, set **Mic pickup** to High; if background noise triggers turns, set it to Low.
- Data you send on the Gemini free tier may be used by Google to improve its products.
- Default model: `gemini-3.1-flash-lite`, the fastest; thinking is kept low so answers come back quickly. For better answers on hard questions try `gemini-3-flash-preview`. Use **Load list** in Settings to see what your key supports.
