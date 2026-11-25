"""Development stand-in for an AirGradient ONE: serves GET /measures/current on localhost.

    python3 collector/scripts/fake_sensor.py [port]
"""

import json
import random
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/measures/current":
            self.send_error(404)
            return
        body = json.dumps({
            "wifi": -51, "serialno": "fake00000001", "rco2": random.randint(450, 900),
            "pm01": 2, "pm02": random.randint(3, 9), "pm10": 7, "pm003Count": 400,
            "atmp": 22.4, "atmpCompensated": 21.9, "rhum": 44, "rhumCompensated": 47,
            "tvocIndex": 98, "tvocRaw": 31000, "noxIndex": 1, "noxRaw": 16000, "boot": 12, "bootCount": 12,
            "ledMode": "co2", "firmware": "3.3.9", "model": "I-9PSL",
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8790
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
