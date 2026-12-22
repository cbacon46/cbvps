# Releasing cbvps

Servers on `CHANNEL=stable` install the newest tag `v<major>.<minor>.<patch>` that is signed by a key in `/etc/cbvps/release-signers` (host.md H31). Whoever holds that key can run anything as root on every such server, so it isn't a key that is used for anything else, and never one that is on a server or in CI.

## Once: the signing key
On the computer releases are made from:
```
ssh-keygen -t ed25519 -f ~/.ssh/cbvps-release -C cbvps-release
echo "$(git config user.email) namespaces=\"git\" $(cat ~/.ssh/cbvps-release.pub)" >> host/release-signers
```
Give it a passphrase. Commit `host/release-signers`: servers get it with the next version they install. On a server that is already on `stable`, a new key counts only from a version signed with an old one, so add a second key before losing the first.

## Each version
1. The branch is merged to `master` and CI is green on that commit. **Servers don't run the tests again**
2. `version` in `package.json` says the new version
3. When the version needs setup to run again (a new account, package or folder), `SETUP_VERSION` in `engine/lib/common.sh` has gone up
4. Tag, check and push:
   ```
   git -c gpg.format=ssh -c user.signingKey=~/.ssh/cbvps-release tag -s v2.0.0 -m "What is new"
   git -c gpg.ssh.allowedSignersFile=host/release-signers verify-tag v2.0.0
   git push origin v2.0.0
   ```

A bad version: release a newer one. A server that couldn't run it went back by itself; one that did can go back with `cbvps upgrade <older version>`.
