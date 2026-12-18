#!/usr/bin/env bash
# Installs Node into /opt/node from a tarball YOU downloaded and checked. This script downloads nothing.
#   sudo ./install-node.sh <node-vX.Y.Z-linux-x64.tar.xz> <SHASUMS256.txt> <SHASUMS256.txt.sig> <release-keyring.gpg>
# It verifies the signature of the checksum file against the keyring you supply, then the tarball against that file, and only
# then unpacks. The expected version is 24.22.1 (the CI version) unless EXPECT_VERSION is set.
# [verify on build day] fingerprints of the Node release signing keys: compare them with the Node project's published list.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
if [[ -f "${HERE}/lib/common.sh" ]]; then source "${HERE}/lib/common.sh"; else source /usr/local/lib/sks/common.sh; fi
need_root
[[ $# -eq 4 ]] || die "usage: install-node.sh <tarball> <SHASUMS256.txt> <SHASUMS256.txt.sig> <keyring.gpg>"
tarball="$1" sums="$2" sig="$3" keyring="$4"
want="${EXPECT_VERSION:-24.22.1}"
for f in "${tarball}" "${sums}" "${sig}" "${keyring}"; do [[ -f "${f}" ]] || die "missing file: ${f}"; done
command -v gpgv >/dev/null || die "gpgv is needed (apt install gpgv)"
base="$(basename "${tarball}")"
[[ "${base}" == "node-v${want}-linux-x64.tar.xz" ]] || die "expected node-v${want}-linux-x64.tar.xz, got ${base}"

gpgv --keyring "${keyring}" "${sig}" "${sums}" || die "the checksum file's signature is not valid for this keyring"
expected="$(awk -v f="${base}" '$2 == f { print $1 }' "${sums}")"
[[ "${expected}" =~ ^[0-9a-f]{64}$ ]] || die "${base} is not listed in the checksum file"
actual="$(sha256sum "${tarball}" | awk '{ print $1 }')"
[[ "${actual}" == "${expected}" ]] || die "checksum mismatch"

if [[ -x /opt/node/bin/node && "$(/opt/node/bin/node --version)" == "v${want}" ]]; then log "Node v${want} is already installed"; exit 0; fi
dir="$(mktemp -d)"
trap 'rm -rf "${dir}"' EXIT
tar -xJf "${tarball}" -C "${dir}" --no-same-owner
rm -rf /opt/node.new
install -d -m 0755 /opt
mv "${dir}/node-v${want}-linux-x64" /opt/node.new
chown -R root:root /opt/node.new
rm -rf /opt/node.old
[[ -d /opt/node ]] && mv /opt/node /opt/node.old
mv /opt/node.new /opt/node
[[ "$(/opt/node/bin/node --version)" == "v${want}" ]] || die "the installed Node does not report v${want}"
log "installed Node v${want}"
