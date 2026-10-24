import path from 'node:path';

const env = process.env;

export const config = {
  port: Number(env.VMM_PORT ?? 8080),
  host: env.VMM_HOST ?? '0.0.0.0',
  dataDir: path.resolve(env.VMM_DATA_DIR ?? './data'),
  // Scratch space for downloaded VMDKs and converted qcow2 files. Needs roughly
  // 2x the provisioned size of the largest disk being migrated in parallel.
  workDir: path.resolve(env.VMM_WORK_DIR ?? './work'),
  mock: env.VMM_MOCK === '1',
  adminPassword: env.VMM_ADMIN_PASSWORD ?? '',
  // scrypt:N:r:p:salthex:hashhex, written by install.sh and the appliance console instead of the plain password.
  adminPasswordHash: env.VMM_ADMIN_PASSWORD_HASH ?? '',
  masterKey: env.VMM_MASTER_KEY ?? '',
  maxParallelJobs: Math.max(1, Number(env.VMM_MAX_PARALLEL ?? 1)),
  qemuImg: env.VMM_QEMU_IMG ?? 'qemu-img',
  // Scripts from the VME migration kit (vme-precheck-*.ps1/.sh, virtio-win-guest-tools.exe).
  precheckKit: path.resolve(env.VMM_PRECHECK_KIT ?? path.join(import.meta.dirname, '../../precheck-kit')),
  // Files placed here win over the bundled kit and survive updates (/var/lib/vme-migrator/precheck-kit).
  precheckKitOverride: path.resolve(env.VMM_DATA_DIR ?? './data', '..', 'precheck-kit'),
  webDist: path.resolve(env.VMM_WEB_DIST ?? path.join(import.meta.dirname, '../../web/dist')),
};
