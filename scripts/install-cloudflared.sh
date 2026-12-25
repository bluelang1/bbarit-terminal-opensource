#!/bin/sh
# Installs cloudflared for this user only: no sudo, no change to PATH or to a shell's rc file.
# The app runs it in a terminal tab when "Install" is pressed in "Share this tab..." and there is
# no Homebrew (docs/TAB_SHARING.md). BBARIT Terminal looks for cloudflared in the folder below.
#
# Usage: sh install-cloudflared.sh [--dest <folder>]     default: ~/.config/octo/bin
set -eu

# ---- The release that is installed ----------------------------------------------------------
# To bump: set VERSION to a tag of https://github.com/cloudflare/cloudflared/releases, download
# the four files below from it, and put the output of `shasum -a 256 <file>` here for each.
# Never take a sum from anywhere but the downloaded file, and compare it with the release page.
VERSION=2026.12.2
SHA256_DARWIN_ARM64=9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3
SHA256_DARWIN_AMD64=f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97
SHA256_LINUX_AMD64=758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2
SHA256_LINUX_ARM64=4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947
# ---------------------------------------------------------------------------------------------

fail() {
  echo "install-cloudflared: $*" >&2
  exit 1
}

case "$#:${1:-}" in
  0:) [ -n "${HOME:-}" ] || fail "HOME is not set"; app="$HOME/.config/octo" dest="$HOME/.config/octo/bin" ;;
  2:--dest) app='' dest=$2 ;;
  *) fail "usage: sh install-cloudflared.sh [--dest <folder>]" ;;
esac
case "$dest" in
  /*) ;;
  *) fail "the folder must start with /: $dest" ;;
esac

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) asset=cloudflared-darwin-arm64.tgz want=$SHA256_DARWIN_ARM64 ;;
  Darwin/x86_64) asset=cloudflared-darwin-amd64.tgz want=$SHA256_DARWIN_AMD64 ;;
  Linux/x86_64) asset=cloudflared-linux-amd64 want=$SHA256_LINUX_AMD64 ;;
  Linux/aarch64 | Linux/arm64) asset=cloudflared-linux-arm64 want=$SHA256_LINUX_ARM64 ;;
  *) fail "no download for $(uname -s) on $(uname -m); see https://github.com/cloudflare/cloudflared" ;;
esac

command -v curl >/dev/null || fail "curl is needed for the download"
if command -v sha256sum >/dev/null; then sum=sha256sum
elif command -v shasum >/dev/null; then sum="shasum -a 256"
else fail "neither sha256sum nor shasum is there to check the download"
fi

# The app uses the file only if neither folder is a link and nobody else can write to them.
no_links() {
  for folder in ${app:+"$app"} "$dest"; do
    [ ! -L "$folder" ] || fail "$folder is a link, so the app would not use what is in it; nothing was installed"
  done
}
umask 022
# First, or mkdir would make a folder where a link leads. And again, for one that came meanwhile.
no_links
mkdir -p "$dest"
no_links
chmod go-w ${app:+"$app"} "$dest"
[ ! -d "$dest/cloudflared" ] || fail "$dest/cloudflared is a folder"
# Beside the target, so that the last step only renames: an app that looks never finds half a file,
# and a cloudflared that runs keeps its own.
work=$(mktemp -d "$dest/.install.XXXXXX")
trap 'rm -f "$work/download" "$work/cloudflared"; rmdir "$work"' EXIT
trap 'exit 1' HUP INT TERM

url="https://github.com/cloudflare/cloudflared/releases/download/$VERSION/$asset"
echo "Downloading $url"
curl --fail --location --proto '=https' --tlsv1.2 --progress-bar --output "$work/download" "$url" ||
  fail "the download failed; nothing was installed"

got=$($sum <"$work/download")
got=${got%% *}
[ "$got" = "$want" ] || fail "the download is not the expected file; nothing was installed
  expected SHA-256 $want
  got              $got"
echo "SHA-256 is right: $got"

case "$asset" in
  *.tgz) tar -xzf "$work/download" -C "$work" cloudflared ;;
  *) mv "$work/download" "$work/cloudflared" ;;
esac
chmod 755 "$work/cloudflared"
"$work/cloudflared" --version || fail "it does not run on this computer; nothing was installed"
mv -f "$work/cloudflared" "$dest/cloudflared"
echo "Installed $dest/cloudflared. You can close this tab."
