#!/bin/bash
# Nodelift: installs the HPE VME (Morpheus) Linux agent with the install script the Manager serves for this VM.
# The worker fills in the Manager URL and the server's apiKey below, and removes this file after the run.
# Ends with RESULT=ok or RESULT=fail:<reason>. Bash 3.2 safe. Runs as root.
M=__MANAGER__
K=__APIKEY__
# sha256 of the Manager's public key as the worker saw it (curl --pinnedpubkey); empty when the worker could not read it.
P=__PIN__
U="$M/api/server-script/agentInstall?apiKey=$K"
T=$(mktemp /tmp/nodelift-agent.XXXXXX) || { echo "RESULT=fail:mktemp failed"; exit 0; }
trap 'rm -f "$T"' EXIT
if command -v curl >/dev/null 2>&1; then
  if [ -n "$P" ]; then
    echo "The download checks the Manager's public key"
    curl -kfsS --retry 2 --pinnedpubkey "$P" -o "$T" "$U"; rc=$?
    if [ "$rc" -eq 90 ]; then
      echo "RESULT=fail:The Manager showed this VM another certificate than the worker sees (curl exit 90). Check the network path from this VM to the Manager."
      exit 0
    fi
    # 2, 4, 48: this curl is too old for --pinnedpubkey (before 7.44, e.g. SLES 11 or RHEL 6).
    if [ "$rc" -eq 2 ] || [ "$rc" -eq 4 ] || [ "$rc" -eq 48 ]; then
      echo "This curl cannot check a public key (exit $rc): downloading without the check"
      curl -kfsS --retry 2 -o "$T" "$U"; rc=$?
    fi
  else
    echo "The worker could not read the Manager certificate: the download does not check it"
    curl -kfsS --retry 2 -o "$T" "$U"; rc=$?
  fi
elif command -v wget >/dev/null 2>&1; then wget --no-check-certificate -q -O "$T" "$U"; rc=$?
else echo "RESULT=fail:Neither curl nor wget is installed on this VM."; exit 0; fi
if [ "$rc" -ne 0 ] || [ ! -s "$T" ]; then
  echo "RESULT=fail:Could not download the install script from the Manager (exit $rc). Check that this VM reaches it on port 443."
  exit 0
fi
echo "Install script downloaded from the Manager, running it"
bash "$T"
rc=$?
echo "Install script exit code: $rc"
i=0
while [ $i -lt 12 ]; do
  if pgrep -f morphd >/dev/null 2>&1 || pgrep -f morpheus-node >/dev/null 2>&1; then echo "RESULT=ok"; exit 0; fi
  sleep 5
  i=$((i + 1))
done
echo "RESULT=fail:The install script ended (exit $rc) but no agent process runs."
