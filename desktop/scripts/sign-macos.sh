#!/bin/sh
set -eu
: "${NEXUS_SIGN_IDENTITY:?Protected signing identity required}"
: "${NEXUS_NOTARY_PROFILE:?Notarization keychain profile required}"
: "${1:?Application bundle required}"
: "${2:?Distribution disk image required}"
codesign --verify --deep --strict --verbose=2 "$1"
xcrun notarytool submit "$2" --keychain-profile "$NEXUS_NOTARY_PROFILE" --wait
xcrun stapler staple "$2"
xcrun stapler validate "$2"
spctl --assess --type open --context context:primary-signature --verbose=2 "$2"
node scripts/installer-evidence.mjs
