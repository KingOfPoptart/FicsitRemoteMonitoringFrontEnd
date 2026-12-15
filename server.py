"""FICSIT Monitor launcher, for copies that were set up to start with `python server.py`.

The monitor is a Go program now: ficsit-monitor.exe on Windows, ficsit-monitor elsewhere. Python isn't needed for it;
run that program directly. This file is only here for copies of the Python version: their updater installs the Go
version and then restarts `python server.py`, which lands here. It starts the program with the same options:

  python server.py [--port 8090] [--host 127.0.0.1] [--frm http://localhost:8080] [...]

If the program isn't in this folder yet, it's downloaded from the GitHub release that matches this folder's VERSION
(a git checkout builds it with Go instead, when Go is installed). Once the program runs, it changes Windows shortcuts that
start this file to start the program, and deletes this file from downloaded copies (git checkouts keep it).
"""
import io
import json
import os
import pathlib
import platform
import re
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
REPO = os.environ.get("FICSIT_UPDATE_REPO", "KingOfPoptart/FicsitRemoteMonitoringFrontEnd")
API = os.environ.get("FICSIT_UPDATE_API", "https://api.github.com").rstrip("/")
EXE = ROOT / ("ficsit-monitor.exe" if os.name == "nt" else "ficsit-monitor")
GOOS = "windows" if os.name == "nt" else "darwin" if sys.platform == "darwin" else "linux"
GOARCH = {"amd64": "amd64", "x86_64": "amd64", "arm64": "arm64", "aarch64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
ASSET = f"ficsit-monitor-{GOOS}-{GOARCH}.zip"


def say(msg):
    print(f"[launcher] {msg}", flush=True)


def _roots_only():
    """Windows: trust only the Windows root store (Python's default also trusts the intermediate store, where a
    cross-signed root can make the chain to GitHub fail with "unable to get issuer certificate")."""
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    n = 0
    for der, enc, trust in ssl.enum_certificates("ROOT"):
        if enc == "x509_asn" and (trust is True or "1.3.6.1.5.5.7.3.1" in trust):
            try:
                ctx.load_verify_locations(cadata=der)
                n += 1
            except ssl.SSLError:
                pass
    return ctx if n else None


def urlopen(url, timeout, accept="application/vnd.github+json"):
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": "FICSIT-Monitor"})
    if os.name == "nt" and url.startswith("https:"):
        try:
            ctx = _roots_only()
        except Exception:
            ctx = None
        if ctx:
            try:
                return urllib.request.urlopen(req, timeout=timeout, context=ctx)
            except urllib.error.URLError as e:
                if not isinstance(e.reason, ssl.SSLCertVerificationError):
                    raise
    return urllib.request.urlopen(req, timeout=timeout)


def api(path):
    with urlopen(API + path, 15) as r:
        return json.load(r)


def download():
    """The program from the release download matching this folder's VERSION."""
    try:
        sha = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
    except OSError:
        sha = ""
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise RuntimeError("this folder has no VERSION, so it can't tell which release to download")
    tags = [t["name"] for t in api(f"/repos/{REPO}/tags?per_page=100") if t["commit"]["sha"] == sha]
    if not tags:
        raise RuntimeError(f"no release tag on GitHub for commit {sha[:7]}")
    url = None
    for attempt in range(5):   # a release's downloads are built a minute or two after it's published
        for r in api(f"/repos/{REPO}/releases?per_page=30"):
            if r.get("tag_name") in tags:
                url = next((a["browser_download_url"] for a in r.get("assets") or [] if a.get("name") == ASSET), None)
        if url:
            break
        say(f"waiting for the {ASSET} download of {tags[0]} to be on GitHub")
        time.sleep(3)
    if not url:
        raise RuntimeError(f"the {tags[0]} release has no {ASSET} download")
    say(f"downloading {ASSET} ({tags[0]})")
    with urlopen(url, 120, accept="application/octet-stream") as r:
        data = r.read()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = [n for n in z.namelist() if n.count("/") == 1 and not n.endswith("/")]
        version = next((n for n in names if n.endswith("/VERSION")), None)
        exe = next((n for n in names if n.endswith("/" + EXE.name)), None)
        if not exe or not version or z.read(version).decode("utf-8", "replace").strip() != sha:
            raise RuntimeError(f"the {ASSET} download isn't the release it should be")
        tmp = EXE.with_name(EXE.name + ".update-tmp")
        tmp.write_bytes(z.read(exe))
    tmp.chmod(0o755)
    os.replace(tmp, EXE)


def build():
    """A git checkout: build the program with Go (quick when nothing changed)."""
    go = shutil.which("go")
    if not go:
        raise RuntimeError("Go isn't installed (https://go.dev/dl/), so this git checkout can't build the monitor")
    r = subprocess.run([go, "build", "-o", str(EXE), "."], cwd=str(ROOT))
    if r.returncode:
        raise RuntimeError("go build failed")


def main():
    git = (ROOT / ".git").exists()
    try:
        if git and (shutil.which("go") or not EXE.exists()):
            build()
        elif not EXE.exists():
            download()
    except Exception as e:
        say(f"can't get the monitor program: {e}")
        if not EXE.exists():
            say(f"download the latest release for your system from https://github.com/{REPO}/releases and run {EXE.name}")
            sys.exit(1)
    p = subprocess.Popen([str(EXE), *sys.argv[1:]], cwd=os.getcwd())
    while True:
        try:
            sys.exit(p.wait())
        except KeyboardInterrupt:
            continue   # the monitor gets Ctrl+C too, and saves its history before it exits


if __name__ == "__main__":
    main()
