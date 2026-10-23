// Instance names in VME. Shared by the server and the web UI, so this file must stay free of Node imports.
//
// Only letters, digits and "-" are allowed. VME keeps the name as typed and uses it as the libvirt domain name
// on the HVM node; a space or symbol there breaks every tool that reads `virsh list` by columns.

export const NAME_MAX = 63; // also used as the guest hostname by some layouts

export const NAME_PART = /^[A-Za-z0-9-]*$/;
const VALID = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/** Spaces, "_" and any other symbol become "-"; repeated "-" collapse; no "-" at either end. */
export const cleanName = (s: string) => s.replace(/[^A-Za-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');

export interface NameOptions { namePrefix?: string; nameSuffix?: string; instanceName?: string }

/** The name the instance gets: prefix + (typed name, or the VM name cleaned) + suffix. */
export function instanceNameFor(vmName: string, o: NameOptions): string {
  const base = o.instanceName?.trim() || cleanName(vmName);
  return `${o.namePrefix ?? ''}${base}${o.nameSuffix ?? ''}`.replace(/-{2,}/g, '-');
}

/** Why a prefix, suffix or typed name cannot be used, or '' when it can. */
export function namePartProblem(label: string, v: string | undefined): string {
  if (!v) return '';
  return NAME_PART.test(v) ? '' : `${label} "${v}": only letters, digits and - are allowed (no spaces, no _ or other symbols).`;
}

/** Why the final instance name cannot be used, or '' when it can. */
export function instanceNameProblem(vmName: string, o: NameOptions): string {
  const part = namePartProblem('Prefix', o.namePrefix) || namePartProblem('Suffix', o.nameSuffix) || namePartProblem('Name', o.instanceName?.trim());
  if (part) return part;
  const n = instanceNameFor(vmName, o);
  if (!n) return `"${vmName}" has no letters or digits to build an instance name from. Type a name.`;
  if (n.length > NAME_MAX) return `"${n}" is ${n.length} characters; the limit is ${NAME_MAX}.`;
  if (!VALID.test(n)) return `"${n}" must start and end with a letter or digit.`;
  return '';
}
