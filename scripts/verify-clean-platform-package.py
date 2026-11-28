"""Verify the local Windows package, including the bytes used by the installer."""

import hashlib
import json
import mmap
from pathlib import Path
import struct
import sys
import zipfile


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


output = Path(sys.argv[1]).resolve()
source = Path(__file__).resolve().parent.parent
payload = output / "DreamFlutter"
releases = output / "Velopack"
result_dir = output / "verification"
build = json.loads((payload / "build-info.json").read_text(encoding="utf-8"))
version = build["version"]
assert version.startswith("2.0.0-internal.clean.")
assert build["platform"] == "win32" and build["arch"] == "x64"
assert build["builtinModules"] == ["workbench", "butterfly"]
assert build["signed"] is False

pack_id = "DreamFlutterClean"
portable = f"{pack_id}-win-x64-Portable.zip"
full = f"{pack_id}-{version}-win-x64-full.nupkg"
setup = f"{pack_id}-win-x64-Setup.exe"
installer = "DreamFlutter-Installer.exe"
hashes = {name: sha256(releases / name) for name in (installer, portable, full, setup)}
demo_names = (
    "pomodoro", "research-dossier", "learning-assistant", "usage-dashboard",
    "experiment-compare", "window-shortcuts", "DreamFlutter-module-feed",
    "dsh-client-shortcuts", "dsh-session-stats",
)
obsolete = tuple(value.lower() for value in demo_names) + (".preview.2.json", ".preview.3.json")
assert not any(any(key in path.relative_to(payload).as_posix().lower() for key in obsolete)
               for path in payload.rglob("*") if path.is_file())
assert not (payload / "data").exists()
assert not (payload / "beta-edition.json").exists()

aot = payload / "app/data/app.so"
aot_bytes = aot.read_bytes()
assert aot_bytes.startswith(b"\x7fELF\x02\x01")
assert version.encode() in aot_bytes
for name in demo_names:
    assert name.encode("utf-8") not in aot_bytes and name.encode("utf-16-le") not in aot_bytes
for marker in ("模块管理", "工作台", "蝶君"):
    assert any(marker.encode(encoding) in aot_bytes for encoding in ("utf-8", "utf-16-le")), marker

runner = payload / "app/dreamflutter.exe"
runner_bytes = runner.read_bytes()
assert f'{version}+{build["build"]}'.encode("utf-16-le") in runner_bytes
assert runner_bytes.startswith(b"MZ")
pe_offset = struct.unpack_from("<I", runner_bytes, 0x3C)[0]
assert struct.unpack_from("<4sH", runner_bytes, pe_offset) == (b"PE\0\0", 0x8664)

for directory in ("core/src", "core/assets"):
    for path in (source / directory).rglob("*"):
        if path.is_file():
            other = payload / path.relative_to(source)
            assert sha256(other) == sha256(path), other
team_docs = ("docs/api/super-agent-team.md", "docs/design/super-agent-team-frontend.md")
development_docs = [path for path in team_docs if (source / path).is_file()]
development_docs += [path.relative_to(source) for path in (source / "docs/api/examples").glob("super-agent-team*.json")]
for relative in ("core/package.json", "docs/api/examples/clean-platform.json", *development_docs):
    assert sha256(source / relative) == sha256(payload / relative), relative
for path in (output / ".frozen-release").rglob("*"):
    if path.is_file():
        other = payload / "app" / path.relative_to(output / ".frozen-release")
        assert sha256(other) == sha256(path), other

payload_hashes = {
    path.relative_to(payload).as_posix(): sha256(path)
    for path in payload.rglob("*") if path.is_file() and path.suffix.lower() != ".pdb"
}
archives = {}
for name, prefix in ((portable, "current/"), (full, "lib/app/")):
    with zipfile.ZipFile(releases / name) as bundle:
        names = [item.filename for item in bundle.infolist()]
        assert len(names) == len(set(names)), name
        members = {value for value in names if not value.endswith("/")}
        if name == portable:
            assert {".portable", f"{pack_id}.exe", "Update.exe"} <= members
        assert not any(value.startswith(("data/", prefix + "data/")) for value in members)
        assert not any(any(value in name.lower() for value in obsolete) for name in members)
        for filename, digest in payload_hashes.items():
            with bundle.open(prefix + filename) as stream:
                assert hashlib.file_digest(stream, "sha256").hexdigest() == digest, (name, filename)
        extra = members - {prefix + value for value in payload_hashes}
        for filename in extra:
            with bundle.open(filename) as stream:
                hashlib.file_digest(stream, "sha256")
        archives[name] = {"payloadMatchedFiles": len(payload_hashes), "zipMembers": len(names), "crcPassed": True}

catalog = json.loads((releases / "releases.win-x64.json").read_text(encoding="utf-8"))
asset, = catalog["Assets"]
assert asset["Version"] == version
assert asset["FileName"] == full and asset["Size"] == (releases / full).stat().st_size
assert asset["SHA256"].lower() == hashes[full]

with (releases / installer).open("rb") as installer_file, (releases / setup).open("rb") as setup_file, \
     (releases / full).open("rb") as full_file, \
     mmap.mmap(installer_file.fileno(), 0, access=mmap.ACCESS_READ) as installer_map, \
     mmap.mmap(setup_file.fileno(), 0, access=mmap.ACCESS_READ) as setup_map, \
     mmap.mmap(full_file.fileno(), 0, access=mmap.ACCESS_READ) as full_map:
    setup_size, magic = struct.unpack("<Q8s", installer_map[-16:])
    assert magic == b"DFSETUP1" and setup_size == len(setup_map)
    setup_offset = len(installer_map) - 16 - setup_size
    assert setup_offset > 0
    with memoryview(installer_map)[setup_offset:-16] as embedded:
        assert hashlib.sha256(embedded).hexdigest() == hashes[setup]
    offset = setup_map.find(full_map[:128])
    assert offset >= 0 and offset + len(full_map) <= len(setup_map)
    with memoryview(setup_map)[offset:offset + len(full_map)] as embedded:
        assert hashlib.sha256(embedded).hexdigest() == hashes[full]

(releases / "SHA256SUMS").write_text(
    "".join(f"{digest}  {name}\n" for name, digest in hashes.items()),
    encoding="utf-8", newline="\n",
)
report = {
    "version": version,
    "build": build["build"],
    "packId": pack_id,
    "archives": archives,
    "aotSha256": sha256(aot),
    "installerPayloadMatchesArchives": True,
    "obsoletePayloadChecked": list(demo_names),
    "releaseSizeBytes": {name: (releases / name).stat().st_size for name in hashes},
    "sha256": hashes,
}
(result_dir / "payload-check.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(json.dumps(report, indent=2))
