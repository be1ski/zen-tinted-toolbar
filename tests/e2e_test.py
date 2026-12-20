"""Checks without Zen, of the harness's own logic and of release.sh: python3 -I tests/e2e_test.py (needs zip, jq and
openssl)."""
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from e2e import REPO, XPI_FILES, matches  # noqa: E402

# Colours inside lists and dicts keep the tolerance; bfcache_forced's 0 stays exact.
assert matches([[51, 102, 204]], [[52, 102, 204]])
assert matches({"c": [[51, 102, 204], [204, 51, 51]]}, {"c": [[53, 102, 204], [204, 50, 51]]})
assert not matches([[51, 102, 204]], [[54, 102, 204]])
assert not matches([52, 102, 204], [51, 102, 204], 0)
assert not matches([[51, 102, 204]], [[51, 102, 204], [51, 102, 204]])
# A bool is not a number.
assert not matches(True, 1) and not matches(False, 0) and not matches(1, True) and not matches({"x": True}, {"x": 1})
assert not matches(">=900", True)
assert matches(["a", "b"], ["a", "b"]) and not matches(["a", "b"], ["b", "a"])
# A range includes both ends.
assert matches("200..900", 200) and matches("200..900", 900) and not matches("200..900", 199) and not matches("200..900", 901)
assert not matches("200..900", True) and not matches("200..900", "500")

# release.sh: a tag other than v + the manifest's version, or another repository than the update_url's, makes
# nothing; the right ones make the archive and the update manifest that points at it.
manifest = json.loads((REPO / "src" / "manifest.json").read_text())
tag, repo = f"v{manifest['version']}", "be1ski/zen-tinted-toolbar"


def release(tag, repo, out):
    env = {**os.environ, "GITHUB_REPOSITORY": repo}
    return subprocess.run([str(REPO / "release.sh"), tag, str(out)], env=env, capture_output=True, text=True)


with tempfile.TemporaryDirectory() as tmp:
    for bad_tag, bad_repo in [(tag + ".1", repo), (tag, "someone/fork")]:
        done = release(bad_tag, bad_repo, pathlib.Path(tmp, "bad"))
        assert done.returncode == 2 and not pathlib.Path(tmp, "bad").exists(), done
    out = pathlib.Path(tmp, "out")
    done = release(tag, repo, out)
    assert done.returncode == 0, done
    xpi = out / "zen-tinted-toolbar.xpi"
    with zipfile.ZipFile(xpi) as archive:
        assert sorted(archive.namelist()) == XPI_FILES
    update = json.loads((out / "updates.json").read_text())
    assert update == {"addons": {manifest["browser_specific_settings"]["gecko"]["id"]: {"updates": [{
        "version": manifest["version"],
        "update_link": f"https://github.com/{repo}/releases/download/{tag}/zen-tinted-toolbar.xpi",
        "update_hash": "sha256:" + hashlib.sha256(xpi.read_bytes()).hexdigest(),
    }]}}}, update
print("ok")
