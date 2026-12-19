"""Only install on a disposable worker without credentials. Requires Python 3.12+."""
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import sys
import tarfile
import tempfile

target, *command = sys.argv[1:]
expected = {"macos": "Darwin", "windows": "Windows", "ios": "Darwin"}
if not command or target not in {*expected, "android"}:
    sys.exit(2)
if target in expected and platform.system() != expected[target]:
    sys.exit(2)
with tempfile.TemporaryDirectory() as work:
    source = Path(work, "source")
    source.mkdir()
    archive = Path(work, "source.tar.gz")
    archive.write_bytes(sys.stdin.buffer.read())
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            if not member.isfile():
                sys.exit(2)
            tar.extract(member, source, filter="data")
    result = subprocess.run(command, cwd=source, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=900, check=False)
print(json.dumps({"platform": target, "archiveDigest": digest, "exitCode": result.returncode}))
