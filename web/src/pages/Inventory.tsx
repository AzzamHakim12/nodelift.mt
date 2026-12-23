import { useCallback, useEffect, useMemo, useState } from 'react';
import { go } from '../App';
import { api, sourceLabel, vmeSourceOf, type MigrationJob, type PublicSource, type StatusInfo, type VmSummary } from '../api';
import { Empty, Field, Loading, Notice, Tag } from '../ui';
import { PageHead, PRESELECT_EVENT, type Preselect } from './Wizard';

const FILES: PublicSource = { id: 'files', kind: 'esxi', host: 'Import library', username: '', allowSelfSigned: false, hasPassword: false };
const POWER: Record<VmSummary['powerState'], string> = { POWERED_ON: 'On', POWERED_OFF: 'Off', SUSPENDED: 'Suspended' };
const GiB = 1024;

type Load = { vms?: VmSummary[]; err?: string };

/**
 * Every VM the saved sources can see, grouped by source. A batch in New migration reads one source, so each group has
 * its own selection and its own button.
 */
export function Inventory({ status, jobs }: { status: StatusInfo | null; jobs: MigrationJob[] }) {
  const sources = useMemo(() => [
    ...(status?.connections.sources ?? []),
    ...(status?.connections.vmes ?? []).map(vmeSourceOf),
    ...(status?.importLibrary?.items ? [FILES] : []),
  ], [status]);
  const [loads, setLoads] = useState<Record<string, Load>>({});
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState('');

  const load = useCallback((s: PublicSource) => {
    setLoads((m) => ({ ...m, [s.id]: {} }));
    api.get<VmSummary[]>(`/api/sources/${encodeURIComponent(s.id)}/vms`)
      .then((vms) => setLoads((m) => ({ ...m, [s.id]: { vms: [...vms].sort((a, b) => a.name.localeCompare(b.name)) } })))
      .catch((e: Error) => setLoads((m) => ({ ...m, [s.id]: { err: e.message } })));
  }, []);
  const ids = sources.map((s) => s.id).join(',');
  useEffect(() => { for (const s of sources) load(s); }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps

  // A VM in a running or queued job cannot be picked again.
  const busy = useMemo(() => new Set(jobs.filter((j) => j.status === 'running' || j.status === 'queued' || j.status === 'syncing').map((j) => `${j.sourceId ?? 'vc'}|${j.vmId}`)), [jobs]);
  const shown = only ? sources.filter((s) => s.id === only) : sources;
  const q = query.trim().toLowerCase();
  const total = sources.reduce((n, s) => n + (loads[s.id]?.vms?.length ?? 0), 0);
  const reading = sources.filter((s) => !loads[s.id]?.vms && !loads[s.id]?.err);

  return (
    <>
      <PageHead
        title="Inventory"
        lead="Every VM the saved sources can see, in one place. Tick the VMs of one source and open them in New migration."
        meta={status ? `${total} VM${total === 1 ? '' : 's'} in ${sources.length} source${sources.length === 1 ? '' : 's'}${reading.length ? `, still reading ${reading.length}` : ''}` : undefined}
        actions={sources.length ? <button type="button" className="btn" onClick={() => sources.forEach(load)}>Reload all</button> : undefined}
      />
      {!status && <Loading>Loading connections...</Loading>}
      {status && !sources.length && (
        <Empty title="No source saved yet" action={<a className="btn primary" href="#/connections">Add a connection</a>}>
          Add a vCenter, an ESXi host or a VME Manager under Connections, or put an OVA, OVF or VMDK in the <a href="#/import">import library</a>.
        </Empty>
      )}
      {sources.length > 0 && (
        <div className="toolbar inventory-tools">
          <input className="search" type="search" placeholder="Search VM name or host" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search VMs in every source" />
          {sources.length > 1 && (
            <Field label="Source" className="inline">
              <select value={only} onChange={(e) => setOnly(e.target.value)}>
                <option value="">All sources</option>
                {sources.map((s) => <option key={s.id} value={s.id}>{sourceLabel(s)}</option>)}
              </select>
            </Field>
          )}
        </div>
      )}
      {shown.map((s) => (
        <SourceGroup key={s.id} source={s} load={loads[s.id] ?? {}} query={q} busy={busy} onReload={() => load(s)}
          noHosts={s.kind === 'vme' && !(status?.hvmHosts ?? []).some((h) => `vme:${h.vmeId}` === s.id)} />
      ))}
    </>
  );
}

function SourceGroup({ source, load, query, busy, onReload, noHosts }: {
  source: PublicSource; load: Load; query: string; busy: Set<string>; onReload: () => void; noHosts: boolean;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const all = load.vms ?? [];
  const rows = query ? all.filter((v) => v.name.toLowerCase().includes(query) || (v.esxiHost ?? '').toLowerCase().includes(query)) : all;
  const inJob = (v: VmSummary) => busy.has(`${source.id}|${v.id}`);
  const pickable = rows.filter((v) => !inJob(v));
  const allOn = pickable.length > 0 && pickable.every((v) => picked.includes(v.id));
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  // A VM that left the list (reloaded, or now in a job) drops out of the selection.
  const live = picked.filter((id) => all.some((v) => v.id === id && !inJob(v)));
  const open = () => {
    window.dispatchEvent(new CustomEvent<Preselect>(PRESELECT_EVENT, { detail: { sourceId: source.id, ids: live } }));
    go('migrate');
  };
  const titleId = `inv-${source.id.replace(/[^A-Za-z0-9_-]/g, '-')}`;

  return (
    <section className="panel" aria-labelledby={titleId}>
      <div className="panel-head">
        <h2 className="panel-title" id={titleId}>{source.id === 'files' ? 'Import library' : source.host} <Tag tone="plain">{source.id === 'files' ? 'Files' : source.kind === 'vme' ? 'VME Manager' : source.kind === 'esxi' ? 'ESXi' : 'vCenter'}</Tag></h2>
        <div className="actions">
          <button type="button" className="btn small quiet" onClick={onReload}>Reload</button>
          <button type="button" className="btn small primary" disabled={!live.length} onClick={open}>
            {live.length ? `Open ${live.length} in New migration` : 'Select VMs to migrate'}
          </button>
        </div>
      </div>
      {noHosts && <Notice tone="warn">No HVM host of this VME Manager is saved, so its instances can be listed but not migrated. Add its nodes under <a href="#/connections">Connections</a>.</Notice>}
      {load.err && (
        <Notice tone="bad" title={`Could not read the VMs of ${source.host}`}>
          <p>{load.err}</p>
          <button type="button" className="btn small" onClick={onReload}>Try again</button>
        </Notice>
      )}
      {!load.vms && !load.err && <Loading>Reading VMs from {source.id === 'files' ? 'the import library' : source.host}...</Loading>}
      {load.vms && all.length === 0 && <p className="muted small">No VMs here. Templates are not listed.</p>}
      {load.vms && all.length > 0 && rows.length === 0 && <p className="muted small">No VM matches "{query}".</p>}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="grid selectable">
            <thead>
              <tr>
                <th className="col-check">
                  <input type="checkbox" aria-label={`Select every VM shown from ${source.host}`} checked={allOn} disabled={!pickable.length}
                    onChange={() => setPicked((p) => (allOn ? p.filter((id) => !pickable.some((v) => v.id === id)) : [...new Set([...p, ...pickable.map((v) => v.id)])]))} />
                </th>
                <th>Name</th><th>Power</th><th className="num">vCPU</th><th className="num">RAM</th><th>Host</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => {
                const busyVm = inJob(v);
                const on = picked.includes(v.id) && !busyVm;
                return (
                  <tr key={v.id} className={on ? 'sel' : undefined}>
                    <td className="col-check">
                      <input type="checkbox" checked={on} disabled={busyVm} onChange={() => toggle(v.id)} aria-label={`Select ${v.name}`} />
                    </td>
                    <td className="strong"><span className="trunc" title={v.name}>{v.name}</span></td>
                    <td>{POWER[v.powerState]}</td>
                    <td className="num">{v.cpu || ''}</td>
                    <td className="num nowrap">{v.memoryMiB ? `${(v.memoryMiB / GiB).toFixed(v.memoryMiB % GiB ? 1 : 0)} GB` : ''}</td>
                    <td className="mono small">{v.esxiHost ?? ''}</td>
                    <td>{busyVm ? <Tag tone="live">In a job</Tag> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
