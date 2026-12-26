"""Bench for reaching the API through an ssh forward. Real TLS servers on loopback and a fake ssh on PATH.
Run: python3 deploy/cloud-node/test_node_pool_api_via.py

@covers POOL-08
"""
import importlib.machinery, importlib.util, os, shutil, socket, ssl, subprocess, sys, tempfile, threading, unittest
import urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ["NODE_POOL_LOG"] = "/tmp/node-pool-test.log"
loader = importlib.machinery.SourceFileLoader("node_pool_via", os.path.join(HERE, "node-pool"))
np = importlib.util.module_from_spec(importlib.util.spec_from_loader("node_pool_via", loader))
loader.exec_module(np)

# A forwarder that records its arguments and pipes the -L port to FAKE_SSH_TARGET
FAKE_SSH = """#!{python}
import os, socket, sys, threading
open(os.environ["FAKE_SSH_LOG"], "a").write(" ".join(sys.argv[1:]) + "\\n")
local = int(sys.argv[sys.argv.index("-L") + 1].split(":")[1])
s = socket.socket(); s.bind(("127.0.0.1", local)); s.listen()
def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d: break
            b.sendall(d)
    except OSError: pass
    try: b.shutdown(socket.SHUT_WR)
    except OSError: pass
while True:
    c, _ = s.accept()
    t = socket.create_connection(("127.0.0.1", int(os.environ["FAKE_SSH_TARGET"])))
    for a, b in ((c, t), (t, c)):
        threading.Thread(target=pipe, args=(a, b), daemon=True).start()
"""


class Server:
    """TLS server that counts the requests it receives; `answer=False` drops the connection after reading."""
    def __init__(self, cert, key, answer=True):
        self.requests, self.answer = 0, answer
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen()
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self.serve, args=(ctx,), daemon=True).start()

    def serve(self, ctx):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            try:
                with ctx.wrap_socket(c, server_side=True) as t:
                    if t.recv(65536):
                        self.requests += 1
                        if self.answer:
                            t.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            except OSError:
                pass


def closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def certificate(folder, name):
    cert, key = os.path.join(folder, name + ".pem"), os.path.join(folder, name + ".key")
    conf = os.path.join(folder, name + ".cnf")
    with open(conf, "w") as f:
        f.write(f"[req]\ndistinguished_name=d\nx509_extensions=e\nprompt=no\n[d]\nCN={name}\n"
                f"[e]\nsubjectAltName=DNS:{name}\nbasicConstraints=critical,CA:TRUE\n")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", conf,
                    "-keyout", key, "-out", cert], check=True, capture_output=True)
    return cert, key


class ApiVia(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.good, cls.other = certificate(cls.dir, "localhost"), certificate(cls.dir, "other.invalid")
        with open(os.path.join(cls.dir, "ssh"), "w") as f:
            f.write(FAKE_SSH.format(python=sys.executable))
        os.chmod(os.path.join(cls.dir, "ssh"), 0o755)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir)

    def setUp(self):
        self.log = os.path.join(self.dir, "ssh.log")
        if os.path.exists(self.log):
            os.remove(self.log)
        self.env = dict(os.environ)
        os.environ["PATH"] = self.dir + os.pathsep + os.environ["PATH"]
        os.environ["FAKE_SSH_LOG"] = self.log
        np.API_VIA = "some-host"
        np._API_TLS = ssl.create_default_context(cafile=self.good[0])
        np._API_TLS.load_verify_locations(self.other[0])

    def tearDown(self):
        np.close_forward()
        os.environ.clear()
        os.environ.update(self.env)

    def server(self, cert=None, answer=True):
        s = Server(*(cert or self.good), answer=answer)
        self.addCleanup(s.sock.close)
        os.environ["FAKE_SSH_TARGET"] = str(s.port)
        return s

    def post(self, port):
        req = urllib.request.Request(f"https://localhost:{port}/v1/servers", method="POST", data=b"{}")
        with np.api_open(req, timeout=10) as r:
            return r.read()

    def forwards(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return f.read().splitlines()

    def test_direct_connection_starts_no_ssh(self):
        s = self.server()
        self.assertEqual(self.post(s.port), b"{}")
        self.assertEqual((s.requests, self.forwards()), (1, []))

    def test_dead_direct_connection_goes_through_one_forward_then_closes_it(self):
        s, dead = self.server(), closed_port()
        self.assertEqual(self.post(dead), b"{}")
        self.assertEqual(self.post(dead), b"{}")
        self.assertEqual(s.requests, 2)
        self.assertEqual(len(self.forwards()), 1)
        for opt in ("BatchMode=yes", "ExitOnForwardFailure=yes", f":localhost:{dead} some-host"):
            self.assertIn(opt, self.forwards()[0])
        proc = np._FORWARD["proc"]
        np.close_forward()
        self.assertIsNotNone(proc.poll())

    def test_error_after_the_request_is_sent_is_not_retried(self):
        s = self.server(answer=False)
        with self.assertRaises((urllib.error.URLError, OSError, np.http.client.HTTPException)):
            self.post(s.port)
        self.assertEqual((s.requests, self.forwards()), (1, []))

    def test_error_after_sending_through_the_forward_is_not_retried(self):
        s = self.server(answer=False)
        with self.assertRaises((urllib.error.URLError, OSError, np.http.client.HTTPException)):
            self.post(closed_port())
        self.assertEqual((s.requests, len(self.forwards())), (1, 1))

    def test_wrong_certificate_is_refused_on_both_routes(self):
        s = self.server(cert=self.other)
        for port in (s.port, closed_port()):
            with self.assertRaises(urllib.error.URLError) as e:
                self.post(port)
            self.assertIsInstance(e.exception.reason, ssl.SSLCertVerificationError)
        self.assertEqual(s.requests, 0)


if __name__ == "__main__":
    unittest.main()
