import { useCallback, useEffect, useState } from 'react';
import { api, fmtGiB, timeShort, type DiskLease, type EngineSettings, type KitKind, type KitState, type KitVersion, type SourceKind, type ToolStatus } from '../api';
import { Dialog, Empty, Field, Loading, Notice, Tag } from '../ui';
import { PageHead } from './Wizard';

export interface WorkerSourceRow {
  sourceId: string;
  endpoint: string;
  kind: SourceKind;
  found: boolean;
  moref?: string;
  name?: string;
  host?: string;
  hostDatastores?: string[];
  freeSlots?: number;
  powerState?: string;
  error?: string;
  orphans?: Array<{ fileName: string; capacityBytes: number; diskMode?: string; unit: string }>;
}

export interface WorkerInfo {
  uuids: string[];
  hypervisor?: string;
  tools: ToolStatus;
  sources: WorkerSourceRow[];
  tempDiskDatastore: string | null;
  leases: DiskLease[];
}

export function WorkerPage({ onChanged }: { onChanged: () => void }) {
  const [info, setInfo] = useState<WorkerInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string; info?: boolean } | null>(null);

  const load = useCallback(() => {
    setErr('');
    api.get<WorkerInfo>('/api/worker').then(setInfo).catch((e) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  const detect = async () => {
    setBusy('detect'); setMsg(null);
    try {
      const r = await api.post<{ found: Array<{ name: string }>; errors: Record<string, string> }>('/api/worker/detect');
      const errs = Object.values(r.errors);
      setMsg(r.found.length
        ? { ok: true, text: `Worker found as VM ${[...new Set(r.found.map((f) => f.name))].join(', ')}.${errs.length ? ` Some sources could not be checked: ${errs.join('; ')}` : ''}` }
        : offVmware && !errs.length
          ? { ok: false, info: true, text: `Not found in vCenter or ESXi, as expected: this worker runs on ${hvName}. Jobs read with Stream, Export or an NFS mount.` }
          : { ok: false, text: errs.length ? `Not found. ${errs.join('; ')}` : 'This VM was not found in any source. Make sure the worker runs as a VM on a vCenter or ESXi host listed under Connections.' });
      load(); onChanged();
    } catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };

  // On HVM (KVM) or bare metal the worker is no VM in vCenter, so HotAdd and the temporary vdisk cannot work.
  const offVmware = !!info?.hypervisor && info.hypervisor !== 'vmware';
  const hvName = info?.hypervisor === 'kvm' || info?.hypervisor === 'qemu' ? 'KVM (HVM)' : info?.hypervisor === 'none' ? 'a physical server' : info?.hypervisor ?? '';

  const release = async (l: DiskLease) => {
    setBusy(l.id); setMsg(null);
    try { await api.post(`/api/worker/leases/${l.id}/release`); setMsg({ ok: true, text: `${l.fileName} detached.` }); load(); onChanged(); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };

  const detachOrphan = async (sourceId: string, fileName: string) => {
    setBusy(fileName); setMsg(null);
    try { const r = await api.post<{ note: string }>('/api/worker/orphans/detach', { sourceId, fileName }); setMsg({ ok: true, text: r.note }); load(); onChanged(); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };
  const orphans = (info?.sources ?? []).flatMap((s) => (s.orphans ?? []).map((o) => ({ ...o, sourceId: s.sourceId })));

  const t = info?.tools;
  const toolRows: Array<[string, boolean, string]> = t ? [
    ['qemu-img', !!t.qemuImg, t.qemuImg ?? 'Missing. Install: sudo apt install qemu-utils'],
    ['nbdkit + plugin curl', !!t.nbdkit && t.nbdkitCurl, t.nbdkit ? `version ${t.nbdkit}${t.nbdkitCurl ? '' : ', curl plugin missing'}` : 'Missing. Install: sudo apt install nbdkit. Needed for Stream mode.'],
    ['Parallel nbdkit connections', t.nbdkitConnections, t.nbdkitConnections ? '4 HTTP connections per disk' : 'Needs nbdkit 1.34 or later (Ubuntu 24.04). Stream still works with 1 connection.'],
    ['Per-request retry', t.nbdkitRetry, t.nbdkitRetry ? 'Dropped requests are retried automatically' : 'retry-request filter missing; a dropped connection fails the job.'],
    ['zstd compression', t.qemuZstd, t.qemuZstd ? 'qemu-img supports qcow2 zstd' : 'qemu-img is too old for zstd; use zlib compression.'],
    ['VirtIO drivers for Windows (virt-v2v)', t.v2v && t.winfix, t.v2v && t.winfix ? `Ready. Driver source: ${t.v2vSource}` : `${t.v2vReason ?? t.winfixReason ?? 'virt-v2v missing'}. Run install.sh again.`],
    ['qemu-nbd (data disks)', !!t.qemuNbd, t.qemuNbd ? 'Serves converted data disks to the HVM host over the SSH tunnel' : 'Missing. Install: sudo apt install qemu-utils. Needed for VMs with more than one disk.'],
    ['WinRM client (Toolkit)', !!t.winrm, t.winrm ? 'Multi-disk check on Windows VMs after migration' : 'Missing. Install: sudo apt install python3-winrm. Only the Toolkit\'s Windows after check needs it.'],
    ['mkfs.ext4', t.mkfs, t.mkfs ? 'Formats the temporary vdisk' : 'Missing. Install: sudo apt install e2fsprogs'],
    ['Running as root', t.root, t.root ? 'Needed for HotAdd and the temporary vdisk' : 'HotAdd and the temporary vdisk need root (the service from the installer already runs as root).'],
  ] : [];

  return (
    <>
      <PageHead title="Worker" lead="The Ubuntu VM this tool runs on. HotAdd and the temporary vdisk work by attaching disks to this VM through vCenter or ESXi."
        actions={<button type="button" className="btn primary small" onClick={detect} disabled={!!busy}>{busy === 'detect' ? 'Searching...' : 'Detect worker VM'}</button>} />
      {offVmware && (
        <Notice tone="info" title={`This worker runs on ${hvName}, not in VMware`}>
          HotAdd and the temporary vdisk attach disks to the worker VM through vCenter, so they are not available here. Jobs read the source
          disks over the network with Stream, Export or an NFS mount; Auto picks one of those.
        </Notice>
      )}
      {msg && <Notice tone={msg.ok ? 'ok' : msg.info ? 'info' : 'bad'} role="status">{msg.text}</Notice>}
      {err && <Notice tone="bad" title="Could not load worker status">{err}</Notice>}
      {!info && !err && <Loading>Checking the worker...</Loading>}

      {info && (
        <div className="cols">
          <section className="panel" aria-labelledby="w-src">
            <h2 className="panel-title" id="w-src">Seen from sources</h2>
            {info.sources.length === 0 && <Empty title="No sources yet">Add a vCenter or ESXi host under <a href="#/connections">Connections</a>.</Empty>}
            {info.sources.length > 0 && (
              <div className="table-wrap">
                <table className="grid">
                  <thead><tr><th>Source</th><th>Worker VM</th><th>Host</th><th className="num">Free slots</th></tr></thead>
                  <tbody>
                    {info.sources.map((s) => (
                      <tr key={s.sourceId}>
                        <td className="mono small">{s.endpoint}</td>
                        <td>{!s.found ? <Tag tone="neutral">Not detected</Tag> : s.error ? <><span className="mono small nowrap">{s.name}</span> <Tag tone="bad">{s.error}</Tag></> : <span className="mono small nowrap">{s.name}</span>}</td>
                        <td className="mono small">{s.host ?? ''}</td>
                        <td className="num">{s.freeSlots ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {info.sources.filter((s) => s.found && s.hostDatastores).map((s) => (
              <p key={s.sourceId} className="small">
                <strong>Datastores visible from {s.host}:</strong> {s.hostDatastores!.join(', ') || 'none'}.
                <span className="muted"> HotAdd only works for VMs whose disks live on these datastores.</span>
              </p>
            ))}
            <p className="hint">Worker BIOS UUID: <span className="mono">{info.uuids[0] ?? 'unreadable'}</span></p>
          </section>

          <section className="panel" aria-labelledby="w-tools">
            <h2 className="panel-title" id="w-tools">Tool readiness</h2>
            <ul className="checks">
              {toolRows.map(([label, ok, detail]) => (
                <li key={label} className={ok ? 'ok' : 'bad'}>
                  <span className="check-word">{ok ? 'OK' : 'No'}</span>
                  <span><strong>{label}</strong>: {detail}</span>
                </li>
              ))}
            </ul>
          </section>

          <KitSection />

          <section className="panel span-all" aria-labelledby="w-leases">
            <h2 className="panel-title" id="w-leases">Disks attached to the worker</h2>
            <p className="muted small">Detached automatically when a job finishes, fails or is cancelled. They show up here while a job runs, when the automatic detach failed, or when a failed job keeps its converted files for Resume.</p>
            {info.leases.length === 0 ? <p className="muted">No disks attached by this tool.</p> : (
              <div className="table-wrap">
                <table className="grid">
                  <thead><tr><th>Type</th><th>File</th><th>Job</th><th>Device</th><th>Since</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {info.leases.map((l) => (
                      <tr key={l.id}>
                        <td>{l.kind === 'hotadd' ? 'Source disk (HotAdd)' : l.keep ? <>Temporary vdisk <Tag tone="info">kept for Resume</Tag></> : 'Temporary vdisk'}</td>
                        <td className="mono small">{l.fileName}</td>
                        <td><a href={`#/jobs/${l.jobId}`} className="mono">{l.jobId}</a></td>
                        <td className="mono small">{l.linuxDev ? `/dev/${l.linuxDev}` : ''}</td>
                        <td className="small">{timeShort(l.createdAt)}</td>
                        <td className="row-actions">
                          <button type="button" className="btn small" disabled={!!busy} onClick={() => release(l)}>{busy === l.id ? 'Detaching...' : 'Detach now'}</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {orphans.length > 0 && (
              <>
                <h3 className="option-title spaced">Not tracked by this tool</h3>
                <p className="small">Independent disks on the worker VM with no job behind them, usually left by a job that crashed before 0.9. A source disk (non-persistent) keeps its VM locked. Detach removes the disk from the worker only; no file is deleted.</p>
                <div className="table-wrap">
                  <table className="grid">
                    <thead><tr><th>File</th><th>Mode</th><th className="num">Size</th><th aria-label="Actions" /></tr></thead>
                    <tbody>
                      {orphans.map((o) => (
                        <tr key={`${o.sourceId}${o.fileName}`}>
                          <td className="mono small">{o.fileName}</td>
                          <td className="small">{o.diskMode === 'independent_nonpersistent' ? 'Source disk of another VM' : 'Temporary vdisk (file stays)'}</td>
                          <td className="num">{o.capacityBytes ? fmtGiB(o.capacityBytes) : ''}</td>
                          <td className="row-actions">
                            <button type="button" className="btn small" disabled={!!busy} onClick={() => detachOrphan(o.sourceId, o.fileName)}>{busy === o.fileName ? 'Detaching...' : 'Detach'}</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>

          <LimitsSection />
        </div>
      )}
    </>
  );
}

const LIMITS: Array<{ key: keyof EngineSettings; label: string; unit: string; hint: string }> = [
  { key: 'stallMinutes', label: 'Fail a wait after no change for', unit: 'min', hint: 'Provisioning and start waits fail only when VME and the HVM host show no progress for this long.' },
  { key: 'provisionBaseMinutes', label: 'Provisioning limit, base', unit: 'min', hint: 'Upper bound for a provisioning wait, plus the value below per 100 GB of OS disk.' },
  { key: 'provisionPer100GBMinutes', label: 'Provisioning limit, per 100 GB of OS disk', unit: 'min', hint: 'VME copies the image before the instance starts. Calibrate with a lab run.' },
  { key: 'hostRunningGraceMinutes', label: 'Continue when the VM runs on the host for', unit: 'min', hint: 'VME can stay in "Finalizing" while the VM already runs. Must be shorter than the base limit.' },
  { key: 'dataCopyHours', label: 'Limit for writing one data disk', unit: 'h', hint: 'A 9 TB disk at 400 Mb/s needs about 50 h.' },
  { key: 'datastoreFloorPercent', label: 'Temp disk must leave free on its datastore', unit: '%', hint: 'The job is blocked before it starts when the estimate would go below this.' },
  { key: 'datastoreStopPercent', label: 'Stop the convert when free space drops below', unit: '%', hint: 'Checked every minute while the temp disk fills. Lower than the floor above.' },
];

/** Engine limits: waits fail on no progress, not after a fixed time; space floors protect the other VMs on a datastore. */
function LimitsSection() {
  const [data, setData] = useState<{ settings: EngineSettings; defaults: EngineSettings } | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [keep, setKeep] = useState(true);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  const fill = (d: { settings: EngineSettings; defaults: EngineSettings }) => {
    setData(d);
    setForm(Object.fromEntries(LIMITS.map((l) => [l.key, String(d.settings[l.key])])));
    setKeep(d.settings.keepTempDiskOnFailure);
  };
  useEffect(() => { api.get<{ settings: EngineSettings; defaults: EngineSettings }>('/api/settings/engine').then(fill).catch((e) => setErr(e.message)); }, []);
  const save = async (body: Record<string, unknown>) => {
    setSaving(true); setErr(''); setMsg('');
    try { fill(await api.put('/api/settings/engine', body)); setMsg('Saved. New limits apply to the next wait or job.'); }
    catch (x) { setErr((x as Error).message); }
    finally { setSaving(false); }
  };
  return (
    <section className="panel span-all" aria-labelledby="w-limits">
      <h2 className="panel-title" id="w-limits">Job limits</h2>
      {!data && !err && <Loading>Loading limits...</Loading>}
      {err && <Notice tone="bad">{err}</Notice>}
      {msg && <Notice tone="ok" role="status">{msg}</Notice>}
      {data && (
        <form onSubmit={(e) => { e.preventDefault(); void save({ ...Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)])), keepTempDiskOnFailure: keep }); }}>
          <div className="form-grid two">
            {LIMITS.map((l) => (
              <Field key={l.key} label={`${l.label} (${l.unit})`} hint={`${l.hint} Default ${data.defaults[l.key]}.`}>
                <input type="number" inputMode="numeric" min={0} value={form[l.key] ?? ''} onChange={(e) => setForm({ ...form, [l.key]: e.target.value })} required />
              </Field>
            ))}
          </div>
          <label className="check"><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep the converted files when a job fails after the convert, so it can resume</label>
          <div className="actions start">
            <button type="submit" className="btn primary small" disabled={saving}>{saving ? 'Saving...' : 'Save limits'}</button>
            <button type="button" className="btn small quiet" disabled={saving} onClick={() => void save({ ...data.defaults })}>Back to defaults</button>
          </div>
        </form>
      )}
    </section>
  );
}

const KIND_TITLE: Record<KitKind, string> = { kit: 'Precheck kit', virtio: 'Windows drivers (virtio-win)' };

/**
 * Kit scripts and virtio-win versions. Uploads are kept side by side and never become active by themselves,
 * so switching back is one click.
 */
function KitSection() {
  const [state, setState] = useState<KitState | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [removing, setRemoving] = useState<KitVersion | null>(null);
  const [inputKey, setInputKey] = useState(0);

  const load = useCallback(() => {
    setLoadErr('');
    api.get<KitState>('/api/kit').then(setState).catch((e) => setLoadErr(e.message));
  }, []);
  useEffect(load, [load]);

  const send = async () => {
    if (!file) return;
    setBusy('upload'); setMsg(null);
    try {
      const r = await api.upload<{ added: Array<{ kind: KitKind; version: KitVersion; existed: boolean }>; state: KitState }>(
        `/api/kit/upload?name=${encodeURIComponent(file.name)}&label=${encodeURIComponent(label)}`, file);
      setState(r.state);
      setMsg({
        ok: true,
        text: r.added.map((a) => a.existed
          ? `${a.version.label} is already here (same files).`
          : `${a.version.label} added to ${KIND_TITLE[a.kind]}. Not in use yet: click "Use this version" when you want it.`).join(' '),
      });
      setFile(null); setLabel(''); setInputKey((k) => k + 1);
    } catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };

  const act = async (key: string, fn: () => Promise<KitState>, done: string) => {
    setBusy(key); setMsg(null);
    try { setState(await fn()); setMsg({ ok: true, text: done }); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };

  const versionList = (kind: KitKind) => {
    const list = state?.[kind] ?? [];
    const activeId = state?.activeIds[kind];
    return (
      <div className="kit-kind">
        <h3 className="option-title" id={`kit-${kind}`}>{KIND_TITLE[kind]}</h3>
        <ul className="version-list" aria-labelledby={`kit-${kind}`}>
          {list.map((v) => {
            const inUse = v.id === activeId;
            return (
              <li key={v.id} className={inUse ? 'in-use' : ''}>
                <div className="version-text">
                  <strong>{v.label}</strong>
                  <span className="muted small">
                    {v.source === 'bundled' ? 'Comes with the app' : `Uploaded ${v.addedAt ? timeShort(v.addedAt) : ''}`}
                    {kind === 'kit' ? `, ${v.files.length} script${v.files.length === 1 ? '' : 's'}` : ''}
                    {v.note ? `. ${v.note}` : ''}
                  </span>
                </div>
                {inUse ? <Tag tone="ok">In use</Tag> : (
                  <div className="version-actions">
                    <button type="button" className="btn small" disabled={!!busy || (v.source === 'bundled' && !v.files.length)}
                      onClick={() => act(`use-${v.id}`, () => api.post<KitState>(`/api/kit/${kind}/${v.id}/activate`), `${v.label} is now in use. New jobs and Toolkit runs use it.`)}>
                      {busy === `use-${v.id}` ? 'Switching...' : 'Use this version'}
                    </button>
                    {v.source === 'upload' && (
                      <button type="button" className="btn small quiet" disabled={!!busy} onClick={() => setRemoving(v)}>Remove</button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <section className="panel span-all" aria-labelledby="w-kit">
      <h2 className="panel-title" id="w-kit">Precheck kit and Windows drivers</h2>
      <p className="muted small">
        What runs inside the VMs and on the HVM node. A newer kit or driver package is added next to the current one; it is used only after you pick it, and the earlier versions stay here to switch back.
      </p>

      <div className="kit-upload">
        <Field label="File" hint="The kit as a .zip, one kit script, or virtio-win-guest-tools.exe.">
          <input key={inputKey} type="file" accept=".zip,.sh,.ps1,.exe" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setMsg(null); }} />
        </Field>
        <Field label="Version name (optional)" hint="Read from the file when empty, for example Kit 1.2 or virtio-win 0.1.285.">
          <input value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} placeholder="Kit 1.2" />
        </Field>
        <button type="button" className="btn primary" disabled={!file || !!busy} onClick={send}>{busy === 'upload' ? 'Uploading...' : 'Upload'}</button>
      </div>
      {msg && <Notice tone={msg.ok ? 'ok' : 'bad'}>{msg.text}</Notice>}
      {loadErr && <Notice tone="bad" title="Could not read the kit versions">{loadErr} <button type="button" className="btn small" onClick={load}>Try again</button></Notice>}
      {!state && !loadErr && <Loading>Reading the kit versions...</Loading>}

      {state && (
        <>
          <div className="kit-kinds">{versionList('kit')}{versionList('virtio')}</div>
          <h3 className="option-title spaced">In use now</h3>
          <div className="table-wrap">
            <table className="grid kit-files">
              <thead><tr><th>What it does</th><th>Runs</th><th>Version</th><th>Status</th></tr></thead>
              <tbody>
                {state.files.map((f) => (
                  <tr key={f.file}>
                    <td>{f.purpose}</td>
                    <td className="small">{f.where}</td>
                    <td className="small">{f.from}</td>
                    <td>{f.present ? <Tag tone="ok">Ready</Tag> : <Tag tone="bad">Missing</Tag>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {removing && (
        <Dialog title={`Remove ${removing.label}?`} onClose={() => setRemoving(null)}>
          <p>The files of this version are deleted from the worker. Jobs that already ran keep the version name in their report.</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setRemoving(null)}>Keep it</button>
            <button type="button" className="btn danger" onClick={() => { const v = removing; setRemoving(null); void act(`rm-${v.id}`, () => api.del<KitState>(`/api/kit/${v.kind}/${v.id}`), `${v.label} removed.`); }}>Remove</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
