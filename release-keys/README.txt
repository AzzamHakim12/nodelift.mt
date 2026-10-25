Public keys (.pub, Ed25519, PEM) trusted to sign update bundles (.nlu).

Make a key pair once with:  node scripts/release-key.mjs <name>
Put <name>.pub here and commit it. Keep <name>.key offline: never commit it or copy it to an appliance.

Machines that already run also read /etc/vme-migrator/release-keys/*.pub, so a key can be added there
before a release that carries it.
