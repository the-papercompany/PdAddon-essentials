#!/usr/bin/env python3
"""PdAddon-essentials 단일 애드온 패키징 및 검증 스크립트."""

import argparse
import hashlib
import json
import re
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ADDONS_ROOT = ROOT / "addons"
DIST_DIR = ROOT / "dist"

ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,31}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
OFFICIAL_AUTHORS = ("페이퍼컴퍼니", "PaperCompany")
SKIP_PARTS = {"__pycache__", ".git", ".github", "tests", "dist", "build", ".vscode", ".idea"}
SKIP_FILES = {".DS_Store", "Thumbs.db"}
DANGEROUS_EXT = {".exe", ".bat", ".cmd", ".sh", ".ps1", ".vbs", ".dll", ".so", ".dylib", ".bin", ".com", ".scr", ".pif"}


def extract_changelog_section(changelog_path: Path, version: str) -> str:
    if not changelog_path.is_file():
        return ""
    text = changelog_path.read_text(encoding="utf-8")
    pattern = re.compile(rf"^##\s*\[?v?{re.escape(version)}\]?.*$", re.M)
    m = pattern.search(text)
    if not m:
        return ""
    start = m.start()
    after_head = m.end()
    next_h = re.search(r"^##\s+", text[after_head:], re.M)
    body = text[start : after_head + next_h.start()] if next_h else text[start:]
    return body.strip()


def package_addon(addon_id: str, expected_version: str = "") -> Path:
    if not ID_RE.match(addon_id):
        raise ValueError(f"잘못된 애드온 ID: {addon_id!r}")
    addon_dir = ADDONS_ROOT / addon_id
    manifest_path = addon_dir / "addon.json"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"addon.json을 찾을 수 없습니다: {manifest_path}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("id") != addon_id:
        raise ValueError(f"addon.json의 id({manifest.get('id')!r})가 폴더명({addon_id!r})과 다릅니다.")

    version = str(manifest.get("version") or "").strip()
    if not SEMVER_RE.match(version):
        raise ValueError(f"잘못된 버전 형식: {version!r}")
    if expected_version and version != expected_version:
        raise ValueError(f"태그 버전({expected_version})과 addon.json 버전({version})이 일치하지 않습니다.")

    author = str(manifest.get("author") or "").strip()
    if author not in OFFICIAL_AUTHORS:
        raise ValueError(f"공식 애드온 author가 올바르지 않습니다: {author!r}")

    if int(manifest.get("api_version") or 0) != 1:
        raise ValueError(f"지원하지 않는 api_version: {manifest.get('api_version')!r}")

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    zip_name = f"{addon_id}-{version}.zip"
    zip_path = DIST_DIR / zip_name

    file_count = 0
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for p in sorted(addon_dir.rglob("*")):
            if not p.is_file() or p.is_symlink():
                continue
            rel = p.relative_to(addon_dir)
            if any(part in SKIP_PARTS for part in rel.parts) or p.name in SKIP_FILES or p.suffix.lower() in (".pyc", ".pyo"):
                continue
            if p.suffix.lower() in DANGEROUS_EXT:
                raise ValueError(f"허용되지 않는 실행 파일 확장자 포함: {rel.as_posix()}")
            arcname = f"{addon_id}/{rel.as_posix()}"
            zf.write(p, arcname=arcname)
            file_count += 1

    if file_count == 0:
        raise ValueError("패키징할 파일이 없습니다.")

    sha256 = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    (DIST_DIR / f"{zip_name}.sha256").write_text(f"{sha256}  {zip_name}\n", encoding="utf-8")
    shutil.copyfile(manifest_path, DIST_DIR / "addon.json")

    notes = extract_changelog_section(addon_dir / "CHANGELOG.md", version)
    (DIST_DIR / "release_notes.md").write_text(
        notes or f"{manifest.get('name', addon_id)} v{version} 릴리즈",
        encoding="utf-8",
    )

    print(f"[OK] {zip_name} ({file_count} files, sha256={sha256[:12]}...)")
    return zip_path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("addon_id", help="패키징할 애드온 ID (예: citemap)")
    parser.add_argument("--expect-version", default="", help="태그 버전과 대조할 기대 버전")
    args = parser.parse_args()
    package_addon(args.addon_id, expected_version=args.expect_version)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
