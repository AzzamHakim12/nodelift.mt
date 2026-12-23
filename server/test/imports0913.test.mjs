// 0.9.13: OVA, OVF and VMDK files as a source. Real qemu-img reads where the worker would: inside an OVA by offset,
// a lone streamOptimized VMDK, and a descriptor with its -flat extent. Plus the upload API and a job in demo mode.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-imp-'));
delete process.env.VMM_MOCK;
process.env.VMM_WORK_DIR = work;
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-impdata-'));
const { parseOvf, ovfUnits, tarIndex, scan, diskInput, vmOf, findItem } = await import('../dist/imports.js');
const { QemuImgConverter } = await import('../dist/convert.js');

const hasQemu = spawnSync('qemu-img', ['--version']).status === 0;
const lib = path.join(work, 'imports');
fs.mkdirSync(lib, { recursive: true });

// What vSphere 8 writes for a Windows VM with two disks, two NICs and EFI (trimmed to the parts the importer reads).
const ovfXml = (disks) => `<?xml version="1.0" encoding="UTF-8"?>
<Envelope vmw:buildId="build-24022515" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1"
  xmlns:rasd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_ResourceAllocationSettingData" xmlns:vmw="http://www.vmware.com/schema/ovf"
  xmlns:vssd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_VirtualSystemSettingData">
  <References>
${disks.map((d, i) => `    <File ovf:href="${d.file}" ovf:id="file${i + 1}" ovf:size="${d.size}"/>`).join('\n')}
  </References>
  <DiskSection>
    <Info>Virtual disk information</Info>
${disks.map((d, i) => `    <Disk ovf:capacity="${d.capMiB}" ovf:capacityAllocationUnits="byte * 2^20" ovf:diskId="vmdisk${i + 1}" ovf:fileRef="file${i + 1}" ovf:format="http://www.vmware.com/interfaces/specifications/vmdk.html#streamOptimized"/>`).join('\n')}
  </DiskSection>
  <NetworkSection>
    <Info>The list of logical networks</Info>
    <Network ovf:name="VLAN130-Server"><Description>The VLAN130-Server network</Description></Network>
    <Network ovf:name="VLAN200-Backup"><Description>The VLAN200-Backup network</Description></Network>
  </NetworkSection>
  <VirtualSystem ovf:id="APP-WIN19">
    <Info>A virtual machine</Info>
    <Name>APP-WIN19</Name>
    <OperatingSystemSection ovf:id="112" vmw:osType="windows2019srv_64Guest">
      <Info>The kind of installed guest operating system</Info>
      <Description>Microsoft Windows Server 2019 (64-bit)</Description>
    </OperatingSystemSection>
    <VirtualHardwareSection>
      <Info>Virtual hardware requirements</Info>
      <System><vssd:ElementName>Virtual Hardware Family</vssd:ElementName><vssd:VirtualSystemType>vmx-19</vssd:VirtualSystemType></System>
      <Item><rasd:AllocationUnits>hertz * 10^6</rasd:AllocationUnits><rasd:ElementName>4 virtual CPU(s)</rasd:ElementName><rasd:InstanceID>1</rasd:InstanceID><rasd:ResourceType>3</rasd:ResourceType><rasd:VirtualQuantity>4</rasd:VirtualQuantity></Item>
      <Item><rasd:AllocationUnits>byte * 2^20</rasd:AllocationUnits><rasd:ElementName>8192MB of memory</rasd:ElementName><rasd:InstanceID>2</rasd:InstanceID><rasd:ResourceType>4</rasd:ResourceType><rasd:VirtualQuantity>8192</rasd:VirtualQuantity></Item>
      <Item><rasd:ElementName>SCSI controller 0</rasd:ElementName><rasd:InstanceID>3</rasd:InstanceID><rasd:ResourceSubType>VirtualSCSI</rasd:ResourceSubType><rasd:ResourceType>6</rasd:ResourceType></Item>
${disks.map((_d, i) => `      <Item><rasd:AddressOnParent>${i}</rasd:AddressOnParent><rasd:ElementName>Hard disk ${i + 1}</rasd:ElementName><rasd:HostResource>ovf:/disk/vmdisk${i + 1}</rasd:HostResource><rasd:InstanceID>${10 + i}</rasd:InstanceID><rasd:Parent>3</rasd:Parent><rasd:ResourceType>17</rasd:ResourceType></Item>`).join('\n')}
      <Item><rasd:AddressOnParent>7</rasd:AddressOnParent><rasd:AutomaticAllocation>true</rasd:AutomaticAllocation><rasd:Connection>VLAN130-Server</rasd:Connection><rasd:ElementName>Network adapter 1</rasd:ElementName><rasd:InstanceID>20</rasd:InstanceID><rasd:ResourceSubType>VmxNet3</rasd:ResourceSubType><rasd:ResourceType>10</rasd:ResourceType></Item>
      <Item><rasd:AddressOnParent>8</rasd:AddressOnParent><rasd:AutomaticAllocation>true</rasd:AutomaticAllocation><rasd:Connection>VLAN200-Backup</rasd:Connection><rasd:ElementName>Network adapter 2</rasd:ElementName><rasd:InstanceID>21</rasd:InstanceID><rasd:ResourceSubType>VmxNet3</rasd:ResourceSubType><rasd:ResourceType>10</rasd:ResourceType></Item>
      <vmw:Config ovf:required="false" vmw:key="firmware" vmw:value="efi"/>
      <vmw:Config ovf:required="false" vmw:key="bootOptions.efiSecureBootEnabled" vmw:value="true"/>
    </VirtualHardwareSection>
  </VirtualSystem>
</Envelope>
`;

test('OVF from vSphere: name, OS, CPU, memory, disks in order, networks, EFI', () => {
  const o = parseOvf(ovfXml([{ file: 'APP-WIN19-disk1.vmdk', size: 100, capMiB: 40960 }, { file: 'APP-WIN19-disk2.vmdk', size: 50, capMiB: 102400 }]));
  assert.equal(o.name, 'APP-WIN19');
  assert.equal(o.osType, 'windows2019srv_64Guest');
  assert.equal(o.osDescription, 'Microsoft Windows Server 2019 (64-bit)');
  assert.equal(o.cpu, 4);
  assert.equal(o.memoryMiB, 8192);
  assert.equal(o.firmware, 'EFI');
  assert.deepEqual(o.disks.map((d) => [d.file, d.capacityBytes]), [['APP-WIN19-disk1.vmdk', 40 * 1024 ** 3], ['APP-WIN19-disk2.vmdk', 100 * 1024 ** 3]]);
  assert.deepEqual(o.nics, [{ label: 'Network adapter 1', network: 'VLAN130-Server' }, { label: 'Network adapter 2', network: 'VLAN200-Backup' }]);
  assert.equal(ovfUnits('byte * 2^30', 1), 1024 ** 3);
  assert.equal(ovfUnits('byte', 7), 1);
  assert.equal(ovfUnits(undefined, 7), 7);
  assert.throws(() => ovfUnits('furlong', 1), /Unknown OVF allocation unit/);
  assert.throws(() => parseOvf('<Envelope><VirtualSystemCollection><VirtualSystem ovf:id="a"/><VirtualSystem ovf:id="b"/></VirtualSystemCollection></Envelope>'), /vApp/);
  assert.throws(() => parseOvf('<nope'), /not valid XML|no Envelope/);
});

function rawDisk(file, mib, seed) {
  const buf = Buffer.alloc(mib * 1024 * 1024);
  // Data in the first half, a hole in the second, like a thin disk.
  for (let i = 0; i < buf.length / 2; i += 65536) crypto.createHash('sha256').update(`${seed}:${i}`).digest().copy(buf, i);
  fs.writeFileSync(file, buf);
}
const qemu = (...a) => execFileSync('qemu-img', a, { stdio: 'pipe' });
const same = (raw, qcow2) => spawnSync('qemu-img', ['compare', '-f', 'raw', '-F', 'qcow2', raw, qcow2]).status === 0;

test('OVA: the tar index finds each member, qemu-img reads the disks inside it, and the qcow2 matches', { skip: !hasQemu && 'qemu-img not installed', timeout: 120_000 }, async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-ova-src-'));
  rawDisk(path.join(src, 'd1.raw'), 24, 'a');
  rawDisk(path.join(src, 'd2.raw'), 16, 'b');
  qemu('convert', '-f', 'raw', '-O', 'vmdk', '-o', 'subformat=streamOptimized', path.join(src, 'd1.raw'), path.join(src, 'APP-WIN19-disk1.vmdk'));
  qemu('convert', '-f', 'raw', '-O', 'vmdk', '-o', 'subformat=streamOptimized', path.join(src, 'd2.raw'), path.join(src, 'APP-WIN19-disk2.vmdk'));
  const sz = (f) => fs.statSync(path.join(src, f)).size;
  fs.writeFileSync(path.join(src, 'APP-WIN19.ovf'), ovfXml([{ file: 'APP-WIN19-disk1.vmdk', size: sz('APP-WIN19-disk1.vmdk'), capMiB: 24 }, { file: 'APP-WIN19-disk2.vmdk', size: sz('APP-WIN19-disk2.vmdk'), capMiB: 16 }]));
  fs.writeFileSync(path.join(src, 'APP-WIN19.mf'), 'SHA256(APP-WIN19.ovf)= x\n');
  // The OVF must come first in an OVA; vSphere writes ustar.
  execFileSync('tar', ['--format=ustar', '-cf', path.join(lib, 'APP-WIN19.ova'), '-C', src, 'APP-WIN19.ovf', 'APP-WIN19.mf', 'APP-WIN19-disk1.vmdk', 'APP-WIN19-disk2.vmdk']);

  const idx = tarIndex(path.join(lib, 'APP-WIN19.ova'));
  assert.deepEqual(idx.map((m) => m.name), ['APP-WIN19.ovf', 'APP-WIN19.mf', 'APP-WIN19-disk1.vmdk', 'APP-WIN19-disk2.vmdk']);
  const fd = fs.openSync(path.join(lib, 'APP-WIN19.ova'), 'r');
  for (const m of idx) {
    const buf = Buffer.alloc(m.size);
    fs.readSync(fd, buf, 0, m.size, m.offset);
    assert.ok(buf.equals(fs.readFileSync(path.join(src, m.name))), `${m.name} is not at offset ${m.offset}`);
  }
  fs.closeSync(fd);

  const r = scan().find((x) => x.item.file === 'APP-WIN19.ova');
  assert.ok(r, 'the OVA is not in the library');
  assert.equal(r.item.problem, undefined, r.item.problem);
  assert.equal(r.item.summary.disks, 2);
  const vm = await vmOf(findItem(r.item.id));
  assert.equal(vm.name, 'APP-WIN19');
  assert.equal(vm.disks[0].capacityBytes, 24 * 1024 * 1024, 'capacity from qemu-img');
  assert.equal(vm.nics[1].networkId, 'VLAN200-Backup');
  assert.equal(vm.powerState, 'POWERED_OFF');

  const conv = new QemuImgConverter('qemu-img');
  for (const [i, raw] of [[0, 'd1.raw'], [1, 'd2.raw']]) {
    const { input, format } = diskInput(r, i);
    assert.equal(format, 'json');
    const out = path.join(src, `out${i}.qcow2`);
    await conv.toQcow2(input, out, () => {}, new AbortController().signal, format);
    assert.ok(same(path.join(src, raw), out), `disk ${i + 1} differs after the convert`);
  }
  await assert.rejects(() => conv.toQcow2(diskInput(r, 0).input, path.join(src, 'x.qcow2'), () => {}, new AbortController().signal, 'vmdk'), /json format/);
});

test('A lone VMDK (streamOptimized) and a descriptor with its -flat extent; the extent is not a VM of its own', { skip: !hasQemu && 'qemu-img not installed', timeout: 60_000 }, async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-vmdk-src-'));
  rawDisk(path.join(src, 'one.raw'), 16, 'c');
  qemu('convert', '-f', 'raw', '-O', 'vmdk', '-o', 'subformat=streamOptimized', path.join(src, 'one.raw'), path.join(lib, 'web01.vmdk'));
  const sub = path.join(lib, 'db01');
  fs.mkdirSync(sub);
  rawDisk(path.join(src, 'two.raw'), 8, 'd');
  qemu('convert', '-f', 'raw', '-O', 'vmdk', '-o', 'subformat=monolithicFlat', path.join(src, 'two.raw'), path.join(sub, 'db01.vmdk'));
  assert.ok(fs.existsSync(path.join(sub, 'db01-flat.vmdk')));

  const items = scan().map((x) => x.item);
  const web = items.find((i) => i.file === 'web01.vmdk');
  const db = items.find((i) => i.file === 'db01/db01.vmdk');
  assert.ok(web && db, JSON.stringify(items.map((i) => i.file)));
  assert.ok(!items.some((i) => i.file.endsWith('-flat.vmdk')), 'the -flat extent is listed as a VM');
  assert.equal(web.problem, undefined, web.problem);
  assert.equal(db.problem, undefined, db.problem);
  assert.equal(web.spec.name, 'web01');
  assert.equal(web.specSet, false);

  const conv = new QemuImgConverter('qemu-img');
  for (const [item, raw] of [[web, 'one.raw'], [db, 'two.raw']]) {
    const r = findItem(item.id);
    const { input, format } = diskInput(r, 0);
    assert.equal(format, 'vmdk');
    const out = path.join(src, `${item.id}.qcow2`);
    await conv.toQcow2(input, out, () => {}, new AbortController().signal, format);
    assert.ok(same(path.join(src, raw), out), `${item.file} differs after the convert`);
  }
});

test('Files that would make qemu read outside the library are refused', () => {
  const bad = path.join(lib, 'evil');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, 'evil.vmdk'), '# Disk DescriptorFile\nversion=1\ncreateType="monolithicFlat"\nRW 2048 FLAT "../../../../etc/passwd" 0\n');
  fs.writeFileSync(path.join(bad, 'dev.vmdk'), '# Disk DescriptorFile\nversion=1\ncreateType="monolithicFlat"\nRW 2048 FLAT "/dev/sda" 0\n');
  fs.writeFileSync(path.join(bad, 'evil.ovf'), ovfXml([{ file: '../../secret.vmdk', size: 1, capMiB: 1 }]));
  fs.writeFileSync(path.join(bad, 'notadisk.vmdk'), 'hello');
  const items = scan().map((x) => x.item).filter((i) => i.file.startsWith('evil/'));
  const byFile = Object.fromEntries(items.map((i) => [i.file, i.problem]));
  assert.match(byFile['evil/evil.vmdk'], /not a file in the same folder/);
  assert.match(byFile['evil/dev.vmdk'], /not a file in the same folder/);
  assert.match(byFile['evil/evil.ovf'], /not in the OVF's folder/);
  assert.match(byFile['evil/notadisk.vmdk'], /not a VMDK disk or descriptor/);
  assert.throws(() => findItem('imp-0000000000000000'), /no longer in the library/);
  fs.rmSync(bad, { recursive: true });
});

test('tar: a member past 8 GiB announced with a pax size header is indexed at the right offset', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nl-tar-')), 'big.ova');
  const block = (name, size, type, extra = '') => {
    const h = Buffer.alloc(512);
    h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
    h.write('        ', 148);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return extra ? Buffer.concat([h, extra]) : h;
  };
  const rec = (k, v) => { const body = ` ${k}=${v}\n`; let n = body.length + 1; while (String(n).length + body.length !== n) n++; return `${n}${body}`; };
  const pax = Buffer.from(rec('size', 9 * 1024 ** 3));
  const paxBlock = Buffer.concat([pax, Buffer.alloc(512 - (pax.length % 512))]);
  const ovf = Buffer.from('<Envelope/>');
  const parts = [block('vm.ovf', ovf.length, '0'), Buffer.concat([ovf, Buffer.alloc(512 - ovf.length)]), block('PaxHeaders/disk.vmdk', pax.length, 'x'), paxBlock, block('disk.vmdk', 0, '0')];
  fs.writeFileSync(f, Buffer.concat(parts));
  // Only the headers are written; the data of the large member is past the end of this test file.
  fs.truncateSync(f, 512 * 5 + 9 * 1024 ** 3 + 1024);
  const idx = tarIndex(f);
  assert.deepEqual(idx.map((m) => [m.name, m.offset, m.size]), [['vm.ovf', 512, ovf.length], ['disk.vmdk', 2560, 9 * 1024 ** 3]]);
  fs.rmSync(f);
});

// ---- server: uploads and a job, in demo mode ----------------------------------------------------------------------

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0913-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0913w-'));
  const port = await freePort();
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_WORK_DIR: workDir, VMM_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(250); } }
  const call = async (method, p2, body, raw) => {
    const r = await fetch(`${base}${p2}`, { method, headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json' }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const t = await r.text();
    let json; try { json = JSON.parse(t); } catch { json = undefined; }
    return { status: r.status, json, text: t };
  };
  return { p, call, workDir };
}

test('upload in pieces: wrong offset refused, resume after "reload", SHA-256, library and status count', { timeout: 60_000 }, async () => {
  const s = await startServer();
  try {
    const data = crypto.randomBytes(5 * 1024 * 1024 + 123);
    data.write('KDMV', 0, 'latin1');
    assert.match((await s.call('POST', '/api/imports/uploads', { name: '../x.vmdk', size: 10 })).json.error, /Upload an \.ova, \.ovf or \.vmdk/);
    assert.match((await s.call('POST', '/api/imports/uploads', { name: 'huge.ova', size: 1e15 })).json.error, /Not enough space/);
    const a = (await s.call('POST', '/api/imports/uploads', { name: 'app01.vmdk', size: data.length })).json;
    assert.equal(a.received, 0);
    const piece = 2 * 1024 * 1024;
    assert.equal((await s.call('PUT', `/api/imports/uploads/${a.id}?offset=0`, undefined, data.subarray(0, piece))).json.received, piece);
    const wrong = await s.call('PUT', `/api/imports/uploads/${a.id}?offset=0`, undefined, data.subarray(0, piece));
    assert.equal(wrong.status, 409, 'the same piece twice');
    assert.equal(wrong.json.received, piece);
    // The page was reloaded: starting again with the same name and size continues the same upload.
    const again = (await s.call('POST', '/api/imports/uploads', { name: 'app01.vmdk', size: data.length })).json;
    assert.equal(again.id, a.id);
    assert.equal(again.received, piece);
    let off = again.received;
    while (off < data.length) {
      const end = Math.min(data.length, off + piece);
      off = (await s.call('PUT', `/api/imports/uploads/${a.id}?offset=${off}`, undefined, data.subarray(off, end))).json.received;
    }
    const fin = await s.call('POST', `/api/imports/uploads/${a.id}/finish`);
    assert.equal(fin.status, 200, fin.text);
    const lib2 = (await s.call('GET', '/api/imports')).json;
    const item = lib2.items.find((i) => i.file === 'app01.vmdk');
    assert.equal(item.sha256, crypto.createHash('sha256').update(data).digest('hex'));
    assert.ok(fs.readFileSync(path.join(s.workDir, 'imports', 'app01.vmdk')).equals(data));
    assert.equal(lib2.uploads.length, 0);
    assert.match((await s.call('POST', '/api/imports/uploads', { name: 'app01.vmdk', size: data.length })).json.error, /already in the library/);
    assert.equal((await s.call('GET', '/api/status')).json.importLibrary.items, 1);

    const spec = await s.call('PUT', `/api/imports/items/${item.id}/spec`, { name: 'APP01', os: 'windows', guestFullName: 'Microsoft Windows Server 2022', cpu: 4, memoryMiB: 8192, firmware: 'EFI', network: 'VLAN130' });
    assert.equal(spec.status, 200, spec.text);
    assert.equal(spec.json.specSet, true);
    assert.match((await s.call('PUT', `/api/imports/items/${item.id}/spec`, { name: 'x', cpu: 0, memoryMiB: 1 })).json.error, /vCPU/);
    const vm = (await s.call('GET', `/api/sources/files/vms/${item.id}`)).json;
    assert.equal(vm.name, 'APP01');
    assert.equal(vm.firmware, 'EFI');
    assert.equal(vm.nics[0].networkId, 'VLAN130');

    // A job from the library: nothing to check or shut down, read in place, the rest as usual.
    const res = await s.call('POST', '/api/jobs', {
      sourceId: 'files', vms: [{ id: item.id, name: 'APP01' }],
      target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { VLAN130: 21 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } },
      options: { allowShutdown: false, allowHardStop: false, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '', precheckMode: 'required', vmeAgent: 'off' },
    });
    assert.equal(res.status, 200, res.text);
    let job;
    for (let i = 0; i < 240; i++) {
      [job] = (await s.call('GET', '/api/jobs')).json;
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await sleep(500);
    }
    const msgs = job.log.map((l) => l.msg).join('\n');
    assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs}`);
    const st = Object.fromEntries(job.steps.map((x) => [x.id, x.status]));
    assert.equal(st.precheck, 'skipped');
    assert.equal(st.shutdown, 'skipped');
    assert.equal(st.download, 'skipped');
    assert.equal(job.result.transfer, 'file');
    assert.match(msgs, /read in place/);
    assert.match((await s.call('POST', `/api/jobs/${job.id}/power-on-source`, {})).json.error, /no source VM to start/);

    assert.match((await s.call('DELETE', `/api/imports/items/${item.id}`)).text, /ok/);
    assert.equal((await s.call('GET', '/api/imports')).json.items.length, 0);
  } finally { s.p.kill(); }
});
