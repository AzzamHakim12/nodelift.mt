import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fmtGiB, type ImportItem, type ImportSpec, type ImportsInfo, type PublicImportShare } from '../api';
import { Dialog, Empty, Field, Loading, Notice, Segmented, Tag, Usage } from '../ui';
import { PageHead } from './Wizard';

const KIND_LABEL: Record<ImportItem['kind'], string> = { ova: 'OVA', ovf: 'OVF', vmdk: 'VMDK' };
// Pieces of 32 MiB: small enough to resend quickly after a dropped connection, large enough to keep the link busy.
const PIECE = 32 * 1024 * 1024;

interface Sending {
  file: File;
  id?: string;
  sent: number;
  state: 'sending' | 'paused' | 'finishing' | 'failed';
  error?: string;
  rate?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmtRate = (bps?: number) => (bps ? `${(bps / 1024 / 1024).toFixed(0)} MB/s` : '');

export function Imports({ onChanged }: { onChanged: () => void }) {
  const [info, setInfo] = useState<ImportsInfo | null>(null);
  const [err, setErr] = useState('');
  const [sending, setSending] = useState<Sending | null>(null);
  const [queue, setQueue] = useState<File[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [specFor, setSpecFor] = useState<ImportItem | null>(null);
  const [deleting, setDeleting] = useState<ImportItem | null>(null);
  const [shareEdit, setShareEdit] = useState<PublicImportShare | 'new' | null>(null);
  const pause = useRef(false);
  const picker = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    api.get<ImportsInfo>('/api/imports').then((i) => { setInfo(i); setErr(''); }, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  // Sends one file in pieces at the offset the server reports, so a dropped connection or a reload loses one piece at most.
  const send = useCallback(async (file: File) => {
    pause.current = false;
    let s: Sending = { file, sent: 0, state: 'sending' };
    const show = (patch: Partial<Sending>) => { s = { ...s, ...patch }; setSending(s); };
    show({});
    try {
      const meta = await api.post<{ id: string; received: number }>('/api/imports/uploads', { name: file.name, size: file.size });
      show({ id: meta.id, sent: meta.received });
      let offset = meta.received;
      let tries = 0;
      let t0 = Date.now();
      let b0 = offset;
      while (offset < file.size) {
        if (pause.current) { show({ state: 'paused' }); return; }
        const end = Math.min(file.size, offset + PIECE);
        let res: Response | null = null;
        try {
          res = await fetch(`/api/imports/uploads/${meta.id}?offset=${offset}`, {
            method: 'PUT', body: file.slice(offset, end), headers: { 'content-type': 'application/octet-stream' }, credentials: 'same-origin',
          });
        } catch { res = null; }
        if (res?.ok) {
          offset = ((await res.json()) as { received: number }).received;
          tries = 0;
          const dt = (Date.now() - t0) / 1000;
          show({ sent: offset, rate: dt > 2 ? (offset - b0) / dt : s.rate });
          if (dt > 10) { t0 = Date.now(); b0 = offset; }
          continue;
        }
        const body = res ? await res.json().catch(() => ({})) as { error?: string; received?: number } : {};
        if (res?.status === 409 && typeof body.received === 'number') { offset = body.received; show({ sent: offset }); await sleep(500); continue; }
        if (res && res.status !== 409 && res.status < 500) throw new Error(body.error ?? `HTTP ${res.status}`);
        // Network trouble or a server restart: wait and send the same piece again.
        if (++tries > 6) throw new Error('The connection to the worker keeps dropping. The part already sent is kept: pick the same file again to continue.');
        show({ error: `Connection lost, retrying (${tries} of 6)...` });
        await sleep(2000 * tries);
        show({ error: undefined });
      }
      show({ state: 'finishing', sent: file.size });
      const done = await api.post<{ item: ImportItem | null }>(`/api/imports/uploads/${meta.id}/finish`);
      setSending(null);
      setMsg(done.item?.problem
        ? { ok: false, text: `${file.name} is uploaded, but cannot be migrated as it is: ${done.item.problem}` }
        : { ok: true, text: `${file.name} is uploaded and in the library.` });
      load();
      onChanged();
    } catch (e) {
      show({ state: 'failed', error: (e as Error).message });
      load();
    }
  }, [load, onChanged]);

  // One file at a time, in the order picked.
  useEffect(() => {
    if (sending || !queue.length) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    void send(next);
  }, [queue, sending, send]);

  const pick = (files: FileList | null) => {
    if (!files?.length) return;
    // Copied before the input is cleared: clearing it empties the same FileList.
    const picked = Array.from(files);
    setMsg(null);
    setQueue((q) => [...q, ...picked]);
    if (picker.current) picker.current.value = '';
  };

  const discard = async (id: string) => {
    try { await api.del(`/api/imports/uploads/${id}`); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    if (sending?.id === id) setSending(null);
    load();
  };

  const unfinished = (info?.uploads ?? []).filter((u) => u.id !== sending?.id);
  const usable = (info?.items ?? []).filter((i) => !i.problem).length;

  return (
    <>
      <PageHead title="Import files" lead="OVA, OVF and VMDK files to migrate without vCenter: upload them here or read them from a share, then pick Import library as the source in New migration." />
      {err && <Notice tone="bad" title="Could not load the import library">{err}</Notice>}
      {!info && !err && <Loading>Reading the import library...</Loading>}
      {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}

      {info && (
        <div className="cols">
          <section className="panel" aria-labelledby="imp-upload">
            <h2 className="panel-title" id="imp-upload">Upload from this computer</h2>
            <p className="small">
              Files go to <code>{info.dir}</code> in pieces. If the connection drops or the page is closed, pick the same file again and the upload continues where it stopped.
              {info.freeBytes !== null && <> {fmtGiB(info.freeBytes)} free there.</>}
            </p>
            <p className="small muted">For files of several hundred GB, a share is usually faster than a browser upload over Wi-Fi.</p>
            <input ref={picker} type="file" accept=".ova,.ovf,.vmdk" multiple className="sr-only" id="imp-pick" onChange={(e) => pick(e.target.files)} />
            <div className="actions start">
              <label htmlFor="imp-pick" className="btn primary" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); picker.current?.click(); } }}>Choose files</label>
              {queue.length > 0 && <span className="small muted">{queue.length} more waiting</span>}
            </div>
            <p className="hint">An OVF needs its VMDK files too: pick them together. A VMDK made of a descriptor and a -flat file needs both.</p>

            {sending && (
              <div className="upload-row" aria-live="polite">
                <Usage progress used={sending.sent} total={sending.file.size}
                  label={`${sending.file.name}: ${fmtGiB(sending.sent)} of ${fmtGiB(sending.file.size)}${sending.state === 'sending' && sending.rate ? `, ${fmtRate(sending.rate)}` : ''}${sending.state === 'finishing' ? ', checking' : ''}${sending.state === 'paused' ? ', paused' : ''}`} />
                {sending.error && <p className={sending.state === 'failed' ? 'small bad-text' : 'small muted'} role={sending.state === 'failed' ? 'alert' : undefined}>{sending.error}</p>}
                <div className="actions start">
                  {sending.state === 'sending' && <button type="button" className="btn small" onClick={() => { pause.current = true; }}>Pause</button>}
                  {(sending.state === 'paused' || sending.state === 'failed') && <button type="button" className="btn small" onClick={() => void send(sending.file)}>Continue</button>}
                  {sending.id && sending.state !== 'finishing' && <button type="button" className="btn small quiet" onClick={() => void discard(sending.id!)}>Cancel upload</button>}
                  {!sending.id && sending.state === 'failed' && <button type="button" className="btn small quiet" onClick={() => setSending(null)}>Close</button>}
                </div>
              </div>
            )}

            {unfinished.length > 0 && (
              <div className="upload-unfinished">
                <p className="option-title">Unfinished uploads</p>
                <ul className="plain-list">
                  {unfinished.map((u) => (
                    <li key={u.id} className="upload-row">
                      <Usage progress used={u.received} total={u.size} label={`${u.name}: ${fmtGiB(u.received)} of ${fmtGiB(u.size)}`} />
                      <div className="actions start">
                        <button type="button" className="btn small" onClick={() => picker.current?.click()} disabled={!!sending}>Pick the file to continue</button>
                        <button type="button" className="btn small quiet" onClick={() => void discard(u.id)}>Discard</button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="panel" aria-labelledby="imp-shares">
            <h2 className="panel-title" id="imp-shares">Shares</h2>
            <p className="small">An NFS export or Windows share mounted read-only on the worker. Its OVA, OVF and VMDK files appear in the library without copying.</p>
            {info.shares.length === 0 && <p className="muted small">No shares yet.</p>}
            {info.shares.length > 0 && (
              <ul className="plain-list share-list">
                {info.shares.map((x) => (
                  <li key={x.id}>
                    <span><strong>{x.name}</strong> <span className="mono small">{x.source}</span></span>
                    {x.mounted ? <Tag tone="ok">Mounted</Tag> : <Tag tone="warn">Not mounted</Tag>}
                    <span className="actions start">
                      {!x.mounted && <button type="button" className="btn small" onClick={() => api.post<{ ok: boolean; message: string }>(`/api/imports/shares/${x.id}/mount`).then((r) => { setMsg({ ok: r.ok, text: r.message }); load(); onChanged(); }, (e: Error) => setMsg({ ok: false, text: e.message }))}>Mount</button>}
                      <button type="button" className="btn small quiet" onClick={() => setShareEdit(x)}>Edit</button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="actions start"><button type="button" className="btn small" onClick={() => setShareEdit('new')}>Add a share</button></div>
          </section>

          <section className="panel span-all" aria-labelledby="imp-lib">
            <div className="panel-head">
              <h2 className="panel-title" id="imp-lib">Library</h2>
              <button type="button" className="btn small quiet" onClick={load}>Read again</button>
            </div>
            {info.items.length === 0 && (
              <Empty title="The library is empty">Upload an OVA, OVF or VMDK, or add a share that holds them.</Empty>
            )}
            {info.items.length > 0 && (
              <>
                <p className="small muted">{usable} of {info.items.length} can be migrated. Pick <strong>Import library</strong> as the source in <a href="#/migrate">New migration</a>.</p>
                <div className="table-wrap">
                  <table className="grid">
                    <thead><tr><th>VM</th><th>File</th><th>Where</th><th className="num">Size</th><th>Contents</th><th><span className="sr-only">Actions</span></th></tr></thead>
                    <tbody>
                      {info.items.map((i) => (
                        <tr key={i.id}>
                          <td><strong>{i.spec?.name ?? i.name}</strong></td>
                          <td><span className="mono small">{i.file}</span> <Tag tone="plain">{KIND_LABEL[i.kind]}</Tag>
                            {i.sha256 && <span className="sha small muted" title={i.sha256 === 'pending' ? undefined : i.sha256}>{i.sha256 === 'pending' ? 'SHA-256 being computed' : `SHA-256 ${i.sha256.slice(0, 12)}...`}</span>}
                          </td>
                          <td className="small">{i.where}</td>
                          <td className="num nowrap">{fmtGiB(i.sizeBytes)}</td>
                          <td className="small">
                            {i.problem ? <span className="bad-text">{i.problem}</span>
                              : i.summary ? `${i.summary.os}, ${i.summary.cpu} vCPU, ${(i.summary.memoryMiB / 1024).toFixed(1)} GB, ${i.summary.disks} disk${i.summary.disks === 1 ? '' : 's'} (${fmtGiB(i.summary.capacityBytes)}), ${i.summary.nics} NIC, ${i.summary.firmware}`
                              : i.spec ? <>{i.spec.os === 'windows' ? 'Windows' : 'Linux'}{i.spec.guestFullName ? ` (${i.spec.guestFullName})` : ''}, {i.spec.cpu} vCPU, {(i.spec.memoryMiB / 1024).toFixed(1)} GB, {i.spec.firmware}{!i.specSet && <> <Tag tone="warn">Check the VM settings</Tag></>}</> : ''}
                          </td>
                          <td className="nowrap">
                            {i.kind === 'vmdk' && !i.problem && <button type="button" className="btn small" onClick={() => setSpecFor(i)}>VM settings</button>}
                            {!i.shareId && <button type="button" className="btn small quiet" onClick={() => setDeleting(i)}>Delete</button>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {specFor && <SpecDialog item={specFor} onClose={() => setSpecFor(null)} onSaved={() => { setSpecFor(null); load(); }} />}
      {deleting && (
        <Dialog title={`Delete ${deleting.file}?`} onClose={() => setDeleting(null)}>
          <p>The file is removed from the worker{deleting.kind !== 'ova' ? ', with the disk files that belong to it' : ''}. Jobs that already migrated it are not affected.</p>
          <DeleteButtons item={deleting} onDone={(text, ok) => { setDeleting(null); setMsg({ ok, text }); load(); onChanged(); }} onCancel={() => setDeleting(null)} />
        </Dialog>
      )}
      {shareEdit && <ShareDialog share={shareEdit === 'new' ? null : shareEdit} onClose={() => setShareEdit(null)} onSaved={(text, ok) => { setShareEdit(null); setMsg({ ok, text }); load(); onChanged(); }} />}
    </>
  );
}

function DeleteButtons({ item, onDone, onCancel }: { item: ImportItem; onDone: (text: string, ok: boolean) => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  return (
    <>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions">
        <button type="button" className="btn" onClick={onCancel}>Keep it</button>
        <button type="button" className="btn danger" disabled={busy} onClick={async () => {
          setBusy(true); setErr('');
          try { await api.del(`/api/imports/items/${item.id}`); onDone(`${item.file} deleted.`, true); }
          catch (e) { setErr((e as Error).message); setBusy(false); }
        }}>{busy ? 'Deleting...' : 'Delete'}</button>
      </div>
    </>
  );
}

/** A lone VMDK carries no VM settings: they are set here and used by the wizard and the job. */
function SpecDialog({ item, onClose, onSaved }: { item: ImportItem; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<ImportSpec>(item.spec!);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = <K extends keyof ImportSpec>(k: K, v: ImportSpec[K]) => setS((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setBusy(true); setErr('');
    try { await api.put(`/api/imports/items/${item.id}/spec`, s); onSaved(); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Dialog title={`VM settings for ${item.file}`} onClose={onClose}>
      <p className="small muted">A VMDK on its own does not say what VM it came from. These values size the instance and pick the OS-specific steps (VirtIO drivers for Windows).</p>
      <Field label="VM name"><input value={s.name} onChange={(e) => set('name', e.target.value)} /></Field>
      <Segmented label="Guest OS" value={s.os} onChange={(v) => set('os', v)} options={[['linux', 'Linux'], ['windows', 'Windows']]} />
      <Field label="OS name" hint="For example Microsoft Windows Server 2019, or SUSE Linux Enterprise Server 15. Windows older than 2012 and SLES 11 get their own handling.">
        <input value={s.guestFullName} onChange={(e) => set('guestFullName', e.target.value)} />
      </Field>
      <div className="form-grid two">
        <Field label="vCPU"><input type="number" min={1} max={128} value={s.cpu} onChange={(e) => set('cpu', Number(e.target.value))} /></Field>
        <Field label="Memory (MiB)"><input type="number" min={256} step={256} value={s.memoryMiB} onChange={(e) => set('memoryMiB', Number(e.target.value))} /></Field>
      </div>
      <Segmented label="Firmware" value={s.firmware} onChange={(v) => set('firmware', v)} options={[['BIOS', 'BIOS'], ['EFI', 'UEFI']]} />
      <Field label="Network label" hint="Mapped to a VME network in the wizard, like a port group."><input value={s.network} onChange={(e) => set('network', e.target.value)} /></Field>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving...' : 'Save settings'}</button>
      </div>
    </Dialog>
  );
}

function ShareDialog({ share, onClose, onSaved }: { share: PublicImportShare | null; onClose: () => void; onSaved: (text: string, ok: boolean) => void }) {
  const [kind, setKind] = useState<'nfs' | 'smb'>(share?.kind ?? 'nfs');
  const [name, setName] = useState(share?.name ?? '');
  const [source, setSource] = useState(share?.source ?? '');
  const [username, setUsername] = useState(share?.username ?? '');
  const [domain, setDomain] = useState(share?.domain ?? '');
  const [password, setPassword] = useState('');
  const [options, setOptions] = useState(share?.mountOptions ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api.put<{ ok: boolean; message: string }>(`/api/imports/shares/${share?.id ?? 'new'}`, { kind, name, source, username, domain, password, mountOptions: options });
      onSaved(r.message, r.ok);
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  const remove = async () => {
    if (!share) return;
    setBusy(true); setErr('');
    try { await api.del(`/api/imports/shares/${share.id}`); onSaved(`${share.name} unmounted and removed.`, true); }
    catch (e) { setErr((e as Error).message); setBusy(false); }
  };
  return (
    <Dialog title={share ? `Share ${share.name}` : 'Add a share'} onClose={onClose}>
      <Segmented label="Type" value={kind} onChange={setKind} options={[['nfs', 'NFS'], ['smb', 'Windows share (SMB)']]} />
      <Field label="Name" hint="Shown in the library, for example Backup NAS."><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={kind === 'nfs' ? 'Export' : 'Share'} hint={kind === 'nfs' ? 'server:/export, for example 10.12.130.40:/exports/ova' : '\\\\server\\share, for example \\\\10.12.130.222\\exports'}>
        <input value={source} onChange={(e) => setSource(e.target.value)} className="mono" />
      </Field>
      {kind === 'smb' && (
        <div className="form-grid two">
          <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" /></Field>
          <Field label="Domain" hint="Optional."><input value={domain} onChange={(e) => setDomain(e.target.value)} autoComplete="off" /></Field>
          <Field label="Password" hint={share?.hasPassword ? 'Leave empty to keep the saved one.' : undefined}><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></Field>
        </div>
      )}
      <Field label="Mount options" hint={kind === 'nfs' ? 'Empty means ro,vers=3,nolock. Must include ro.' : 'Empty means vers=3.0. The share is always mounted read-only.'}>
        <input value={options} onChange={(e) => setOptions(e.target.value)} className="mono" />
      </Field>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions">
        {share && <button type="button" className="btn danger" disabled={busy} onClick={remove}>Remove share</button>}
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim() || !source.trim()} onClick={save}>{busy ? 'Mounting...' : 'Save and mount'}</button>
      </div>
    </Dialog>
  );
}
