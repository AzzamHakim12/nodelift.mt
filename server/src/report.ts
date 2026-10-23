import type { MigrationJob } from './types.js';

const GiB = 1024 ** 3;

function cell(v: unknown): string {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV for the "VM Migration" chapter of the project documentation. */
export function jobsToCsv(list: MigrationJob[]): string {
  const header = [
    'No', 'VM Name', 'Guest OS', 'vCPU', 'Memory (GB)', 'Disk (GB)', 'Firmware', 'Source IP', 'Source Network',
    'Target Instance', 'Target Instance ID', 'Target Sizing', 'Target IP', 'Status', 'Start', 'End', 'Duration (min)', 'Precheck Kit', 'Windows Drivers', 'Job ID', 'Note',
  ];
  const rows = list.map((j, i) => {
    const vm = j.snapshot;
    const dur = j.startedAt && j.endedAt ? ((Date.parse(j.endedAt) - Date.parse(j.startedAt)) / 60000).toFixed(1) : '';
    return [
      i + 1,
      j.vmName,
      vm?.guestFullName ?? vm?.guestOS ?? '',
      vm?.cpu ?? '',
      vm ? (vm.memoryMiB / 1024).toFixed(0) : '',
      vm ? vm.disks.map((d) => (d.capacityBytes / GiB).toFixed(0)).join(' + ') : '',
      vm?.firmware ?? '',
      vm?.ipAddress ?? '',
      vm?.nics.map((n) => n.networkName).join(' | ') ?? '',
      j.result?.instanceName ?? '',
      j.result?.instanceId ?? '',
      j.sizing ? (j.sizing.cores ? `${j.sizing.cores} vCPU / ${(j.sizing.memoryMiB! / 1024).toFixed(0)} GB (${j.sizing.planName})` : j.sizing.planName) : '',
      j.result?.instanceIps?.join(' | ') ?? '',
      j.options.dryRun ? `${j.status} (dry run)` : j.status,
      j.startedAt ?? '',
      j.endedAt ?? '',
      dur,
      j.result?.kit?.kit ?? '',
      j.result?.kit?.virtio ?? '',
      j.id,
      j.error ?? '',
    ].map(cell).join(',');
  });
  // BOM so Excel opens UTF-8 correctly.
  return '﻿' + [header.join(','), ...rows].join('\r\n') + '\r\n';
}
