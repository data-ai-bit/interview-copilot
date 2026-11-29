# Interview Copilot

A free, installable web app (PWA) for interview practice and live answer suggestions, powered by the Gemini API free tier.

- **Copilot**: listens through the mic, detects the interviewer's question after a pause, and streams a suggested answer grounded in your resume.
- **Practice**: the AI asks role-specific questions, you answer by voice, and it scores your answer and suggests a stronger one.
- **History**: every Q&A is saved on the device.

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
python3 -m http.server 8000   # then open http://localhost:8000
```
The mic needs HTTPS or localhost.

## Notes
- Speech recognition works best in Chrome (Android or desktop). It uses Google's speech service, so audio goes to Google.
- Data you send on the Gemini free tier may be used by Google to improve its products.
- Default model: `gemini-3.1-flash-lite`, the fastest; thinking is kept low so answers come back quickly. For better answers on hard questions try `gemini-3-flash-preview`. Use **Load list** in Settings to see what your key supports.
