#!/bin/sh
# Farcast installer: downloads a prebuilt `farcast` + `farcast-mcp` release
# from GitHub, verifies its SHA-256 checksum and installs both binaries.
#
#   curl -fsSL https://github.com/Farcast-Dev/Farcast/releases/latest/download/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --version v0.1.0 --dir ~/bin
#
# Environment:
#   FARCAST_VERSION      Release to install: "latest" (default), "v0.1.0" or "0.1.0"
#   FARCAST_INSTALL_DIR  Install directory (default: $HOME/.local/bin)
#   FARCAST_REPO         GitHub repository (default: Farcast-Dev/Farcast)
#   GITHUB_TOKEN/GH_TOKEN  Token for private repositories (download via the GitHub API)
#
# Download method, in order: GitHub API with GITHUB_TOKEN/GH_TOKEN, then an
# authenticated `gh` CLI, then public github.com release URLs.
# (FARCAST_DOWNLOAD_BASE, an internal testing hook, fetches the assets from
# "<base>/<asset>" instead, e.g. file:///path/to/release.)

set -eu

DEFAULT_REPO="Farcast-Dev/Farcast"

if [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
  c_red=$(printf '\033[31m'); c_yel=$(printf '\033[33m'); c_grn=$(printf '\033[32m')
  c_bold=$(printf '\033[1m'); c_off=$(printf '\033[0m')
else
  c_red=""; c_yel=""; c_grn=""; c_bold=""; c_off=""
fi

info() { printf '%s\n' "$*" >&2; }
warn() { printf '%swarning:%s %s\n' "$c_yel" "$c_off" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$c_red" "$c_off" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Install the Farcast CLI (farcast) and MCP server (farcast-mcp).

Usage: install.sh [--version <tag>] [--dir <path>] [--repo <owner/name>]
       curl -fsSL <url>/install.sh | sh -s -- [options]

Options:
  --version <tag>   Release to install, e.g. v0.1.0 (default: latest)  [FARCAST_VERSION]
  --dir <path>      Install directory (default: ~/.local/bin)          [FARCAST_INSTALL_DIR]
  --repo <o/name>   GitHub repository (default: Farcast-Dev/Farcast) [FARCAST_REPO]
  -h, --help        Show this help

Private repositories: set GITHUB_TOKEN (or GH_TOKEN), or log in with `gh auth login`.
EOF
}

# --- arguments -------------------------------------------------------------

version=${FARCAST_VERSION:-latest}
install_dir=${FARCAST_INSTALL_DIR:-}
repo=${FARCAST_REPO:-$DEFAULT_REPO}

need_arg() { [ "$2" -ge 2 ] || die "option $1 requires a value"; }

while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage; exit 0 ;;
    --version) need_arg "$1" $#; version=$2; shift 2 ;;
    --version=*) version=${1#*=}; shift ;;
    --dir|--install-dir) need_arg "$1" $#; install_dir=$2; shift 2 ;;
    --dir=*|--install-dir=*) install_dir=${1#*=}; shift ;;
    --repo) need_arg "$1" $#; repo=$2; shift 2 ;;
    --repo=*) repo=${1#*=}; shift ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

if [ -z "$install_dir" ]; then
  [ -n "${HOME:-}" ] || die "HOME is not set; pass --dir or set FARCAST_INSTALL_DIR"
  install_dir="$HOME/.local/bin"
fi
case $install_dir in
  \~) install_dir=$HOME ;;
  \~/*) install_dir="$HOME/${install_dir#\~/}" ;;
esac

case $repo in
  */*/*|/*|*/|*[!A-Za-z0-9._/-]*|"") die "invalid repository '$repo' (expected owner/name)" ;;
  */*) ;;
  *) die "invalid repository '$repo' (expected owner/name)" ;;
esac

case $version in
  ""|latest) version=latest; tag="" ;;
  *)
    v=${version#v}
    case $v in
      [0-9]*) ;;
      *) die "invalid version '$version' (expected e.g. v0.1.0, 0.1.0 or latest)" ;;
    esac
    case $v in
      *[!A-Za-z0-9.+-]*) die "invalid version '$version' (expected e.g. v0.1.0, 0.1.0 or latest)" ;;
    esac
    tag="v$v"
    ;;
esac

# --- platform --------------------------------------------------------------

os_raw=$(uname -s 2>/dev/null || echo unknown)
arch_raw=$(uname -m 2>/dev/null || echo unknown)

case $os_raw in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW*|MSYS*|CYGWIN*|Windows_NT)
    die "Windows is not supported natively. Install inside WSL (Windows Subsystem for Linux) instead." ;;
  *) die "unsupported operating system: $os_raw (supported: Linux, macOS)" ;;
esac

case $arch_raw in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64|armv8*) arch=arm64 ;;
  *) die "unsupported CPU architecture: $arch_raw (supported: x86_64, arm64)" ;;
esac

# An x64 shell on Apple Silicon (Rosetta 2): install the native arm64 build.
if [ "$os" = darwin ] && [ "$arch" = x64 ]; then
  if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
fi

if [ "$os" = linux ]; then
  is_musl=0
  if [ -f /etc/alpine-release ]; then
    is_musl=1
  elif ls /lib/ld-musl-* >/dev/null 2>&1 && ! ls /lib*/ld-linux* /lib/*-linux-gnu/ld-linux* >/dev/null 2>&1; then
    is_musl=1
  elif command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; then
    is_musl=1
  fi
  if [ "$is_musl" = 1 ]; then
    die "musl libc detected (e.g. Alpine Linux). Farcast release binaries are built for glibc.
       Options: use a glibc-based distro or container (e.g. debian:bookworm-slim),
       or build from source with Bun: https://github.com/$repo/blob/main/setup.md#from-source"
  fi
  if [ "$arch" = x64 ] && [ -r /proc/cpuinfo ]; then
    avx2=0
    grep -q -w avx2 /proc/cpuinfo 2>/dev/null || avx2=$?
    if [ "$avx2" = 1 ]; then
      warn "this CPU does not report AVX2; if farcast fails with 'Illegal instruction', build from source with Bun."
    fi
  fi
fi

asset="farcast-${os}-${arch}.tar.gz"

# --- tools -----------------------------------------------------------------

if command -v curl >/dev/null 2>&1; then
  downloader=curl
elif command -v wget >/dev/null 2>&1; then
  downloader=wget
else
  die "curl or wget is required"
fi
command -v tar >/dev/null 2>&1 || die "tar is required"

if command -v sha256sum >/dev/null 2>&1; then
  hasher="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  hasher="shasum -a 256"
elif command -v openssl >/dev/null 2>&1; then
  hasher="openssl"
else
  hasher=""
fi

sha256_of() {
  case $hasher in
    openssl) openssl dgst -sha256 -r "$1" | awk '{print $1}' ;;
    *) $hasher "$1" | awk '{print $1}' ;;
  esac
}

tmp=$(mktemp -d 2>/dev/null || mktemp -d -t farcast-install)
[ -n "$tmp" ] && [ -d "$tmp" ] || die "could not create a temporary directory"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

token=${GITHUB_TOKEN:-${GH_TOKEN:-}}
auth_header_file="$tmp/auth-header"
wgetrc_file="$tmp/wgetrc"
if [ -n "$token" ]; then
  # Keep the token out of argv (visible in `ps`) and out of all output.
  (
    umask 077
    printf 'Authorization: Bearer %s\n' "$token" >"$auth_header_file"
    printf 'header = Authorization: Bearer %s\n' "$token" >"$wgetrc_file"
  )
fi

# fetch <url> <dest> [accept-header] [auth]
fetch() {
  f_url=$1; f_dest=$2; f_accept=${3:-}; f_auth=${4:-}
  if [ "$downloader" = curl ]; then
    set -- -fsSL --retry 3 -o "$f_dest"
    [ -n "$f_accept" ] && set -- "$@" -H "Accept: $f_accept"
    # curl drops Authorization when a redirect leaves the original host.
    [ -n "$f_auth" ] && set -- "$@" -H "@$auth_header_file"
    curl "$@" "$f_url"
  else
    set -- -q -O "$f_dest"
    [ -n "$f_accept" ] && set -- "$@" --header "Accept: $f_accept"
    if [ -n "$f_auth" ]; then
      WGETRC=$wgetrc_file wget "$@" "$f_url"
    else
      wget "$@" "$f_url"
    fi
  fi
}

# Download a release asset via the API. wget would resend Authorization to the
# signed storage URL GitHub redirects to (which rejects it), so resolve the
# redirect first and fetch the target without credentials.
fetch_api_asset() {
  a_url=$1; a_dest=$2
  if [ "$downloader" = curl ]; then
    fetch "$a_url" "$a_dest" application/octet-stream auth
    return
  fi
  a_loc=$(WGETRC=$wgetrc_file wget -S --max-redirect=0 --header "Accept: application/octet-stream" \
    -O /dev/null "$a_url" 2>&1 | awk 'tolower($1) == "location:" { print $2 }' | tail -n 1 | tr -d '\r') || true
  if [ -n "$a_loc" ]; then
    wget -q -O "$a_dest" "$a_loc"
  else
    fetch "$a_url" "$a_dest" application/octet-stream auth
  fi
}

# Print the API URL of the asset named $2 from release JSON file $1.
asset_api_url() {
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg n "$2" '.assets[]? | select(.name == $n) | .url' "$1" | head -n 1
  else
    # Asset objects list "url" (.../releases/assets/<id>) before
    # "browser_download_url" (.../<name>); pair them up without a JSON parser.
    # shellcheck disable=SC2020
    tr ',{}' '\n\n\n' <"$1" | awk -v n="$2" '
      /"url"[[:space:]]*:[[:space:]]*"https:[^"]*\/releases\/assets\/[0-9]+"/ {
        u = $0; sub(/^[^:]*:[[:space:]]*"/, "", u); sub(/".*$/, "", u); last = u
      }
      /"browser_download_url"[[:space:]]*:/ {
        b = $0; sub(/^[^:]*:[[:space:]]*"/, "", b); sub(/".*$/, "", b)
        k = split(b, parts, "/")
        if (parts[k] == n && last != "") { print last; exit }
      }'
  fi
}

release_tag_from_json() {
  if command -v jq >/dev/null 2>&1; then
    jq -r '.tag_name // empty' "$1"
  else
    tr ',' '\n' <"$1" | sed -n 's/^[[:space:]{]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
  fi
}

private_hint="If $repo is private, set GITHUB_TOKEN (or GH_TOKEN) or run 'gh auth login' first."
label=${tag:-latest}

# --- download --------------------------------------------------------------

info "${c_bold}Installing Farcast${c_off} ($label, $os/$arch) from $repo"

if [ -n "${FARCAST_DOWNLOAD_BASE:-}" ]; then
  base=${FARCAST_DOWNLOAD_BASE%/}
  info "Downloading from $base"
  fetch "$base/$asset" "$tmp/$asset" || die "failed to download $base/$asset"
  fetch "$base/checksums.txt" "$tmp/checksums.txt" || die "failed to download $base/checksums.txt"
elif [ -n "$token" ]; then
  info "Downloading via the GitHub API (token from environment)"
  api="https://api.github.com/repos/$repo/releases"
  if [ -n "$tag" ]; then rel_url="$api/tags/$tag"; else rel_url="$api/latest"; fi
  fetch "$rel_url" "$tmp/release.json" application/vnd.github+json auth ||
    die "could not find release '$label' in $repo via the GitHub API. Check the version, FARCAST_REPO, and that the token can read the repository."
  resolved=$(release_tag_from_json "$tmp/release.json")
  [ -n "$resolved" ] && label=$resolved
  asset_url=$(asset_api_url "$tmp/release.json" "$asset")
  sums_url=$(asset_api_url "$tmp/release.json" checksums.txt)
  [ -n "$asset_url" ] || die "release $label has no asset named $asset (no build for $os/$arch?)"
  [ -n "$sums_url" ] || die "release $label has no checksums.txt asset"
  fetch_api_asset "$asset_url" "$tmp/$asset" || die "failed to download $asset from release $label"
  fetch_api_asset "$sums_url" "$tmp/checksums.txt" || die "failed to download checksums.txt from release $label"
elif command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1; then
  info "Downloading with the gh CLI"
  if [ -n "$tag" ]; then set -- "$tag"; else set --; fi
  gh release download "$@" --repo "$repo" --pattern "$asset" --pattern checksums.txt --dir "$tmp" ||
    die "gh could not download release '$label' from $repo. Check the version, FARCAST_REPO, and that a build exists for $os/$arch."
else
  if [ -n "$tag" ]; then
    dl="https://github.com/$repo/releases/download/$tag"
  else
    dl="https://github.com/$repo/releases/latest/download"
  fi
  info "Downloading $dl/$asset"
  fetch "$dl/$asset" "$tmp/$asset" ||
    die "failed to download $asset for release '$label'. Check the version and that a build exists for $os/$arch. $private_hint"
  fetch "$dl/checksums.txt" "$tmp/checksums.txt" ||
    die "failed to download checksums.txt for release '$label'. $private_hint"
fi

[ -s "$tmp/$asset" ] || die "downloaded $asset is empty"

# --- verify ----------------------------------------------------------------

if [ -z "$hasher" ]; then
  warn "no SHA-256 tool found (sha256sum, shasum or openssl); skipping checksum verification"
else
  [ -s "$tmp/checksums.txt" ] || die "checksums.txt is missing or empty"
  expected=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/checksums.txt")
  [ -n "$expected" ] || die "checksums.txt has no entry for $asset"
  actual=$(sha256_of "$tmp/$asset")
  expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
  if [ "$actual" != "$expected" ]; then
    die "checksum mismatch for $asset
       expected: $expected
       actual:   $actual"
  fi
  info "Checksum verified (sha256 $actual)"
fi

# --- install ---------------------------------------------------------------

mkdir "$tmp/extract"
tar -xzf "$tmp/$asset" -C "$tmp/extract" || die "failed to extract $asset"
for bin in farcast farcast-mcp; do
  [ -f "$tmp/extract/$bin" ] || die "$asset does not contain '$bin' at its root"
done

mkdir -p "$install_dir" || die "could not create $install_dir (choose another with --dir)"
[ -w "$install_dir" ] || die "$install_dir is not writable (choose another with --dir; this installer never uses sudo)"

for bin in farcast farcast-mcp; do
  # Copy then rename, so a running binary is replaced atomically.
  cp "$tmp/extract/$bin" "$install_dir/.$bin.tmp.$$" || die "failed to write $install_dir/$bin"
  chmod 755 "$install_dir/.$bin.tmp.$$"
  if [ "$os" = darwin ] && command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.quarantine "$install_dir/.$bin.tmp.$$" >/dev/null 2>&1 || true
  fi
  mv -f "$install_dir/.$bin.tmp.$$" "$install_dir/$bin" || die "failed to install $install_dir/$bin"
done

installed=$("$install_dir/farcast" --version 2>/dev/null || true)
info "${c_grn}Installed${c_off} ${installed:-farcast ($label)} and farcast-mcp to $install_dir"

# --- PATH hint -------------------------------------------------------------

case ":${PATH:-}:" in
  *":$install_dir:"*|*":${install_dir%/}:"*) ;;
  *)
    info ""
    info "$install_dir is not on your PATH. Add it with:"
    case $(basename "${SHELL:-sh}") in
      fish) info "  fish_add_path \"$install_dir\"" ;;
      zsh) info "  echo 'export PATH=\"$install_dir:\$PATH\"' >> ~/.zshrc && exec zsh" ;;
      bash) info "  echo 'export PATH=\"$install_dir:\$PATH\"' >> ~/.bashrc && exec bash" ;;
      *) info "  echo 'export PATH=\"$install_dir:\$PATH\"' >> ~/.profile   # then log in again" ;;
    esac
    ;;
esac

info ""
info "Get started: farcast --help   (then: farcast doctor)"
