# Raw evidence

`final-curl-pipeline/` contains the authoritative final 20-cell matrix outputs: eight supported fresh installs, twelve unsupported-runtime preflights, and the fixture HTTP log. Each cell preserves container stdout/stderr, image ID, result counts, and captured command outputs; unsupported cells also preserve the before/after HOME hashes.

`candidate/` contains the exact installer, compatibility metadata, checksum manifest, and archive digest. Earlier diagnostic attempts were not copied into this report and are not counted. The archive itself is omitted; its digest binds it to the retained CI artifact. `SHA256SUMS` at this directory root binds every file here except itself.
