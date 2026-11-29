"""Local dev server: serves the app and exposes the key from .env as /env.js.

Usage:  python3 dev.py   then open http://localhost:8123
Listens on 127.0.0.1 only, so the key is never served to your network.
"""
import http.server, json, os, pathlib

ROOT = pathlib.Path(__file__).resolve().parent
PORT = int(os.environ.get('PORT', '8123'))

def read_env():
    env = {}
    f = ROOT / '.env'
    if f.exists():
        for line in f.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env

class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def do_GET(self):
        if self.path.split('?')[0] == '/env.js':
            body = ('window.IC_ENV = ' + json.dumps(read_env()) + ';\n').encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/javascript')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

if __name__ == '__main__':
    print(f'Interview Copilot on http://localhost:{PORT}  (key from .env:', 'set' if read_env().get('GEMINI_API_KEY') else 'EMPTY', ')')
    http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
