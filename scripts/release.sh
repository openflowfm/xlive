#!/usr/bin/env bash
# Ship a release of xlive[flow] through the in-app updater.
#
#   scripts/release.sh            bump the patch version (0.1.3 -> 0.1.4) and release it
#   scripts/release.sh 0.2.0      release that version
#   scripts/release.sh --current  release the version tauri.conf.json already says (no bump)
#
# It sets the version in tauri.conf.json and Cargo.toml, commits on main, tags vX.Y.Z and pushes.
# The tag runs .github/workflows/release.yml (signed, notarised, update bundles, latest.json) and
# opens a draft; this script waits for that run and publishes the draft, which makes it GitHub's
# latest release: installed apps then see "Update to X.Y.Z" in their header, and openflow.fm/xlive/
# is rebuilt from it.
# Needs a clean main in sync with origin, gh logged in, and node.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=openflowfm/xlive
# On the studio Mac node comes through mise with no global version set.
if ! node -v >/dev/null 2>&1 && command -v mise >/dev/null; then node() { mise x node@26.13.0 -- node "$@"; }; fi

branch=$(git rev-parse --abbrev-ref HEAD)
[ "$branch" = main ] || { echo "On $branch: releases go out from main." >&2; exit 1; }
git diff --quiet HEAD -- src-tauri/tauri.conf.json src-tauri/Cargo.toml \
  || { echo "tauri.conf.json or Cargo.toml has uncommitted changes." >&2; exit 1; }
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] \
  || { echo "main is not in sync with origin/main: pull or push first." >&2; exit 1; }

current=$(node -p "require('./src-tauri/tauri.conf.json').version")
case "${1:-}" in
  '') IFS=. read -r ma mi pa <<< "$current"; version="$ma.$mi.$((pa + 1))" ;;
  --current) version=$current ;;
  *) version=$1 ;;
esac
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a version: $version" >&2; exit 1; }
tag="v$version"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && { echo "$tag already exists." >&2; exit 1; }

if [ "$version" != "$current" ]; then
  node -e '
    const fs = require("fs"), f = "src-tauri/tauri.conf.json", v = process.argv[1];
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/("version":\s*")[^"]+(")/, `$1${v}$2`));
  ' "$version"
  perl -0pi -e "s/^version = \"[^\"]*\"/version = \"$version\"/m" src-tauri/Cargo.toml
  (cd src-tauri && cargo update -q -p xlive --offline 2>/dev/null || true)
  git add src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
  git commit -q -m "Release $tag"
fi
git tag -a "$tag" -m "xlive[flow] $tag"
git push -q origin main "$tag"
echo "Pushed $tag. Waiting for the release build (about 15 minutes, notarisation included)…"

sha=$(git rev-parse "$tag^{commit}")
run=""
for _ in $(seq 1 30); do
  run=$(gh run list -R "$REPO" -w release --event push --commit "$sha" --json databaseId --jq '.[0].databaseId // empty')
  [ -n "$run" ] && break
  sleep 5
done
[ -n "$run" ] || { echo "No release run showed up for $tag." >&2; exit 1; }
echo "https://github.com/$REPO/actions/runs/$run"
gh run watch "$run" -R "$REPO" --exit-status >/dev/null || { echo "The release build failed: see the run above." >&2; exit 1; }

gh release edit "$tag" -R "$REPO" --draft=false --latest
echo "Published $tag: https://github.com/$REPO/releases/tag/$tag"
echo "Installed apps will offer the update next time they start."
# openflow.fm/xlive/ serves the latest published release: redeploy the site so it matches.
gh api -X POST repos/openflowfm/web/dispatches -f event_type=xlive-release >/dev/null \
  && echo "Redeploying openflow.fm/xlive/ with $tag." \
  || echo "Couldn't start the openflow.fm deploy: run its Pages workflow by hand." >&2
