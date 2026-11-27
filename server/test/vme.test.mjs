// The VME agents list: only VMs on HVM nodes, every page of /api/servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isHvmVm, RealVme } from '../dist/vme.js';

const vm = (code, provisionTypeCode, extra = {}) => ({ id: 1, name: 'x', computeServerType: { code, provisionTypeCode, ...extra } });

test('isHvmVm keeps HVM VMs and drops VMware VMs and hosts', () => {
  assert.equal(isHvmVm(vm('morpheusWindowsVm', 'kvm')), true);
  assert.equal(isHvmVm(vm('morpheusVmNode', 'kvm')), true);
  assert.equal(isHvmVm(vm('vmwareLinuxVm', 'vmware')), false);
  assert.equal(isHvmVm(vm('vmwareHypervisor', 'vmware', { vmHypervisor: true })), false);
  assert.equal(isHvmVm(vm('mvmHypervisor', undefined, { vmHypervisor: true })), false);
  assert.equal(isHvmVm({ id: 1, name: 'x' }), false);
});

for (const withTotal of [true, false]) {
  test(`listServers reads every page (${withTotal ? 'with' : 'without'} meta.total)`, async () => {
    const all = Array.from({ length: 430 }, (_, i) => ({ id: i, name: `vm${i}`, computeServerType: { code: 'morpheusWindowsVm', provisionTypeCode: i % 3 ? 'kvm' : 'vmware' } }));
    const o = Object.create(RealVme.prototype);
    o.api = async (p) => {
      const off = Number(/offset=(\d+)/.exec(p)[1]);
      return { servers: all.slice(off, off + 100), ...(withTotal ? { meta: { total: all.length } } : {}) };
    };
    const list = await o.listServers();
    assert.equal(list.length, all.filter((s) => s.id % 3).length);
  });
}
