#!/usr/bin/env python3
"""Minimal local relying-party HTTP server for Android passkey e2e tests."""

import argparse
import functools
import http.server
import os
import sys


class PasskeyE2EHandler(http.server.SimpleHTTPRequestHandler):
    result_log = None

    def do_POST(self):
        if self.path != '/result':
            self.send_error(404)
            return
        length = int(self.headers.get('Content-Length', '0'))
        body = self.rfile.read(length).decode('utf-8', errors='replace')
        line = f'[passkey-rp] RESULT: {body}'
        print(line, flush=True)
        if self.result_log:
            with open(self.result_log, 'a', encoding='utf-8') as f:
                f.write(body + '\n')
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt, *args):
        print(f'[passkey-rp] {self.address_string()} - {fmt % args}', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8080)
    parser.add_argument('--directory', default=os.path.dirname(os.path.abspath(__file__)))
    parser.add_argument('--result-log', default=None)
    args = parser.parse_args()

    handler_cls = type(
        'ConfiguredPasskeyE2EHandler',
        (PasskeyE2EHandler,),
        {'result_log': args.result_log},
    )
    handler = functools.partial(handler_cls, directory=args.directory)
    server = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    print(f'[passkey-rp] Serving {args.directory} on http://{args.host}:{args.port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    sys.exit(main())
