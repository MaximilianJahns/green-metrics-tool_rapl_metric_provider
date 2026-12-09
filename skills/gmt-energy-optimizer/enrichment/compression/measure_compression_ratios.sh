#!/usr/bin/env bash
# Compression ratio of the Energy-ID compression scenarios (SEBOM compression/usage_scenario-<tool>.yml):
# same image (fedora:44), same packages, same commands with default settings, same corpus (enwik8).
# The ratio does not depend on the hardware, so one run is enough. Output: JSON on stdout.
set -euo pipefail
trap 'echo "FEHLER in Zeile $LINENO: $BASH_COMMAND" >&2' ERR
echo "installing the 8 compression tools (dnf, ~1 min) ..." >&2
# zchunk off + retries: broken mirror downloads ("Unable to validate zchunk checksums") are retried on a clean cache
ok=0
for try in 1 2 3; do
  if dnf install -y -q --setopt=zchunk=False --setopt=retries=10 \
       brotli bzip2 gzip lz4 lzip p7zip xz zstd curl unzip >/tmp/dnf.log 2>&1; then ok=1; break; fi
  echo "dnf try $try failed: $(grep -m1 -i 'error' /tmp/dnf.log || tail -n 1 /tmp/dnf.log)" >&2
  dnf clean all >/dev/null 2>&1 || true
  sleep 5
done
if [ $ok -ne 1 ]; then
  echo "FEHLER: dnf install fehlgeschlagen:" >&2; tail -n 20 /tmp/dnf.log >&2; exit 1
fi
cd /tmp
# corpus: enwik8 = first 100,000,000 bytes of an English Wikipedia dump (as in the SEBOM scenarios).
# Cached in /cache (folder .cache next to this script) so a second run does not download again.
CACHE=/cache/enwik8
get_corpus() {
  if [ -s "$CACHE" ] && [ "$(stat -c%s "$CACHE")" = 100000000 ]; then cp "$CACHE" enwik8; return 0; fi
  for try in 1 2 3; do
    echo "download enwik8 from green-coding.io (try $try) ..." >&2
    rm -f enwik8.gz enwik8
    if curl -fsSL --retry 3 --retry-all-errors --connect-timeout 20 -o enwik8.gz http://download.green-coding.io:8080/enwik8.gz \
       && gzip -t enwik8.gz 2>/dev/null && gunzip -f enwik8.gz && [ "$(stat -c%s enwik8)" = 100000000 ]; then
      break
    fi
    rm -f enwik8
    echo "download enwik8 from mattmahoney.net (try $try) ..." >&2
    if curl -fsSL --retry 3 --retry-all-errors --connect-timeout 20 -o enwik8.zip https://mattmahoney.net/dc/enwik8.zip \
       && unzip -o -q enwik8.zip && [ "$(stat -c%s enwik8)" = 100000000 ]; then
      break
    fi
    rm -f enwik8 enwik8.zip
    sleep 5
  done
  [ -s enwik8 ] && [ "$(stat -c%s enwik8)" = 100000000 ] || { echo "FEHLER: enwik8 konnte nicht geladen werden" >&2; return 1; }
  cp enwik8 "$CACHE" 2>/dev/null || true
}
get_corpus
echo "corpus ok (100,000,000 bytes)" >&2
echo "compressing 1/10/100 MB with 8 tools ..." >&2
dd if=enwik8 bs=1048576 count=1 of=enwik8_1mb status=none
dd if=enwik8 bs=1048576 count=10 of=enwik8_10mb status=none
cp enwik8 enwik8_100mb

size() { stat -c%s "$1"; }
# package that provides the command (p7zip's 7za comes from a differently named package on newer Fedora)
pkgver() { local bin="$1"; [ "$1" = p7zip ] && bin=7za; rpm -qf --qf '%{NAME}-%{VERSION}-%{RELEASE}' "$(command -v "$bin")"; }

declare -A EXT=( [brotli]=br [bzip2]=bz2 [gzip]=gz [lz4]=lz4 [lzip]=lz [xz]=xz [zstd]=zst )
first=1
echo '{'
echo '  "kind": "compression_ratio",'
echo '  "corpus": "enwik8 (first 10^8 bytes of English Wikipedia XML, as in the SEBOM scenarios)",'
echo '  "image": "fedora:44",'
echo '  "method": "default settings, commands as in SEBOM compression/usage_scenario-<tool>.yml; ratio = original size / compressed size",'
echo "  \"measured_at\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
echo '  "tools": {'
for tool in brotli bzip2 gzip lz4 lzip p7zip xz zstd; do
  [ $first -eq 1 ] || echo ','
  first=0
  printf '    "%s": {"package": "%s", "sizes_bytes": {' "$tool" "$(pkgver $tool)"
  sep=''
  for s in 1mb 10mb 100mb; do
    in=enwik8_$s
    if [ "$tool" = p7zip ]; then
      rm -f "$in.7z"; 7za a "$in.7z" "$in" >/dev/null; out="$in.7z"
    else
      out="$in.${EXT[$tool]}"; "$tool" -c "$in" > "$out"
    fi
    printf '%s"%s": {"original": %s, "compressed": %s}' "$sep" "$s" "$(size $in)" "$(size $out)"
    sep=', '
  done
  printf '}}'
done
echo ''
echo '  }'
echo '}'
