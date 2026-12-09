#!/bin/sh
# Publishes the website to GitHub Pages from what is committed on main:
#   /            the home page (site/)
#   /app/        the web app (www/)
#   /SwipeClean.apk and the Mac and Windows companion zips (kept out of main so the
#   native app bundles don't carry copies of them).
# Build the zips first with companion-mac/build.sh and companion-windows/build-windows.sh.
set -e
cd "$(dirname "$0")/.."
export GIT_INDEX_FILE="$(git rev-parse --git-dir)/deploy-index"
git read-tree main:site
git read-tree --prefix=app/ main:www
git rm -r --cached --quiet --ignore-unmatch app/models   # face models are for the apps only
if [ -f SwipeClean.apk ]; then
  blob=$(git hash-object -w SwipeClean.apk)
  git update-index --add --cacheinfo 100644,"$blob",SwipeClean.apk
fi
zip=companion-windows/dist/SwipeCleanCompanion-Windows.zip
if [ -f "$zip" ]; then
  blob=$(git hash-object -w "$zip")
  git update-index --add --cacheinfo 100644,"$blob",SwipeCleanCompanion-Windows.zip
fi
mzip=companion-mac/dist/SwipeCleanCompanion-Mac.zip
if [ -f "$mzip" ]; then
  blob=$(git hash-object -w "$mzip")
  git update-index --add --cacheinfo 100644,"$blob",SwipeCleanCompanion-Mac.zip
fi
commit=$(git commit-tree "$(git write-tree)" -m "Deploy site")
rm -f "$GIT_INDEX_FILE"
git push origin "$commit":refs/heads/gh-pages --force
