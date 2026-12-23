import { useCallback, useEffect, useState } from 'react';
import { api, fmtGiB, sourceLabel, timeShort, type DatastoreAccess, type DiskLease, type StatusInfo, type VcDatastore } from '../api';
import { Checks, CopyBlock, Dialog, Empty, Field, Loading, Notice, Segmented, Tag, Usage } from '../ui';
import type { WorkerInfo } from './Worker';
import { PageHead } from './Wizard';

interface DsRow extends VcDatastore {
  access: DatastoreAccess | null;
  mount: { mounted: boolean; source?: string; fstab: string | null } | null;
  missing?: boolean;
}

interface FsStats { path: string; exists: boolean; writable: boolean; freeBytes?: number; totalBytes?: number }
interface WorkNfs { nfsSource: string; mountPath: string; mountOptions?: string; mounted: boolean; fstab: string }
interface WorkSmb { source: string; mountPath: string; username: string; domain?: string; mountOptions?: string; hasPassword: boolean; mounted: boolean; fstab: string }

interface DsResponse {
  datastores: DsRow[];
  workDir: FsStats;
  workNfs: WorkNfs | null;
  runningAsRoot: boolean;
  defaultNfsOptions: string;
  defaultWorkNfsOptions: string;
  workSmb: WorkSmb | null;
  defaultSmbOptions: string;
}

interface TestResult { ok: boolean; checks: Array<{ ok: boolean; label: string; detail?: string }> }

const NFS_TYPES = new Set(['NFS', 'NFS41']);
const UNSUPPORTED = new Set(['VSAN', 'VVOL']);

export function Storage({ status, onChanged }: { status: StatusInfo | null; onChanged: () => void }) {
  const sources = status?.connections.sources ?? [];
  const [sourceId, setSourceId] = useState('');
  const sid = sources.some((s) => s.id === sourceId) ? sourceId : sources.find((s) => s.kind === 'vcenter')?.id ?? sources[0]?.id ?? '';
  const [data, setData] = useState<DsResponse | null>(null);
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState<DsRow | null>(null);
  const [editWork, setEditWork] = useState(false);

  const load = useCallback(() => {
    if (!sid) return;
    setErr('');
    api.get<DsResponse>(`/api/datastores?source=${encodeURIComponent(sid)}`).then(setData).catch((e) => setErr(e.message));
  }, [sid]);
  useEffect(load, [load]);

  if (status && !sources.length) {
    return (
      <>
        <PageHead title="Storage" />
        <Empty title="No sources yet" action={<a className="btn primary" href="#/connections">Set up connections</a>}>Datastores are read from vCenter or an ESXi host.</Empty>
      </>
    );
  }

  return (
    <>
      <PageHead title="Storage" lead="Where temporary files live during a migration, and how the worker reads disks from each datastore."
        actions={<button type="button" className="btn small" onClick={() => { load(); onChanged(); }}>Reload</button>} />
      {err && <Notice tone="bad" title="Could not load datastores">{err}</Notice>}
      {!data && !err && <Loading>Loading datastores...</Loading>}

      {data && (
        <div className="cols">
          <WorkFolder data={data} onEdit={() => setEditWork(true)} />
          <TempDisk status={status} onChanged={onChanged} />
        </div>
      )}

      {data && (
        <section className="panel" aria-labelledby="ds-title">
          <div className="panel-head">
            <h2 className="panel-title" id="ds-title">Source datastores</h2>
            {sources.length > 1 && (
              <Field label="Source" className="inline">
                <select value={sid} onChange={(e) => { setSourceId(e.target.value); setData(null); }}>
                  {sources.map((s) => <option key={s.id} value={s.id}>{sourceLabel(s)}</option>)}
                </select>
              </Field>
            )}
          </div>
          <p className="muted small">
            NFS datastores can be mounted read-only on the worker so disks are read in place, with no download. Other datastores are read with HotAdd, Stream or Export, as chosen in New migration.
          </p>
          {!data.runningAsRoot && <Notice tone="warn">The server is not running as root. Mount shows the command to run by hand instead.</Notice>}
          <div className="table-wrap">
            <table className="grid">
              <thead><tr><th>Datastore</th><th>Type</th><th>Used</th><th>Read method</th><th aria-label="Actions" /></tr></thead>
              <tbody>
                {data.datastores.map((d) => (
                  <tr key={d.name}>
                    <td className="strong">{d.name}{d.missing && <> <Tag tone="warn">not in this source</Tag></>}</td>
                    <td>{d.type}</td>
                    <td>{d.capacityBytes ? <Usage used={d.capacityBytes - (d.freeBytes ?? 0)} total={d.capacityBytes} label={`${fmtGiB(d.capacityBytes - (d.freeBytes ?? 0))} of ${fmtGiB(d.capacityBytes)}`} /> : <span className="muted">unknown</span>}</td>
                    <td>
                      {UNSUPPORTED.has(d.type) ? <span className="muted">Not supported by this tool</span>
                        : d.access?.mode === 'mount'
                          ? <>Mount <span className="mono small">{d.access.mountPath}</span> <Tag tone={d.mount?.mounted ? 'ok' : 'warn'}>{d.mount?.mounted ? 'mounted' : 'not mounted'}</Tag></>
                          : <span>Follows the transfer mode</span>}
                    </td>
                    <td className="row-actions">
                      {!UNSUPPORTED.has(d.type) && <button type="button" className="btn small quiet" onClick={() => setEditing(d)}>Configure</button>}
                    </td>
                  </tr>
                ))}
                {data.datastores.length === 0 && <tr><td colSpan={5} className="muted pad">The source returned no datastores.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <Leftovers onChanged={onChanged} />

      {editWork && data && <WorkDirDialog data={data} onClose={() => setEditWork(false)} onSaved={() => { setEditWork(false); load(); onChanged(); }} />}
      {editing && data && <AccessDialog row={editing} sourceId={sid} defaults={data.defaultNfsOptions} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </>
  );
}

function WorkFolder({ data, onEdit }: { data: DsResponse; onEdit: () => void }) {
  const stats = data.workDir;
  const share = data.workSmb
    ? { label: `SMB ${data.workSmb.source.replace(/\//g, '\\')}`, mounted: data.workSmb.mounted }
    : data.workNfs ? { label: `NFS ${data.workNfs.nfsSource}`, mounted: data.workNfs.mounted } : null;
  const used = stats.totalBytes && stats.freeBytes !== undefined ? stats.totalBytes - stats.freeBytes : 0;
  return (
    <section className="panel" aria-labelledby="wf-title">
      <div className="panel-head">
        <h2 className="panel-title" id="wf-title">Work folder</h2>
        <button type="button" className="btn small" onClick={onEdit}>Edit</button>
      </div>
      <p className="muted small">Downloaded VMDKs (Export mode) and converted qcow2 files stay here until the job finishes.</p>
      <p className="mono path">{stats.path}</p>
      {share && <p className="small">{share.label} <Tag tone={share.mounted ? 'ok' : 'bad'}>{share.mounted ? 'mounted' : 'not mounted'}</Tag></p>}
      {stats.totalBytes
        ? <Usage used={used} total={stats.totalBytes} label={`${fmtGiB(stats.freeBytes ?? 0)} free of ${fmtGiB(stats.totalBytes)}`} />
        : <p className="error-text small">The folder cannot be read.</p>}
      {stats.exists && !stats.writable && <p className="error-text small">The server cannot write to this folder.</p>}
    </section>
  );
}

function TempDisk({ status, onChanged }: { status: StatusInfo | null; onChanged: () => void }) {
  const [worker, setWorker] = useState<WorkerInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.get<WorkerInfo>('/api/worker').then(setWorker).catch((e) => setErr(e.message)); }, []);
  const current = status?.tempDiskDatastore ?? '';
  const choices = [...new Set((worker?.sources ?? []).flatMap((s) => s.hostDatastores ?? []))].sort();
  const anyWorker = (worker?.sources ?? []).some((s) => s.found && !s.error);

  const save = async (ds: string) => {
    setBusy(true); setErr('');
    try { await api.put('/api/worker/tempdisk', { datastore: ds || null }); onChanged(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };

  return (
    <section className="panel" aria-labelledby="td-title">
      <div className="panel-head">
        <h2 className="panel-title" id="td-title">Temporary vdisk</h2>
        <Tag tone={current ? 'ok' : 'neutral'}>{current ? 'Active' : 'Not used'}</Tag>
      </div>
      <p className="muted small">
        When the work folder is too small, the tool creates a thin disk on this datastore, attaches it to the worker VM, and deletes it when the job finishes.
      </p>
      {!worker && !err && <Loading>Checking the worker VM...</Loading>}
      {err && <Notice tone="bad">{err}</Notice>}
      {worker && !anyWorker && (
        <Notice tone="info">The worker VM has not been detected yet. Open the <a href="#/worker">Worker</a> page and click Detect.</Notice>
      )}
      {worker && anyWorker && (
        <Field label="Datastore for the temporary vdisk" hint="Only datastores visible from the host the worker runs on.">
          <select value={current} disabled={busy} onChange={(e) => save(e.target.value)}>
            <option value="">Do not use a temporary vdisk</option>
            {choices.map((d) => <option key={d} value={d}>{d}</option>)}
            {current && !choices.includes(current) && <option value={current}>{current} (not visible from the worker)</option>}
          </select>
        </Field>
      )}
    </section>
  );
}

type WorkKind = 'local' | 'smb' | 'nfs';

function WorkDirDialog({ data, onClose, onSaved }: { data: DsResponse; onClose: () => void; onSaved: () => void }) {
  const { workDir: stats, workNfs: nfs, workSmb: smb } = data;
  const savedMount = smb?.mountPath ?? nfs?.mountPath;
  const [kind, setKind] = useState<WorkKind>(smb ? 'smb' : nfs ? 'nfs' : 'local');
  const [localPath, setLocalPath] = useState(savedMount ? '/var/lib/vme-migrator/work' : stats.path);
  const [mountPath, setMountPath] = useState(savedMount ?? '/mnt/vmm-work');
  const [subdir, setSubdir] = useState(savedMount ? stats.path.slice(savedMount.length).replace(/^\/+/, '') : 'vme-migrator-work');
  const [mountOptions, setMountOptions] = useState(smb?.mountOptions ?? nfs?.mountOptions ?? '');
  const [nfsSource, setNfsSource] = useState(nfs?.nfsSource ?? '');
  const [smbSource, setSmbSource] = useState(smb ? smb.source.replace(/\//g, '\\') : '');
  const [username, setUsername] = useState(smb?.username ?? '');
  const [password, setPassword] = useState('');
  const [domain, setDomain] = useState(smb?.domain ?? '');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string; command?: string } | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);

  const cleanMount = mountPath.replace(/\/+$/, '');
  const finalPath = kind === 'local' ? localPath : `${cleanMount}${subdir ? '/' + subdir.replace(/^\/+|\/+$/g, '') : ''}`;
  const nfsBody = { nfsSource, mountPath: cleanMount, mountOptions: mountOptions || undefined };
  const smbBody = { source: smbSource, mountPath: cleanMount, username, password: password || undefined, domain: domain || undefined, mountOptions: mountOptions || undefined };
  const fstab = kind === 'smb' ? smb?.fstab : kind === 'nfs' ? nfs?.fstab : undefined;
  const mountedNow = kind === 'smb' ? smb?.mounted && smb.mountPath === cleanMount : kind === 'nfs' ? nfs?.mounted && nfs.mountPath === cleanMount : false;

  // keepMsg: a test run must not hide the result of the Mount click before it.
  const act = async (name: string, fn: () => Promise<void>, keepMsg = false) => {
    setBusy(name); if (!keepMsg) setMsg(null);
    try { await fn(); } catch (x) { setMsg({ ok: false, text: (x as Error).message }); } finally { setBusy(''); }
  };

  return (
    <Dialog title="Work folder" onClose={onClose} wide>
      <Segmented label="Work folder location" value={kind} onChange={(k) => { setKind(k); setTest(null); setMsg(null); setMountOptions(''); }}
        options={[['local', 'Worker disk'], ['smb', 'Windows share (SMB)'], ['nfs', 'NFS']]} />

      {kind === 'local' && (
        <Field label="Folder path"><input value={localPath} onChange={(e) => setLocalPath(e.target.value)} placeholder="/var/lib/vme-migrator/work" /></Field>
      )}
      {kind === 'smb' && (
        <>
          <p className="muted small">A folder shared from Windows (Properties, Sharing tab). Mounted read-write on the worker.</p>
          <Field label="Share address"><input value={smbSource} onChange={(e) => setSmbSource(e.target.value)} placeholder="\\10.12.130.222\Backups" /></Field>
          <div className="form-grid two">
            <Field label="Windows username"><input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" placeholder="Windows user name" /></Field>
            <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={smb?.hasPassword ? 'Saved. Type to replace.' : ''} /></Field>
            <Field label="Domain or PC name (optional)" hint="The part of whoami before the \, for example GNS3LAB."><input value={domain} onChange={(e) => setDomain(e.target.value)} /></Field>
            <Field label="Mount options"><input value={mountOptions} onChange={(e) => setMountOptions(e.target.value)} placeholder={data.defaultSmbOptions} /></Field>
          </div>
        </>
      )}
      {kind === 'nfs' && (
        <>
          <p className="muted small">An NFS export from a NAS or Linux server, mounted read-write. If the export is also used as a datastore, use a dedicated subfolder.</p>
          <Field label="NFS source (server:/export)"><input value={nfsSource} onChange={(e) => setNfsSource(e.target.value)} placeholder="10.10.1.30:/vol/migration" /></Field>
          <Field label="Mount options"><input value={mountOptions} onChange={(e) => setMountOptions(e.target.value)} placeholder={data.defaultWorkNfsOptions} /></Field>
        </>
      )}
      {kind !== 'local' && (
        <div className="form-grid two">
          <Field label="Mount path on the worker"><input value={mountPath} onChange={(e) => setMountPath(e.target.value)} /></Field>
          <Field label="Subfolder"><input value={subdir} onChange={(e) => setSubdir(e.target.value)} /></Field>
        </div>
      )}
      <p className="small">Work folder: <span className="mono">{finalPath}</span> {mountedNow && <Tag tone="ok">mounted</Tag>}</p>

      <div className="actions start">
        {kind === 'smb' && (
          <button type="button" className="btn small" disabled={!!busy || !smbSource || !username}
            onClick={() => act('mount', async () => {
              const r = await api.post<{ ok: boolean; message: string; command?: string }>('/api/settings/workdir/mount-smb', smbBody);
              setMsg({ ok: r.ok, text: r.message, command: r.command });
            })}>{busy === 'mount' ? 'Mounting...' : 'Mount'}</button>
        )}
        {kind === 'nfs' && (
          <button type="button" className="btn small" disabled={!!busy || !nfsSource}
            onClick={() => act('mount', async () => {
              const r = await api.post<{ ok: boolean; message: string; command: string }>('/api/settings/workdir/mount', nfsBody);
              setMsg({ ok: r.ok, text: r.message, command: r.ok ? undefined : r.command });
            })}>{busy === 'mount' ? 'Mounting...' : 'Mount'}</button>
        )}
        <button type="button" className="btn small" disabled={!!busy}
          onClick={() => act('test', async () => {
            setTest(await api.post<TestResult>('/api/settings/workdir/test', { path: finalPath, mountPath: kind === 'local' ? undefined : cleanMount }));
          }, true)}>{busy === 'test' ? 'Writing test file...' : 'Test write and speed'}</button>
        {kind !== 'local' && mountedNow && (
          <button type="button" className="btn small quiet" disabled={!!busy}
            onClick={() => act('umount', async () => {
              const r = await api.post<{ ok: boolean; message: string }>('/api/settings/workdir/unmount', { mountPath: cleanMount });
              setMsg({ ok: r.ok, text: r.message });
            })}>Unmount</button>
        )}
      </div>

      {msg && (
        <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">
          <p>{msg.text}</p>
          {msg.command && <CopyBlock text={msg.command} />}
        </Notice>
      )}
      {test && <Checks items={test.checks} />}
      {fstab && (
        <details className="advanced">
          <summary>Keep the mount after a reboot</summary>
          <p className="hint">Add this line to <code>/etc/fstab</code> on the worker:</p>
          <CopyBlock text={fstab} />
        </details>
      )}

      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!!busy}
          onClick={() => act('save', async () => {
            await api.put('/api/settings/workdir', { path: finalPath, nfs: kind === 'nfs' ? nfsBody : undefined, smb: kind === 'smb' ? smbBody : undefined });
            onSaved();
          })}>Use this folder</button>
      </div>
    </Dialog>
  );
}

function AccessDialog({ row, sourceId, defaults, onClose, onSaved }: { row: DsRow; sourceId: string; defaults: string; onClose: () => void; onSaved: () => void }) {
  const isNfs = NFS_TYPES.has(row.type);
  const slug = row.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const [mode, setMode] = useState<'vcenter' | 'mount'>(row.access?.mode ?? 'vcenter');
  const [mountPath, setMountPath] = useState(row.access?.mountPath ?? `/mnt/${slug}`);
  const [nfsSource, setNfsSource] = useState(row.access?.nfsSource ?? '');
  const [mountOptions, setMountOptions] = useState(row.access?.mountOptions ?? '');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string; command?: string } | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);

  const body = { mode, mountPath, nfsSource: nfsSource || undefined, mountOptions: mountOptions || undefined, source: sourceId };
  const enc = encodeURIComponent(row.name);
  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name); setMsg(null);
    try { await fn(); } catch (x) { setMsg({ ok: false, text: (x as Error).message }); } finally { setBusy(''); }
  };

  return (
    <Dialog title={`Read method: ${row.name}`} onClose={onClose}>
      <Segmented label="Read method" value={mode} onChange={setMode}
        options={[['vcenter', 'Follow the transfer mode'], ['mount', 'Read from an NFS mount']]} disabled={!isNfs && mode === 'vcenter'} />
      {mode === 'vcenter' && (
        <p className="muted small">
          Disks are read with HotAdd, Stream or Export, as chosen in New migration.
          {!isNfs && ` A ${row.type} datastore cannot be mounted by the worker directly.`}
        </p>
      )}
      {mode === 'mount' && (
        <>
          <p className="muted small">The worker mounts the same NFS export ESXi uses, read-only. qemu-img reads the disks straight from it.</p>
          <Field label="NFS source (server:/export)" hint="Match the datastore configuration in ESXi. Leave empty if you already mounted it by hand.">
            <input value={nfsSource} onChange={(e) => setNfsSource(e.target.value)} placeholder="10.10.1.20:/vol/nfs_ds01" />
          </Field>
          <div className="form-grid two">
            <Field label="Mount path on the worker"><input value={mountPath} onChange={(e) => setMountPath(e.target.value)} /></Field>
            <Field label="Mount options" hint="The ro option is required. For NFS 4.1, change vers=3 to vers=4.1."><input value={mountOptions} onChange={(e) => setMountOptions(e.target.value)} placeholder={defaults} /></Field>
          </div>
          <div className="actions start">
            <button type="button" className="btn small" disabled={!!busy || !nfsSource}
              onClick={() => act('mount', async () => {
                const r = await api.post<{ ok: boolean; message: string; command: string }>(`/api/datastores/${enc}/mount`, body);
                setMsg({ ok: r.ok, text: r.message, command: r.ok ? undefined : r.command });
              })}>{busy === 'mount' ? 'Mounting...' : 'Mount'}</button>
            <button type="button" className="btn small" disabled={!!busy}
              onClick={() => act('test', async () => { setTest(await api.post<TestResult>(`/api/datastores/${enc}/test`, body)); })}>
              {busy === 'test' ? 'Testing...' : 'Test access'}</button>
            {row.mount?.mounted && (
              <button type="button" className="btn small quiet" disabled={!!busy}
                onClick={() => act('umount', async () => {
                  const r = await api.post<{ ok: boolean; message: string }>(`/api/datastores/${enc}/unmount`, body);
                  setMsg({ ok: r.ok, text: r.message });
                })}>Unmount</button>
            )}
          </div>
          {test && <Checks items={test.checks} />}
          {row.mount?.fstab && (
            <details className="advanced">
              <summary>Keep the mount after a reboot</summary>
              <CopyBlock text={row.mount.fstab} />
            </details>
          )}
        </>
      )}
      {msg && (
        <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">
          <p>{msg.text}</p>
          {msg.command && <CopyBlock text={msg.command} />}
        </Notice>
      )}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!!busy}
          onClick={() => act('save', async () => { await api.put(`/api/datastores/${enc}`, body); onSaved(); })}>Save</button>
      </div>
    </Dialog>
  );
}

interface CleanupResponse {
  workRoot: string;
  folders: Array<{ jobId: string; path: string; bytes: number; modified: string; deletable: boolean; job: { vmName: string; status: string; endedAt?: string } | null }>;
  images: Array<{ id: number; name: string; sizeBytes?: number; createdAt?: string; jobId: string; vmeId?: string; vmeName?: string; job: { vmName: string; status: string; instanceId?: number; instanceStatus?: string } | null }>;
  imagesError: string;
  leases: DiskLease[];
}

const JOB_STATUS: Record<string, string> = { running: 'running', syncing: 'syncing', queued: 'queued', done: 'done', failed: 'failed', cancelled: 'cancelled' };

/** Files and images a migration leaves behind, with explicit, confirmed removal. */
function Leftovers({ onChanged }: { onChanged: () => void }) {
  const [data, setData] = useState<CleanupResponse | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState<{ title: string; body: string; run: () => Promise<unknown> } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // With more than one VME Manager, each image says which one holds it.
  const multiVme = new Set((data?.images ?? []).map((i) => i.vmeId)).size > 1;

  const load = useCallback(() => {
    setErr('');
    api.get<CleanupResponse>('/api/cleanup').then(setData).catch((e) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  const act = async (key: string, fn: () => Promise<unknown>, okText: string) => {
    setBusy(key); setMsg(null);
    try { await fn(); setMsg({ ok: true, text: okText }); load(); onChanged(); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); setConfirm(null); }
  };

  const failedFolders = (data?.folders ?? []).filter((f) => f.deletable && f.job?.status !== 'done');
  const folderBytes = (data?.folders ?? []).reduce((s, f) => s + f.bytes, 0);

  return (
    <section className="panel" aria-labelledby="lo-title">
      <div className="panel-head">
        <h2 className="panel-title" id="lo-title">Migration leftovers</h2>
        <button type="button" className="btn small" onClick={load} disabled={!!busy}>Reload</button>
      </div>
      <p className="muted small">
        Folders of failed or cancelled jobs are kept for troubleshooting, and uploaded virtual images stay in VME after the instance is created. Delete them here once you no longer need them. Only files and images this tool created can be deleted.
      </p>
      {err && <Notice tone="bad" title="Could not load migration leftovers">{err}</Notice>}
      {!data && !err && <Loading>Checking the work folder and images in VME...</Loading>}
      {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}

      {data && (
        <>
          <div className="panel-head">
            <h3>Job folders in {data.workRoot} {data.folders.length > 0 && <span className="muted small">({fmtGiB(folderBytes)})</span>}</h3>
            {failedFolders.length > 0 && (
              <button type="button" className="btn small" disabled={!!busy} onClick={() => setConfirm({
                title: `Delete ${failedFolders.length} failed or cancelled job folders?`,
                body: 'VMDK and qcow2 files left by failed or cancelled jobs are deleted from the work folder. Folders of successful jobs (keep-files option) are not touched.',
                run: () => act('purge', () => api.post('/api/cleanup/folders/purge'), 'Failed and cancelled job folders deleted.'),
              })}>Delete all failed or cancelled</button>
            )}
          </div>
          {data.folders.length === 0 ? <p className="muted">The work folder is clean.</p> : (
            <div className="table-wrap">
              <table className="grid">
                <thead><tr><th>Job</th><th>VM</th><th>Job status</th><th className="num">Size</th><th>Modified</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {data.folders.map((f) => (
                    <tr key={f.jobId}>
                      <td><a className="mono" href={`#/jobs/${f.jobId}`}>{f.jobId}</a></td>
                      <td>{f.job?.vmName ?? <span className="muted">job deleted</span>}</td>
                      <td>{f.job ? JOB_STATUS[f.job.status] ?? f.job.status : ''}</td>
                      <td className="num">{fmtGiB(f.bytes)}</td>
                      <td className="small">{timeShort(f.modified)}</td>
                      <td className="row-actions">
                        {f.deletable
                          ? <button type="button" className="btn small quiet" disabled={!!busy} onClick={() => setConfirm({
                            title: `Delete job folder ${f.jobId}?`,
                            body: `${f.path} and its contents (${fmtGiB(f.bytes)}) are deleted permanently.`,
                            run: () => act(f.jobId, () => api.del(`/api/cleanup/folders/${f.jobId}`), `Folder ${f.jobId} deleted.`),
                          })}>Delete</button>
                          : <span className="muted small">job running</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3>Virtual images in VME</h3>
          {data.imagesError && <Notice tone="warn" title="Could not read images in VME">{data.imagesError}</Notice>}
          {!data.imagesError && data.images.length === 0 && <p className="muted">No migration images in VME.</p>}
          {data.images.length > 0 && (
            <>
              <Notice tone="warn">
                Try this in a lab first: delete one image, then power its instance off and on from VME. If VME uses the image as the base of the instance disk (linked clone), the instance can break once the image is gone.
              </Notice>
              <div className="table-wrap">
                <table className="grid">
                  <thead><tr><th>Image</th><th>VM</th><th>Instance</th><th className="num">Size</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {data.images.map((i) => (
                      <tr key={`${i.vmeId ?? ''}-${i.id}`}>
                        <td className="mono small">{i.name} <span className="muted">#{i.id}</span>{i.vmeName && multiVme ? <span className="block muted">{i.vmeName}</span> : null}</td>
                        <td>{i.job?.vmName ?? <span className="muted">job deleted</span>}</td>
                        <td>{i.job?.instanceId ? <>#{i.job.instanceId} {i.job.instanceStatus && <Tag tone={i.job.instanceStatus === 'running' ? 'ok' : 'neutral'}>{i.job.instanceStatus}</Tag>}</> : <span className="muted">none yet</span>}</td>
                        <td className="num">{i.sizeBytes ? fmtGiB(i.sizeBytes) : ''}</td>
                        <td className="row-actions">
                          <button type="button" className="btn small quiet" disabled={!!busy} onClick={() => setConfirm({
                            title: `Delete image ${i.name}?`,
                            body: i.job?.status === 'running' || i.job?.status === 'queued' || i.job?.status === 'syncing' ? 'The job that owns this image is still running.' : 'The image is deleted from VME Manager. Instances already created from it are not deleted.',
                            run: () => act(`img${i.id}`, () => api.del(`/api/cleanup/images/${i.id}${i.vmeId ? `?vme=${encodeURIComponent(i.vmeId)}` : ''}`), `Image ${i.name} deleted from ${i.vmeName ?? 'VME'}.`),
                          })}>Delete</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {data.leases.length > 0 && (
            <Notice tone="warn" title={`${data.leases.length} disk(s) still attached to the worker VM`}>
              Detach them on the <a href="#/worker">Worker</a> page.
            </Notice>
          )}
        </>
      )}

      {confirm && (
        <Dialog title={confirm.title} onClose={() => setConfirm(null)}>
          <p>{confirm.body}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn danger" disabled={!!busy} onClick={() => { void confirm.run(); }}>{busy ? 'Deleting...' : 'Delete'}</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
