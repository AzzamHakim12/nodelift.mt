import type { ResolvedSizing, TargetSpec, VmDetail, VmeOption } from './types.js';

const MiB = 1024 * 1024;

export interface PlanInfo {
  id: number;
  name: string;
  cores?: number;
  memoryBytes?: number;
  customCores: boolean;
  customMemory: boolean;
}

export function toPlanInfo(p: VmeOption): PlanInfo {
  const x = (p.extra ?? {}) as Record<string, unknown>;
  return {
    id: Number(p.id),
    name: p.name,
    cores: typeof x.cores === 'number' ? x.cores : undefined,
    memoryBytes: typeof x.memoryBytes === 'number' ? x.memoryBytes : undefined,
    customCores: !!x.customCores,
    customMemory: !!x.customMemory,
  };
}

const isCustom = (p: PlanInfo) => p.customCores && p.customMemory;

/** Decide plan and vCPU/RAM for one VM. Throws with an operator-readable message. */
export function resolveSizing(target: TargetSpec, vm: VmDetail, plans: PlanInfo[]): ResolvedSizing {
  const sizing = target.sizing ?? { mode: 'plan' };
  if (!plans.length) {
    throw new Error('This layout has no service plan for the selected cloud. Usually the layout is not an HVM type; pick an HVM layout.');
  }

  if (sizing.mode === 'plan') {
    const p = plans.find((x) => x.id === target.planId);
    if (!p) throw new Error('No plan picked, or the plan is not available for this layout.');
    return { planId: p.id, planName: p.name, note: `Plan "${p.name}" as is` };
  }

  const cores = sizing.mode === 'source' ? vm.cpu : Number(sizing.cores ?? 0);
  const memoryMiB = sizing.mode === 'source' ? vm.memoryMiB : Math.round(Number(sizing.memoryGiB ?? 0) * 1024);
  if (!cores || !memoryMiB) throw new Error('Custom vCPU and RAM are not filled in.');
  const label = `${cores} vCPU / ${(memoryMiB / 1024).toFixed(memoryMiB % 1024 ? 1 : 0)} GB`;

  const chosen = plans.find((x) => x.id === target.planId);
  const custom = chosen && isCustom(chosen) ? chosen : plans.find(isCustom);
  if (custom) {
    return { planId: custom.id, planName: custom.name, cores, memoryMiB, note: `${label} through custom plan "${custom.name}"` };
  }

  // No plan allows overrides: take the smallest plan that is at least as big.
  const fits = plans
    .filter((p) => (p.cores ?? 0) >= cores && (p.memoryBytes ?? 0) >= memoryMiB * MiB)
    .sort((a, b) => (a.cores! - b.cores!) || (a.memoryBytes! - b.memoryBytes!));
  if (!fits.length) {
    throw new Error(`No custom plan, and no plan large enough for ${label}. Create a plan with custom cores and memory in VME.`);
  }
  const p = fits[0];
  return {
    planId: p.id,
    planName: p.name,
    note: `No custom plan in VME; using the closest plan "${p.name}" for ${label}`,
  };
}
