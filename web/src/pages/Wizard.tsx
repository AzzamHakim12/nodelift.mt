import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { go } from '../App';
import { ALL_FIX_KEYS, FIX_GROUPS } from '../../../server/src/fixkeys';
import {
  api, DEFAULT_SYNC_MINUTES, fmtGiB, loadPref, savePref, sourceLabel, SYNC_MINUTES, syncEvery, TRANSFER_LABEL, VME_SOURCE_PREFIX, vmeSourceOf, type JobOptions, type MigrationJob, type PublicVme, type StatusInfo, type TargetSpec,
  type PublicSource, type TransferPlan, type VmDetail, type VmSummary, type VmeCloudOptions, type VmeTargetOptions,
} from '../api';
import { cleanName, instanceNameFor, instanceNameProblem, namePartProblem } from '../../../server/src/naming';
import { isBlocked, isOldWindows, isSles11, isWindowsVm, usesLegacyBus, vmFlags } from '../vmFlags';
import { HelpButton, openHelp } from '../help';
import { ChoiceList, Dialog, Empty, Field, Loading, Notice, Segmented, Tag } from '../ui';

const DEFAULT_OPTIONS: JobOptions = {
  allowShutdown: false,
  allowHardStop: false,
  shutdownTimeoutSec: 600,
  keepWorkFiles: false,
  dryRun: true,
  nameSuffix: '',
  namePrefix: '',
  transfer: 'auto',
  workTarget: 'auto',
  directHost: true,
  compress: 'off',
  precheckMode: 'required',
  precheckFix: false,
  powerAfter: 'on',
  offlineFix: true,
  keepStaticIp: true,
  windowsLegacy: 'auto',
  pauseEntraSync: true,
  vmeAgent: 'auto',
};

const EMPTY_TARGET: TargetSpec = {
  cloudId: 0, groupId: 0, instanceTypeCode: '', layoutId: 0, planId: 0, datastoreId: 0, networkMap: {}, imageConfigKey: 'imageId',
  sizing: { mode: 'source' },
};

// Provision type codes used by HVM layouts. Shown first so the right layout is easy to find.
const HVM_CODES = new Set(['mvm', 'kvm', 'hvm']);
const isHvmLayout = (code?: string) => !!code && HVM_CODES.has(code.toLowerCase());

type PlanExtra = { cores?: number; memoryBytes?: number; customCores?: boolean; customMemory?: boolean };

const vmCount = (n: number) => `${n} VM${n === 1 ? '' : 's'}`;

const STEPS = ['Select VMs', 'VME target', 'Transfer', 'Review and run'];
const POWER_LABEL: Record<VmSummary['powerState'], string> = { POWERED_ON: 'On', POWERED_OFF: 'Off', SUSPENDED: 'Suspended' };

type PlanRow = TransferPlan | { vmId: string; error: string; transfer?: undefined };

// The import library shows up as one more source once it holds a file that can be migrated.
const FILES_SOURCE: PublicSource = { id: 'files', kind: 'esxi', host: 'Import library', username: '', allowSelfSigned: false, hasPassword: false };

/** Inventory hands its selection to the wizard (which stays mounted) with this event: source id and VM ids. */
export const PRESELECT_EVENT = 'vmm-preselect';
export type Preselect = { sourceId: string; ids: string[] };

export function Wizard({ status, ready }: { status: StatusInfo | null; ready: boolean }) {
  const vmes = useMemo(() => status?.connections.vmes ?? [], [status]);
  const sources = useMemo(() => [...(status?.connections.sources ?? []), ...vmes.map(vmeSourceOf), ...(status?.importLibrary?.items ? [FILES_SOURCE] : [])], [status, vmes]);

  const [step, setStep] = useState(0);
  const [footerSlot, setFooterSlot] = useState<HTMLElement | null>(null);
  const [problemSlot, setProblemSlot] = useState<HTMLElement | null>(null);

  const [sourcePick, setSourcePick] = useState(() => loadPref('vmm-source') ?? '');
  const pendingPick = useRef<Preselect | null>(null);
  const sourceId = sources.some((s) => s.id === sourcePick) ? sourcePick : sources[0]?.id ?? '';
  const source = sources.find((s) => s.id === sourceId);

  const [vms, setVms] = useState<VmSummary[] | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [details, setDetails] = useState<Record<string, VmDetail>>({});
  const [detailErr, setDetailErr] = useState<Record<string, string>>({});

  const [opts, setOpts] = useState<VmeTargetOptions | null>(null);
  const [optsErr, setOptsErr] = useState('');
  const [cloudOpts, setCloudOpts] = useState<VmeCloudOptions | null>(null);
  const [cloudErr, setCloudErr] = useState('');
  const [target, setTarget] = useState<TargetSpec>(EMPTY_TARGET);
  const [options, setOptions] = useState<JobOptions>(DEFAULT_OPTIONS);

  const accounts = status?.guestAccounts ?? [];
  useEffect(() => {
    const only = (os: 'windows' | 'linux') => { const l = accounts.filter((a) => a.os === os); return l.length === 1 ? l[0].id : undefined; };
    setOptions((o) => ({
      ...o,
      guestAccountWindows: accounts.some((a) => a.id === o.guestAccountWindows) ? o.guestAccountWindows : only('windows'),
      guestAccountLinux: accounts.some((a) => a.id === o.guestAccountLinux) ? o.guestAccountLinux : only('linux'),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts.map((a) => a.id).join(',')]);

  const [plans, setPlans] = useState<PlanRow[] | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [planErr, setPlanErr] = useState('');

  const loadVms = useCallback(() => {
    if (!sourceId) return;
    setVms(null); setLoadErr('');
    api.get<VmSummary[]>(`/api/sources/${sourceId}/vms`).then((list) => {
      setVms(list);
      // VMs picked on the Inventory page are ticked once their source has loaded.
      const p = pendingPick.current;
      if (p && p.sourceId === sourceId) {
        pendingPick.current = null;
        setSelected(p.ids.filter((id) => list.some((v) => v.id === id)));
      }
    }).catch((e) => setLoadErr(e.message));
  }, [sourceId]);

  useEffect(() => { setSelected([]); setDetails({}); setDetailErr({}); setPlans(null); loadVms(); }, [loadVms]);
  // Warm is for VMware sources only; another source turns it off.
  useEffect(() => {
    if (source && source.kind !== 'vcenter' && source.kind !== 'esxi') setOptions((o) => (o.warm ? { ...o, warm: false } : o));
  }, [source]);

  const sourceRef = useRef(sourceId);
  sourceRef.current = sourceId;
  useEffect(() => {
    const onPick = (e: Event) => {
      const p = (e as CustomEvent<Preselect>).detail;
      if (!p?.sourceId || !Array.isArray(p.ids)) return;
      pendingPick.current = p;
      setStep(0);
      setSourcePick(p.sourceId);
      savePref('vmm-source', p.sourceId);
      // Same source as shown: its list is read again so the picked VMs get ticked.
      if (p.sourceId === sourceRef.current) loadVms();
    };
    window.addEventListener(PRESELECT_EVENT, onPick);
    return () => window.removeEventListener(PRESELECT_EVENT, onPick);
  }, [loadVms]);

  // The VME Manager the instances go to; a saved default that no longer exists falls back to the first one.
  const vmeId = vmes.some((v) => v.id === target.vmeId) ? target.vmeId! : vmes[0]?.id ?? '';
  const vmeQ = vmeId ? `vme=${encodeURIComponent(vmeId)}` : '';
  useEffect(() => { if (vmeId && target.vmeId !== vmeId) setTarget((t) => ({ ...t, vmeId })); }, [vmeId, target.vmeId]);
  // Another VME has other clouds, layouts, datastores and networks, so everything picked for the old one is cleared.
  const pickVme = (id: string) => setTarget((t) => ({ ...EMPTY_TARGET, sizing: t.sizing, vmeId: id }));
  useEffect(() => {
    if (!ready || !vmeId) return;
    setOpts(null); setOptsErr('');
    api.get<VmeTargetOptions>(`/api/vme/options?${vmeQ}`).then(setOpts).catch((e) => setOptsErr(e.message));
  }, [ready, vmeId, vmeQ]);

  useEffect(() => {
    if (!ready) return;
    api.get<{ target: TargetSpec | null; options: JobOptions | null }>('/api/defaults').then((d) => {
      if (d.target) setTarget({ ...EMPTY_TARGET, ...d.target, sizing: d.target.sizing ?? EMPTY_TARGET.sizing });
      // A new plan always starts as a dry run; the last run's choice is not carried over.
      // Fixes change the source VM, so that choice is not carried over either.
      // Warm is chosen again for each batch, like the run type.
      if (d.options) setOptions({ ...DEFAULT_OPTIONS, ...d.options, dryRun: true, precheckFix: false, warm: false });
    }).catch(() => {});
  }, [ready]);

  useEffect(() => {
    if (!target.cloudId || !vmeId) { setCloudOpts(null); return; }
    setCloudErr('');
    const q = [target.layoutId ? `layoutId=${target.layoutId}` : '', vmeQ].filter(Boolean).join('&');
    api.get<VmeCloudOptions>(`/api/vme/clouds/${target.cloudId}/options?${q}`).then(setCloudOpts).catch((e) => setCloudErr(e.message));
  }, [target.cloudId, target.layoutId, vmeId, vmeQ]);

  useEffect(() => {
    for (const id of selected) {
      if (details[id] || detailErr[id]) continue;
      api.get<VmDetail>(`/api/sources/${sourceId}/vms/${encodeURIComponent(id)}`)
        .then((d) => setDetails((m) => ({ ...m, [id]: d })))
        .catch((e) => setDetailErr((m) => ({ ...m, [id]: e.message })));
    }
  }, [selected, details, detailErr, sourceId]);

  // Details are cached from when the VM was ticked; power state can change after that (VM powered on for precheck).
  const [refreshing, setRefreshing] = useState(false);
  const refreshDetails = useCallback(async () => {
    setRefreshing(true);
    const got = await Promise.allSettled(selected.map((id) => api.get<VmDetail>(`/api/sources/${sourceId}/vms/${encodeURIComponent(id)}`)));
    setDetails((m) => {
      const n = { ...m };
      got.forEach((r, i) => { if (r.status === 'fulfilled') n[selected[i]] = r.value; });
      return n;
    });
    setRefreshing(false);
  }, [selected, sourceId]);
  useEffect(() => { if (step === 3) refreshDetails(); }, [step]); // eslint-disable-line react-hooks/exhaustive-deps

  const selDetails = selected.map((id) => details[id]).filter(Boolean);
  const loadingDetails = selected.some((id) => !details[id] && !detailErr[id]);
  const runnable = selDetails.filter((d) => !isBlocked(d));
  const blocked = selDetails.filter(isBlocked);
  const totalDisk = runnable.reduce((s, d) => s + d.disks.reduce((a, x) => a + x.capacityBytes, 0), 0);

  const portGroups = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of runnable) for (const n of d.nics) m.set(n.networkId, n.networkName);
    return [...m.entries()];
  }, [runnable]);
  const unmapped = portGroups.filter(([id]) => !target.networkMap[id]);
  const sizing = target.sizing;
  const sizingComplete = sizing.mode === 'plan' ? !!target.planId : sizing.mode === 'custom' ? !!(sizing.cores && sizing.memoryGiB) : true;
  const targetComplete = !!(target.cloudId && target.groupId && target.layoutId && target.datastoreId && target.instanceTypeCode) && sizingComplete;

  const runPlan = useCallback(() => {
    if (!runnable.length) return;
    setPlanBusy(true); setPlanErr('');
    api.post<PlanRow[]>(`/api/sources/${sourceId}/plan`, { vmIds: runnable.map((d) => d.id), options })
      .then(setPlans).catch((e) => setPlanErr(e.message)).finally(() => setPlanBusy(false));
    // Only the transfer-related options change the plan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, runnable.map((d) => d.id).join(','), options.transfer, options.workTarget, options.directHost]);

  useEffect(() => { if (step === 2) runPlan(); }, [step, runPlan]);

  const planOk = (plans ?? []).filter((p) => p.transfer && !p.error);
  const planBad = (plans ?? []).filter((p) => !p.transfer || p.error);
  const okIds = new Set(planOk.map((p) => p.vmId));
  const toRun = runnable.filter((d) => okIds.has(d.id));

  const problems: string[][] = [
    [
      ...(!selected.length ? ['Select at least one VM.'] : []),
      ...(loadingDetails ? ['Loading VM details...'] : []),
      ...(selected.length && !loadingDetails && !runnable.length ? ['Every selected VM has a blocking issue.'] : []),
    ],
    [
      ...(!targetComplete ? ['Complete cloud, group, instance type, layout, datastore and sizing.'] : []),
      ...(unmapped.length ? [`${unmapped.length} port group(s) not mapped to a VME network yet.`] : []),
    ],
    [
      ...(planBusy || !plans ? ['Checking transfer options...'] : []),
      ...(plans && !planBusy && !planOk.length ? ['No VM can be moved with these choices.'] : []),
      ...(options.warm && plans && !planBusy && planOk.some((p) => p.transfer !== 'hotadd')
        ? [`Warm migration reads with HotAdd: ${planOk.filter((p) => p.transfer !== 'hotadd').length} VM(s) would use another method. Set the read method to Automatic or HotAdd.`] : []),
    ],
    [],
  ];
  const canEnter = (i: number) => problems.slice(0, i).every((p) => p.length === 0);

  if (!ready) {
    return (
      <>
        <PageHead title="New migration" lead="Pick VMs from VMware or the import library, set the target in VME, then run a dry run before the real migration." />
        <Empty title="Not ready to start" action={<a className="btn primary" href="#/connections">Set up connections</a>}>
          Needs a source (vCenter, ESXi, or a file on the <a href="#/import">Import</a> page) and a connection to VME Manager.
        </Empty>
      </>
    );
  }

  return (
    <div className="wizard">
      <PageHead title="New migration" lead="Pick VMs from VMware or the import library, set the target in VME, then run a dry run before the real migration." />

      <ol className="stepper" aria-label="Migration steps">
        {STEPS.map((label, i) => {
          const state = i < step ? 'done' : i === step ? 'running' : 'pending';
          return (
            <li key={label} className={`seg ${state}`}>
              <button type="button" onClick={() => setStep(i)} disabled={i !== step && !canEnter(i)} aria-current={i === step ? 'step' : undefined}>
                <span className="seg-bar" aria-hidden="true" />
                <span className="seg-label"><span className="seg-num">{i + 1}</span> {label}</span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className={step < 3 ? 'wizard-cols' : 'wizard-cols single'}>
      <section className="wizard-body" aria-label={STEPS[step]}>
        {step === 0 && (
          <StepVms
            sources={sources} sourceId={sourceId}
            onSource={(id) => { setSourcePick(id); savePref('vmm-source', id); }}
            vms={vms} loadErr={loadErr} onReload={loadVms}
            selected={selected} setSelected={setSelected} details={details} detailErr={detailErr}
            hvmHosts={status?.hvmHosts?.length ?? 0}
            vmeSourceHosts={sourceId.startsWith(VME_SOURCE_PREFIX) ? (status?.hvmHosts ?? []).filter((h) => `${VME_SOURCE_PREFIX}${h.vmeId}` === sourceId).length : null}
          />
        )}
        {step === 1 && (
          <StepTarget
            vmes={vmes} vmeId={vmeId} onVme={pickVme}
            opts={opts} optsErr={optsErr} cloudOpts={cloudOpts} cloudErr={cloudErr}
            target={target} setTarget={setTarget} runnable={runnable} portGroups={portGroups}
          />
        )}
        {step === 2 && (
          <StepTransfer
            options={options} setOptions={setOptions} plans={plans} busy={planBusy} err={planErr} onRecheck={runPlan}
            runnable={runnable} sourceKind={sourceId === FILES_SOURCE.id ? 'files' : source?.kind ?? 'vcenter'} status={status}
          />
        )}
        {step === 3 && (
          <StepReview
            sourceLabelText={source ? sourceLabel(source) : ''} sourceId={sourceId} fromFiles={sourceId === FILES_SOURCE.id} fromVme={sourceId.startsWith(VME_SOURCE_PREFIX)}
            vmeName={vmes.find((v) => v.id === vmeId)?.name ?? ''}
            toRun={toRun} excluded={[...blocked, ...runnable.filter((d) => !okIds.has(d.id))]}
            plans={planOk as TransferPlan[]} target={target} setTarget={setTarget} opts={opts} cloudOpts={cloudOpts} portGroups={portGroups}
            options={options} setOptions={setOptions} status={status} onRefresh={refreshDetails} refreshing={refreshing} footerSlot={footerSlot} problemSlot={problemSlot}
            onSubmitted={(dry) => {
              // After a real migration start over, so the same VMs are not submitted twice by accident.
              if (!dry) { setSelected([]); setPlans(null); setStep(0); setOptions((o) => ({ ...o, dryRun: true, warm: false })); }
            }}
          />
        )}
      </section>
      {step < 3 && (
        <BatchSummary
          sourceText={source ? sourceLabel(source) : 'None'} fromFiles={sourceId === FILES_SOURCE.id} fromVme={sourceId.startsWith(VME_SOURCE_PREFIX)}
          selectedNames={selected.map((id) => details[id]?.name ?? vms?.find((v) => v.id === id)?.name ?? id)}
          blockedCount={blocked.length}
          jobs={step === 2 && plans && !planBusy ? toRun.length : runnable.length}
          vmeName={vmes.find((v) => v.id === vmeId)?.name ?? ''}
          cloud={opts?.clouds.find((c) => c.id === target.cloudId)?.name} group={opts?.groups.find((g) => g.id === target.groupId)?.name}
          readMethod={step === 2 && plans && !planBusy
            ? [...new Set(planOk.map((p) => TRANSFER_LABEL[p.transfer!]))].join(', ') || 'None available'
            : !options.transfer || options.transfer === 'auto' ? 'Best available, per VM' : TRANSFER_LABEL[options.transfer]}
          options={options}
        />
      )}
      </div>

      <footer className="wizard-foot">
        <div className="wizard-sum">
          <span>
            <strong>{selected.length} VM{selected.length === 1 ? '' : 's'} selected</strong>
            {selected.length > 0 && `, ${runnable.length} ready`}{totalDisk ? `, disk ${fmtGiB(totalDisk)}` : ''}
            {blocked.length > 0 && <>, <span className="bad-text">{blocked.length} blocked</span></>}
          </span>
          {problems[step].length > 0 && <span className="wizard-problem" role="status">{problems[step][0]}</span>}
          <span className="wizard-slot" ref={setProblemSlot} hidden={step !== 3} />
        </div>
        <div className="wizard-nav">
          {step > 0 && <button type="button" className="btn" onClick={() => setStep(step - 1)}>Back</button>}
          {/* The review step renders its run buttons here, so every step keeps its main action in the same place. */}
          <div className="wizard-slot" ref={setFooterSlot} hidden={step !== 3} />
          {step < 3 && (
            <button type="button" className="btn primary" disabled={problems[step].length > 0} onClick={() => setStep(step + 1)}>
              Next: {STEPS[step + 1]}
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}

/** DESIGN.md 9.2: the batch as it stands, beside the form on the first three steps. The review step has its own summary. */
function BatchSummary({ sourceText, fromFiles, fromVme, selectedNames, blockedCount, jobs, vmeName, cloud, group, readMethod, options }: {
  sourceText: string; fromFiles: boolean; fromVme: boolean; selectedNames: string[]; blockedCount: number; jobs: number;
  vmeName: string; cloud?: string; group?: string; readMethod: string; options: JobOptions;
}) {
  const warm = !!options.warm && !fromFiles && !fromVme;
  const sourceVm = fromFiles ? 'Not touched: the file is read in place'
    : options.dryRun ? 'Not touched in a dry run'
      : warm ? 'Keeps running; shut down at the cutover'
      : fromVme ? 'Stopped through VME before its disks are copied; not deleted'
        : options.allowShutdown ? 'Shut down for the copy; not deleted' : 'Must already be off (shutdown not allowed)';
  return (
    <aside className="batch" aria-label="This batch">
      <div className="batch-head">
        <h2 className="panel-title">This batch</h2>
        <Tag tone={options.dryRun ? 'skipped' : 'warn'}>{options.dryRun ? 'Dry run' : 'Real run'}</Tag>
      </div>
      <p className="batch-count" aria-live="polite"><strong>{jobs}</strong> <span>{jobs === 1 ? 'job' : 'jobs'} to create</span></p>
      <dl className="summary">
        <dt>Source</dt><dd className="mono trunc" title={sourceText}>{sourceText}</dd>
        <dt>VMs</dt>
        <dd>
          {selectedNames.length ? (
            <ul className="batch-vms">{selectedNames.map((n) => <li key={n} className="trunc" title={n}>{n}</li>)}</ul>
          ) : <span className="muted">None selected</span>}
          {blockedCount > 0 && <span className="bad-text">{blockedCount} blocked</span>}
        </dd>
        <dt>Target</dt>
        <dd>{vmeName || <span className="muted">No VME Manager</span>}{cloud ? <span className="muted"> / {cloud}{group ? ` / ${group}` : ''}</span> : <span className="muted"> / cloud not set</span>}</dd>
        <dt>Migration</dt><dd>{warm ? `Warm, sync every ${syncEvery(options.syncMinutes ?? DEFAULT_SYNC_MINUTES)}` : 'Cold'}</dd>
        <dt>Read method</dt><dd>{fromFiles ? 'Import library' : fromVme ? 'Copy over SSH' : readMethod}</dd>
        <dt>Source VM</dt><dd>{sourceVm}</dd>
      </dl>
    </aside>
  );
}

export function PageHead({ title, lead, actions, meta }: { title: React.ReactNode; lead?: string; actions?: React.ReactNode; meta?: string }) {
  return (
    <header className="page-head">
      <div>
        {meta && <p className="meta">{meta}</p>}
        <h1 className="headline">{title}</h1>
        {lead && <p className="lead">{lead}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

function StepVms({ sources, sourceId, onSource, vms, loadErr, onReload, selected, setSelected, details, detailErr, hvmHosts, vmeSourceHosts }: {
  sources: StatusInfo['connections']['sources'];
  sourceId: string;
  onSource: (id: string) => void;
  vms: VmSummary[] | null;
  loadErr: string;
  onReload: () => void;
  selected: string[];
  setSelected: React.Dispatch<React.SetStateAction<string[]>>;
  details: Record<string, VmDetail>;
  detailErr: Record<string, string>;
  hvmHosts: number;
  vmeSourceHosts: number | null;   // VME source: saved HVM hosts of that Manager; null for other sources
}) {
  const [query, setQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (vms ?? []).filter((v) => (!onlySelected || selected.includes(v.id))
      && (!q || v.name.toLowerCase().includes(q) || (v.esxiHost ?? '').toLowerCase().includes(q) || v.datacenter.toLowerCase().includes(q)));
  }, [vms, query, onlySelected, selected]);
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const allShown = filtered.length > 0 && filtered.every((v) => selected.includes(v.id));

  return (
    <div className="panel">
      <div className="toolbar">
        {sources.length > 1 ? (
          <Field label="Source" className="inline">
            <select value={sourceId} onChange={(e) => onSource(e.target.value)}>
              {sources.map((s) => <option key={s.id} value={s.id}>{sourceLabel(s)}</option>)}
            </select>
          </Field>
        ) : <p className="toolbar-source">Source: <span className="mono">{sources[0] ? sourceLabel(sources[0]) : ''}</span></p>}
        <input className="search" type="search" placeholder="Search VM or host name" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search VMs" />
        <label className="check compact"><input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} /> Selected only</label>
        <button type="button" className="btn small" onClick={onReload}>Reload</button>
      </div>

      {vmeSourceHosts === 0 && <Notice tone="warn" title="This VME Manager has no HVM host saved">Its instances are listed, but their disks are read on the HVM node over SSH. Add the nodes of that cluster under <a href="#/connections">Connections</a> before you pick a VM.</Notice>}
      {loadErr && <Notice tone="bad" title="Inventory could not be loaded">{loadErr}. Check the credentials on the <a href="#/connections">Connections</a> page.</Notice>}
      {!vms && !loadErr && <Loading>Loading VMs from the source...</Loading>}
      {vms && vms.length === 0 && <Empty title="This source has no VMs">Templates are not listed. Pick another source or check the user's permissions.</Empty>}
      {vms && vms.length > 0 && (
        <div className="table-wrap">
          <table className="grid selectable">
            <thead>
              <tr>
                <th className="col-check">
                  <input type="checkbox" aria-label="Select all shown" checked={allShown}
                    onChange={() => setSelected((s) => (allShown ? s.filter((id) => !filtered.some((v) => v.id === id)) : [...new Set([...s, ...filtered.map((v) => v.id)])]))} />
                </th>
                <th>VM name</th>
                <th>Power</th>
                <th>Host</th>
                <th className="num">vCPU</th>
                <th className="num">RAM</th>
                <th>Readiness</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((v) => {
                const on = selected.includes(v.id);
                const d = details[v.id];
                const flags = d ? vmFlags(d, hvmHosts) : [];
                return (
                  <tr key={v.id} className={on ? 'sel' : ''} onClick={() => toggle(v.id)}>
                    <td className="col-check">
                      <input type="checkbox" checked={on} onChange={() => toggle(v.id)} onClick={(e) => e.stopPropagation()} aria-label={`Select ${v.name}`} />
                    </td>
                    <td className="strong">{v.name}</td>
                    <td>{POWER_LABEL[v.powerState]}</td>
                    <td className="mono small">{v.esxiHost ?? ''}</td>
                    <td className="num">{v.cpu}</td>
                    <td className="num">{(v.memoryMiB / 1024).toFixed(0)} GB</td>
                    <td>
                      <div className="tags">
                        {on && !d && !detailErr[v.id] && <span className="muted small">checking...</span>}
                        {detailErr[v.id] && <Tag tone="bad">{detailErr[v.id]}</Tag>}
                        {d && flags.length === 0 && <Tag tone="ok">Ready</Tag>}
                        {flags.map((f) => <Tag key={f.text} tone={f.level === 'block' ? 'bad' : f.level === 'warn' ? 'warn' : 'info'}>{f.text}</Tag>)}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr><td colSpan={7} className="muted pad">No VM matches{query ? ` "${query}"` : ''}.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StepTarget({ vmes, vmeId, onVme, opts, optsErr, cloudOpts, cloudErr, target, setTarget, runnable, portGroups }: {
  vmes: PublicVme[];
  vmeId: string;
  onVme: (id: string) => void;
  opts: VmeTargetOptions | null;
  optsErr: string;
  cloudOpts: VmeCloudOptions | null;
  cloudErr: string;
  target: TargetSpec;
  setTarget: React.Dispatch<React.SetStateAction<TargetSpec>>;
  runnable: VmDetail[];
  portGroups: Array<[string, string]>;
}) {
  const [debug, setDebug] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const set = <K extends keyof TargetSpec>(k: K, v: TargetSpec[K]) => setTarget((t) => ({ ...t, [k]: v }));
  const instanceTypes = useMemo(() => {
    const list = [...(opts?.instanceTypes ?? [])];
    const hvm = (t: (typeof list)[number]) => t.layouts.some((l) => isHvmLayout(l.provisionTypeCode));
    return list.sort((a, b) => Number(hvm(b)) - Number(hvm(a)) || a.name.localeCompare(b.name)).map((t) => ({ ...t, hvm: hvm(t) }));
  }, [opts]);
  const instanceType = instanceTypes.find((t) => t.code === target.instanceTypeCode);
  const layout = instanceType?.layouts.find((l) => l.id === target.layoutId);
  const plans = cloudOpts?.plans ?? [];
  const customPlans = plans.filter((p) => (p.extra as PlanExtra)?.customCores && (p.extra as PlanExtra)?.customMemory);
  const sizing = target.sizing;
  const setSizing = (patch: Partial<TargetSpec['sizing']>) => setTarget((t) => ({ ...t, sizing: { ...t.sizing, ...patch } }));

  const showDebug = async () => {
    setErr('');
    try {
      const q = [target.layoutId ? `layoutId=${target.layoutId}` : '', `vme=${encodeURIComponent(vmeId)}`].join('&');
      setDebug(JSON.stringify(await api.get<unknown>(`/api/vme/clouds/${target.cloudId}/debug?${q}`), null, 2));
    } catch (x) { setErr((x as Error).message); }
  };

  return (
    <div className="cols">
      <div className="panel">
        <h2 className="panel-title">Where instances are created</h2>
        {vmes.length > 1 ? (
          <Field label="VME Manager" hint="Cloud, layout, datastore and networks below come from this Manager. Changing it clears them.">
            <select value={vmeId} onChange={(e) => onVme(e.target.value)}>
              {vmes.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </Field>
        ) : vmes[0] ? <p className="small">VME Manager: <span className="strong">{vmes[0].name}</span></p> : null}
        {optsErr && <Notice tone="bad" title="VME options could not be loaded">{optsErr}</Notice>}
        {!opts && !optsErr && <Loading>Loading clouds and layouts from VME Manager...</Loading>}
        <div className="form-grid">
          <Field label="Cloud (cluster HVM)">
            <select value={target.cloudId || ''} onChange={(e) => setTarget((t) => ({ ...t, cloudId: Number(e.target.value), planId: 0, datastoreId: 0, networkMap: {} }))}>
              <option value="">Select cloud</option>
              {opts?.clouds.map((c) => <option key={c.id} value={c.id}>{c.name}{c.extra?.type ? ` (${String(c.extra.type)})` : ''}</option>)}
            </select>
          </Field>
          <Field label="Group">
            <select value={target.groupId || ''} onChange={(e) => set('groupId', Number(e.target.value))}>
              <option value="">Select group</option>
              {opts?.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </Field>
          <Field label="Instance type">
            <select value={target.instanceTypeCode} onChange={(e) => {
              const t = instanceTypes.find((x) => x.code === e.target.value);
              const l = t?.layouts.find((x) => isHvmLayout(x.provisionTypeCode)) ?? t?.layouts[0];
              setTarget((s) => ({ ...s, instanceTypeCode: e.target.value, layoutId: Number(l?.id ?? 0), planId: 0 }));
            }}>
              <option value="">Select</option>
              {instanceTypes.map((t) => <option key={t.code} value={t.code}>{t.name}{t.hvm ? ' (HVM)' : ''}</option>)}
            </select>
          </Field>
          <Field label="Layout">
            <select value={target.layoutId || ''} onChange={(e) => setTarget((s) => ({ ...s, layoutId: Number(e.target.value), planId: 0 }))} disabled={!instanceType}>
              <option value="">{instanceType ? 'Select' : 'Select an instance type first'}</option>
              {instanceType?.layouts.map((l) => <option key={l.id} value={l.id}>{l.name}{l.provisionTypeCode ? ` [${l.provisionTypeCode}]` : ''}</option>)}
            </select>
          </Field>
          <Field label="Datastore">
            <select value={String(target.datastoreId || '')} onChange={(e) => set('datastoreId', e.target.value === 'auto' ? 'auto' : Number(e.target.value))} disabled={!cloudOpts}>
              <option value="">{cloudOpts ? 'Select' : 'Select a cloud first'}</option>
              <option value="auto">Automatic (VME decides)</option>
              {cloudOpts?.datastores.map((d) => (
                <option key={d.id} value={d.id}>{d.name}{typeof d.extra?.freeBytes === 'number' ? `, ${fmtGiB(d.extra.freeBytes as number)} free` : ''}</option>
              ))}
            </select>
          </Field>
        </div>
        {layout && !isHvmLayout(layout.provisionTypeCode) && (
          <Notice tone="warn">This layout is of type <code>{layout.provisionTypeCode ?? 'unknown'}</code>, not HVM. The instance type marked (HVM) is usually the right one.</Notice>
        )}
        {cloudErr && <Notice tone="bad" title="Cloud details could not be loaded">{cloudErr}</Notice>}
        {cloudOpts && cloudOpts.datastores.length === 0 && (
          <Notice tone="warn">VME returned no datastores for this cloud. Use "Automatic", or open API diagnostics and send the result.</Notice>
        )}
        {target.cloudId > 0 && <button type="button" className="btn small" onClick={showDebug}>VME API diagnostics</button>}
        {err && <p className="error-text">{err}</p>}

        <h2 className="panel-title spaced">vCPU and RAM</h2>
        <Segmented label="Sizing source" value={sizing.mode}
          options={[['source', 'Match source VM'], ['custom', 'Custom'], ['plan', 'VME plan']]}
          onChange={(m) => setSizing({ mode: m })} />
        {sizing.mode === 'source' && (
          <p className="hint">Each VM gets the same vCPU and RAM it has in its source{runnable.length ? `: ${runnable.map((d) => `${d.name} ${d.cpu} vCPU / ${(d.memoryMiB / 1024).toFixed(0)} GB`).join(', ')}` : ''}.</p>
        )}
        {sizing.mode === 'custom' && (
          <div className="form-grid two">
            <Field label="vCPU"><input type="number" min={1} value={sizing.cores ?? ''} onChange={(e) => setSizing({ cores: Number(e.target.value) || undefined })} /></Field>
            <Field label="RAM (GB)"><input type="number" min={1} step={1} value={sizing.memoryGiB ?? ''} onChange={(e) => setSizing({ memoryGiB: Number(e.target.value) || undefined })} /></Field>
          </div>
        )}
        <Field label={sizing.mode === 'plan' ? 'Plan' : 'Base plan'}>
          <select value={target.planId || ''} onChange={(e) => set('planId', Number(e.target.value))} disabled={!plans.length}>
            <option value="">{!target.layoutId ? 'Select a layout first' : !plans.length ? 'No plans for this layout' : sizing.mode === 'plan' ? 'Select' : 'Automatic'}</option>
            {plans.map((p) => {
              const x = p.extra as PlanExtra;
              return <option key={p.id} value={p.id}>{p.name}{x?.customCores && x?.customMemory ? ' (custom)' : ''}</option>;
            })}
          </select>
        </Field>
        {sizing.mode !== 'plan' && plans.length > 0 && (customPlans.length
          ? <p className="hint">vCPU/RAM are set through the custom plan "{customPlans[0].name}".</p>
          : <Notice tone="warn">No plan with custom cores/memory for this layout. Each VM gets the closest plan that is large enough. For exact sizing, enable custom cores/memory on one HVM plan.</Notice>)}
        {target.layoutId > 0 && cloudOpts && !plans.length && <Notice tone="warn">This layout has no plans in the selected cloud. That usually means it is not an HVM layout.</Notice>}
      </div>

      <div className="panel">
        <h2 className="panel-title">Network mapping</h2>
        <p className="muted small">Each source network (a VMware port group, or the network named in an OVF or in the VM settings of a VMDK) is mapped to a VME network. MAC addresses change after migration.</p>
        {portGroups.length === 0 && <p className="muted">The selected VMs have no network adapters.</p>}
        <table className="grid netmap">
          <thead><tr><th>Port group VMware</th><th>Network VME</th></tr></thead>
          <tbody>
            {portGroups.map(([id, name]) => (
              <tr key={id}>
                <td className="mono small" title={id}>{name}</td>
                <td>
                  <select aria-label={`VME network for ${name}`} value={String(target.networkMap[id] ?? '')} disabled={!cloudOpts}
                    onChange={(e) => set('networkMap', { ...target.networkMap, [id]: e.target.value ? Number(e.target.value) : '' })}>
                    <option value="">{cloudOpts ? 'Select network' : 'Select a cloud first'}</option>
                    {cloudOpts?.networks.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {debug && (
        <Dialog title="VME API response (diagnostics)" onClose={() => setDebug(null)} wide>
          <p className="muted small">Contains no passwords or tokens. Copy it and send it to whoever is helping you troubleshoot.</p>
          <button type="button" className="btn small" onClick={() => navigator.clipboard?.writeText(debug).catch(() => {})}>Copy</button>
          <pre className="json">{debug}</pre>
        </Dialog>
      )}
    </div>
  );
}

function StepTransfer({ options, setOptions, plans, busy, err, onRecheck, runnable, sourceKind, status }: {
  options: JobOptions;
  setOptions: React.Dispatch<React.SetStateAction<JobOptions>>;
  plans: PlanRow[] | null;
  busy: boolean;
  err: string;
  onRecheck: () => void;
  runnable: VmDetail[];
  sourceKind: 'vcenter' | 'esxi' | 'vme' | 'files';
  status: StatusInfo | null;
}) {
  const setOpt = <K extends keyof JobOptions>(k: K, v: JobOptions[K]) => setOptions((o) => ({ ...o, [k]: v }));
  const anyAvail = (m: 'hotadd' | 'stream' | 'export') => (plans ?? []).some((p) => p.transfer !== undefined && 'available' in p && p.available[m].ok);
  const firstReason = (m: 'hotadd' | 'stream') => (plans ?? []).map((p) => ('available' in p ? p.available[m].reason : '')).find(Boolean);
  const tempdiskReason = (plans ?? []).map((p) => ('tempdisk' in p && !p.tempdisk.ok ? p.tempdisk.reason : '')).find(Boolean);
  const nameOf = (id: string) => runnable.find((d) => d.id === id)?.name ?? id;
  const esxiSaved = (status?.connections.sources ?? []).some((s) => s.kind === 'esxi');

  const warm = !!options.warm;
  const vmware = sourceKind === 'vcenter' || sourceKind === 'esxi';
  // Warm reads snapshots with HotAdd only. The drivers go in while the VM runs, so the precheck with fixes is turned on.
  const pickType = (v: 'cold' | 'warm') => setOptions((o) => v === 'warm'
    ? { ...o, warm: true, syncMinutes: o.syncMinutes ?? DEFAULT_SYNC_MINUTES, precheckMode: (o.precheckMode ?? 'skip') === 'skip' ? 'required' : o.precheckMode, precheckFix: true }
    : { ...o, warm: false });

  return (
    <div className="cols transfer">
      {vmware ? (
        <div className="panel span-all">
          <ChoiceList label="Migration type" help={<HelpButton topic="warm" label="Warm migration" />} value={warm ? 'warm' : 'cold'} onChange={pickType} options={[
            { value: 'cold', title: 'Cold', body: 'The VM is shut down first, then its disks are copied and the instance starts. Downtime: the whole copy.' },
            { value: 'warm', title: 'Warm', body: 'The disks are copied while the VM runs, then only the changes are synced on a schedule. The VM is shut down when you click Cut over on the Jobs page; downtime is the last sync plus the start.',
              disabledReason: plans && !busy && !anyAvail('hotadd') ? `Needs HotAdd, not available: ${firstReason('hotadd') ?? ''}` : undefined },
          ]} />
          {warm && (
            <div className="warm-opts">
              <Field label="Sync every" hint="Each sync takes a snapshot, copies the changed areas into the stopped instance, and removes the snapshot.">
                <select value={options.syncMinutes ?? DEFAULT_SYNC_MINUTES} onChange={(e) => setOpt('syncMinutes', Number(e.target.value))}>
                  {SYNC_MINUTES.map((m) => <option key={m} value={m}>{syncEvery(m)}</option>)}
                </select>
              </Field>
              <p className="hint">Warm turns on the precheck with fixes, so the VirtIO drivers go into each running guest before the first copy, without a reboot. Windows also gets them injected at the cutover. Read method: HotAdd. Changed Block Tracking is turned on for each VM.</p>
            </div>
          )}
        </div>
      ) : null}
      {sourceKind === 'files' ? (
        <div className="panel">
          <p className="option-title">How the disk is read</p>
          <p>Imported files are read where they are: a disk inside an OVA is read from the archive directly, so nothing is unpacked or downloaded first. The work folder only needs room for the converted qcow2.</p>
        </div>
      ) : sourceKind === 'vme' ? (
        <div className="panel">
          <p className="option-title">How the disk is read</p>
          <p>Once the source instance is stopped, each volume is copied from its HVM node over SSH into the work folder, converted to qcow2, and the copy is removed. The work folder needs room for the largest disk plus the qcow2 files. The source instance is not changed.</p>
        </div>
      ) : (
      <div className="panel">
        <ChoiceList label="How the disk is read" help={<HelpButton topic="read" label="Reading the disk" />} value={options.transfer ?? 'auto'} onChange={(v) => setOpt('transfer', v)} options={[
          { value: 'auto', title: 'Automatic', body: warm ? 'HotAdd for every VM: a warm migration reads its snapshots that way.' : 'Chosen per VM: NFS mount, then HotAdd, then Stream, then Export.' },
          { value: 'hotadd', title: 'HotAdd', body: 'The source disk is attached to the worker VM (non-persistent) and read straight from storage. Fastest, no HTTP.',
            disabledReason: plans && !busy && !anyAvail('hotadd') ? `Not available: ${firstReason('hotadd') ?? ''}` : undefined },
          { value: 'stream', title: 'Stream', body: 'Read over HTTPS and converted on the fly. The work location only needs room for the qcow2.',
            disabledReason: warm ? 'Not for a warm migration.' : plans && !busy && !anyAvail('stream') ? `Not available: ${firstReason('stream') ?? ''}` : undefined },
          { value: 'export', title: 'Export', body: 'Downloads the full VMDK to the work location, then converts. Slowest and needs about 2x the disk size, but always works.',
            disabledReason: warm ? 'Not for a warm migration.' : undefined },
        ]} />
        <p className="hint"><button type="button" className="link-btn" onClick={() => openHelp('choose')}>Which method fits which situation</button></p>
      </div>
      )}
      <div className="panel">
        <ChoiceList label="Work location (temporary files)" help={<HelpButton topic="work" label="Work location" />} value={options.workTarget ?? 'auto'} onChange={(v) => setOpt('workTarget', v)} options={[
          { value: 'auto', title: 'Automatic', body: 'Work folder when it has room, otherwise a temporary vdisk.' },
          { value: 'folder', title: 'Work folder', body: <>The path set under <a href="#/storage">Storage</a>: worker disk, SMB share or NFS. Currently <code>{status?.workDir}</code>.</> },
          { value: 'tempdisk', title: 'Temporary vdisk', body: 'A new thin disk is created on the chosen datastore, attached to the worker, and deleted after the job.',
            disabledReason: plans && !busy && tempdiskReason ? `Not available: ${tempdiskReason}` : undefined },
        ]} />
        {sourceKind === 'vcenter' && (
          <label className="check">
            <input type="checkbox" checked={options.directHost !== false} onChange={(e) => setOpt('directHost', e.target.checked)} />
            <span>Read data directly from the ESXi host (Stream and Export) instead of through vCenter, when the host's credentials are saved in Connections.
              {!esxiSaved && <span className="muted"> No ESXi host saved yet.</span>}</span>
          </label>
        )}
        <div className="option-block">
          <p className="option-title with-help">qcow2 compression <HelpButton topic="compress" label="Compression" /></p>
          <Segmented label="qcow2 compression" value={options.compress ?? 'off'} onChange={(v) => setOpt('compress', v)}
            options={[['off', 'Off'], ['zlib', 'zlib'], ['zstd', 'zstd']]} />
          <p className="hint">
            {(options.compress ?? 'off') === 'off'
              ? 'Fastest convert. The upload is as large as the used data.'
              : 'Smaller, faster upload when the link to VME is slow, at the cost of more CPU on the worker. zstd is faster than zlib.'}
          </p>
          {options.compress === 'zstd' && status && !status.tools.qemuZstd && (
            <Notice tone="warn">qemu-img on the worker does not support zstd. Use zlib.</Notice>
          )}
        </div>
      </div>

      <div className="panel span-all">
        <div className="panel-head">
          <h2 className="panel-title">Check result per VM</h2>
          <button type="button" className="btn small" onClick={onRecheck} disabled={busy}>{busy ? 'Checking...' : 'Check again'}</button>
        </div>
        {err && <Notice tone="bad" title="Check failed">{err}</Notice>}
        {busy && !plans && <Loading>Checking worker, host and work space for each VM...</Loading>}
        {plans && (
          <div className="table-wrap">
            <table className="grid">
              <thead><tr><th>VM</th><th>Transfer</th><th>Read from</th><th>Work location</th><th className="num">Max. space</th><th>Notes</th></tr></thead>
              <tbody>
                {plans.map((p) => (
                  <tr key={p.vmId} className={busy ? 'stale' : ''}>
                    <td className="strong">{nameOf(p.vmId)}</td>
                    {p.transfer && !p.error ? (
                      <>
                        <td><Tag tone="ok">{TRANSFER_LABEL[p.transfer]}</Tag></td>
                        <td className="mono small">{(p as TransferPlan).readFrom}</td>
                        <td>{(p as TransferPlan).workTarget === 'tempdisk' ? 'Temporary vdisk' : 'Work folder'}</td>
                        <td className="num">{fmtGiB((p as TransferPlan).needBytes)}</td>
                        <td className="small">
                          {(p as TransferPlan).notes.join(' ') || (p as TransferPlan).available[p.transfer]?.reason}
                          {((p as TransferPlan).space ?? []).map((c) => (
                            <span key={c.where} className="space-line">
                              <Tag tone={c.verdict === 'ok' ? 'ok' : c.verdict === 'tight' ? 'warn' : c.verdict === 'blocked' ? 'bad' : 'neutral'}>{SPACE_WORD[c.verdict]}</Tag> {c.where}: {c.note}
                            </span>
                          ))}
                          {(p as TransferPlan).estimate && (
                            <span className="space-line">Estimate: about {fmtDur((p as TransferPlan).estimate!.seconds)}, from the {(p as TransferPlan).estimate!.basis}.</span>
                          )}
                        </td>
                      </>
                    ) : (
                      <td colSpan={5}><Tag tone="bad">Not possible</Tag> <span className="small">{p.error}</span></td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="hint">VMs that cannot be moved with these choices are skipped when the jobs are created. Change the choices above or fix the cause, then Check again.</p>
      </div>
    </div>
  );
}

const SPACE_WORD = { ok: 'Room', tight: 'Tight', blocked: 'Too full', 'not-checked': 'Not checked' } as const;
const fmtDur = (s: number) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : `${(s / 3600).toFixed(1)} h`);

function StepReview({ sourceLabelText, sourceId, fromFiles, fromVme, vmeName, toRun, excluded, plans, target, setTarget, opts, cloudOpts, portGroups, options, setOptions, onSubmitted, status, onRefresh, refreshing, footerSlot, problemSlot }: {
  sourceLabelText: string;
  sourceId: string;
  fromFiles: boolean;
  fromVme: boolean;
  vmeName: string;
  toRun: VmDetail[];
  excluded: VmDetail[];
  plans: TransferPlan[];
  target: TargetSpec;
  setTarget: React.Dispatch<React.SetStateAction<TargetSpec>>;
  opts: VmeTargetOptions | null;
  cloudOpts: VmeCloudOptions | null;
  portGroups: Array<[string, string]>;
  options: JobOptions;
  setOptions: React.Dispatch<React.SetStateAction<JobOptions>>;
  onSubmitted: (dryRun: boolean) => void;
  status: StatusInfo | null;
  onRefresh: () => void;
  refreshing: boolean;
  footerSlot: HTMLElement | null;
  problemSlot: HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const setOpt = <K extends keyof JobOptions>(k: K, v: JobOptions[K]) => setOptions((o) => ({ ...o, [k]: v }));
  const poweredOn = toRun.filter((d) => d.powerState === 'POWERED_ON');
  const totalDisk = toRun.reduce((s, d) => s + d.disks.reduce((a, x) => a + x.capacityBytes, 0), 0);
  const name = <T extends { id: number | string; name: string }>(list: T[] | undefined, id: unknown) => list?.find((x) => String(x.id) === String(id))?.name ?? String(id || '');
  const it = opts?.instanceTypes.find((t) => t.code === target.instanceTypeCode);
  const modes = [...new Set(plans.map((p) => TRANSFER_LABEL[p.transfer!]))].join(', ');
  const mustShutdownOk = options.dryRun || !poweredOn.length || options.allowShutdown;
  const warm = !!options.warm && !fromFiles && !fromVme;
  const every = options.syncMinutes ?? DEFAULT_SYNC_MINUTES;
  const everyText = syncEvery(every);
  const accounts = status?.guestAccounts ?? [];
  const winVms = toRun.filter(isWindowsVm);
  const linVms = toRun.filter((d) => !isWindowsVm(d));
  const pcMode = options.precheckMode ?? 'skip';
  const offVms = toRun.filter((d) => d.powerState !== 'POWERED_ON');
  const withMedia = toRun.filter((d) => d.cdroms?.some((c) => c.media !== 'none'));
  const multiVms = toRun.filter((d) => d.disks.length > 1);
  const slesVms = toRun.filter(isSles11);
  const legacyVms = winVms.filter((d) => usesLegacyBus(d, options.windowsLegacy));
  const oldWinVms = winVms.filter(isOldWindows);
  const hostVms = toRun.filter((d) => d.disks.length > 1 || (isSles11(d) && options.slesConvert !== false) || usesLegacyBus(d, options.windowsLegacy));
  // HVM hosts of the VME Manager the instances go to; nodes of another cluster cannot finish these jobs.
  const hvmCount = (status?.hvmHosts ?? []).filter((h) => !target.vmeId || h.vmeId === target.vmeId).length;
  const fixKeys = options.precheckFixKeys ?? ALL_FIX_KEYS;
  const fixLabel = fixKeys.length === ALL_FIX_KEYS.length ? 'all items' : fixKeys.join(', ') || 'no items';
  const toggleFix = (k: string, on: boolean) => setOpt('precheckFixKeys', on ? [...new Set([...fixKeys, k])] : fixKeys.filter((x) => x !== k));
  const precheckBlock: string[] = [];
  if (pcMode === 'required' && !fromFiles && !fromVme) {
    if (winVms.length && !options.guestAccountWindows) precheckBlock.push(`Select a Windows account for the precheck (${winVms.length} Windows VM${winVms.length === 1 ? '' : 's'}).`);
    if (linVms.length && !options.guestAccountLinux) precheckBlock.push(`Select a Linux account for the precheck (${linVms.length} Linux VM${linVms.length === 1 ? '' : 's'}).`);
    if (offVms.length) precheckBlock.push(`${offVms.map((d) => d.name).join(', ')} is off: the precheck needs the VM running. Power it on, or choose Warn only / Skip.`);
  }
  const PC_LABEL = { required: 'Required', warn: 'Warn only', skip: 'Skipped' } as const;

  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.post<MigrationJob[]>('/api/jobs', { sourceId, vms: toRun.map((d) => ({ id: d.id, name: d.name, instanceName: options.instanceNames?.[d.id] ?? '' })), target, options });
      setConfirming(false);
      onSubmitted(options.dryRun);
      go('jobs');
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  const showPreview = async () => {
    setErr('');
    try { setPreview(JSON.stringify(await api.post<unknown>('/api/jobs/preview', { sourceId, vmId: toRun[0].id, target, ...nameOf(toRun[0]) }), null, 2)); }
    catch (x) { setErr((x as Error).message); }
  };

  const nameOf = (d: VmDetail) => ({ namePrefix: options.namePrefix, nameSuffix: options.nameSuffix, instanceName: options.instanceNames?.[d.id] ?? '' });
  const finalNames = toRun.map((d) => instanceNameFor(d.name, nameOf(d)).toLowerCase());
  const dupNames = new Set(finalNames.filter((n, i) => finalNames.indexOf(n) !== i));
  const nameBlock = toRun.map((d) => instanceNameProblem(d.name, nameOf(d))).find(Boolean)
    || (dupNames.size ? `Two VMs would get the same instance name "${[...dupNames][0]}".` : '');
  const runBlock = !toRun.length ? 'No VM can be run.'
    : nameBlock ? `Instance name: ${nameBlock}`
    : (precheckBlock[0] ?? (!mustShutdownOk ? `${poweredOn.length} VM${poweredOn.length === 1 ? ' is' : 's are'} still on: allow guest shutdown in the Shutdown section.` : ''))
      || (!options.dryRun && hostVms.length && !hvmCount ? `${vmCount(hostVms.length)} need${hostVms.length === 1 ? 's' : ''} an HVM host of ${vmeName || 'this VME Manager'}: add one under Connections.` : '')
      || (!options.dryRun && warm && !hvmCount ? `A warm migration writes into the instance volumes through an HVM host of ${vmeName || 'this VME Manager'}: add one under Connections.` : '');
  const v2vReady = status?.tools ? status.tools.v2v : true;
  const dryNote = options.dryRun ? <Tag tone="skipped">Not used in a dry run</Tag> : null;

  return (
    <div className="review">
      <div className="review-main">
        {fromFiles ? (
          <>
            <section className="panel stage" aria-labelledby="st-precheck">
              <div className="stage-head"><h2 className="panel-title" id="st-precheck"><span className="stage-num">1</span> Precheck in the source VM</h2><Tag tone="skipped">Not for imported files</Tag></div>
              <p className="muted small">An imported file has no running VM to check. Windows gets the VirtIO drivers injected into the converted disk (step 3). Linux needs the VirtIO modules in its initramfs already: run the kit in the VM before it is exported, or <a href="#/toolkit/precheck">Toolkit, Precheck by address</a> on the original VM.</p>
            </section>
            <section className="panel stage" aria-labelledby="st-shutdown">
              <div className="stage-head"><h2 className="panel-title" id="st-shutdown"><span className="stage-num">2</span> Source VM shutdown</h2><Tag tone="skipped">Not for imported files</Tag></div>
              <p className="muted small">Nothing to shut down: the disks are read from the files, which are not changed.</p>
            </section>
          </>
        ) : (<>
        {fromVme ? (
          <section className="panel stage" aria-labelledby="st-precheck">
            <div className="stage-head"><h2 className="panel-title" id="st-precheck"><span className="stage-num">1</span> Precheck in the source VM</h2><Tag tone="skipped">Not for a VME source</Tag></div>
            <p className="muted small">The guest already boots on VME with VirtIO drivers, so there is nothing to prepare inside it. Windows legacy mode still gives the new instance SATA disks and an e1000 NIC.</p>
          </section>
        ) : (
        <section className="panel stage" aria-labelledby="st-precheck">
          <div className="stage-head"><h2 className="panel-title" id="st-precheck"><span className="stage-num">1</span> Precheck in the source VM</h2></div>
          <p className="muted small">The precheck kit runs inside the VM through VMware Tools, before the VM is shut down. Without Guest Operations it checks over WinRM or SSH instead, and applies no fixes.</p>
          <Segmented label="Precheck mode" value={pcMode} onChange={(v) => setOpt('precheckMode', v)}
            options={[['required', 'Required'], ['warn', 'Warn only'], ['skip', 'Skip']]} />
          <p className="hint">{pcMode === 'required'
            ? 'A FAIL, or a precheck that cannot run, stops the job before the VM is shut down.'
            : pcMode === 'warn' ? 'Results go to the log; the job continues even with a FAIL.' : 'Not run. VirtIO drivers must already be prepared by hand.'}</p>
          {pcMode !== 'skip' && (
            <>
              {accounts.length === 0 && <Notice tone="info">No guest accounts yet. Add one under <a href="#/connections">Connections</a>, Guest accounts.</Notice>}
              <div className="form-grid two">
                {winVms.length > 0 && (
                  <Field label={`Windows account (${winVms.length} VM${winVms.length === 1 ? '' : 's'})`} hint="The built-in Administrator (.\Administrator); other admins are limited by UAC. Also used for the role check and the Entra Connect pause.">
                    <select value={options.guestAccountWindows ?? ''} onChange={(e) => setOpt('guestAccountWindows', e.target.value || undefined)}>
                      <option value="">Select account</option>
                      {accounts.filter((a) => a.os === 'windows').map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
                    </select>
                  </Field>
                )}
                {linVms.length > 0 && (
                  <Field label={`Linux account (${linVms.length} VM${linVms.length === 1 ? '' : 's'})`} hint="root, or a user with sudo.">
                    <select value={options.guestAccountLinux ?? ''} onChange={(e) => setOpt('guestAccountLinux', e.target.value || undefined)}>
                      <option value="">Select account</option>
                      {accounts.filter((a) => a.os === 'linux').map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
                    </select>
                  </Field>
                )}
              </div>
              <label className="check">
                <input type="checkbox" checked={!!options.precheckFix} onChange={(e) => setOpt('precheckFix', e.target.checked)} />
                <span>Automatically fix the items the kit offers
                  <span className="muted"> {options.dryRun ? 'A dry run only lists the items that would be fixed.' : 'Changes the source VM; make sure a snapshot or backup exists.'}</span></span>
              </label>
              {options.precheckFix && (
                <div className="fix-keys">
                  <p className="hint">Same as answering y/N in the kit. Linux reboots once when something changed; Windows is shut down without a reboot.</p>
                  {FIX_GROUPS.filter((g) => (g.id === 'windows' ? winVms.length : linVms.length) > 0).map((g) => (
                    <fieldset key={g.id} className="fix-group">
                      <legend>{g.title}</legend>
                      {g.keys.filter((k) => !(g.id === 'sles11' && k.key === 'fstab')).map((k) => (
                        <label key={k.key} className="check">
                          <input type="checkbox" checked={fixKeys.includes(k.key)} onChange={(e) => toggleFix(k.key, e.target.checked)} />
                          <span>{k.label} <code className="small">{k.key}</code>{k.note && <span className="muted"> {k.note}</span>}</span>
                        </label>
                      ))}
                    </fieldset>
                  ))}
                </div>
              )}
              {linVms.length > 0 && (
                <label className="check">
                  <input type="checkbox" checked={options.legacyPrep !== false} onChange={(e) => setOpt('legacyPrep', e.target.checked)} />
                  <span>Prepare older Linux for VME <HelpButton topic="legacy" label="Older Linux" />
                    <span className="muted"> {vmCount(linVms.length)}. VMware display driver, VMware Tools at boot, NIC names pinned to the VMware MAC, ifcfg HWADDR. {options.dryRun ? 'A dry run only lists what it would change.' : 'Applied even without auto-fix: nothing changes while the VM runs on VMware; backups go to /var/lib/vme-precheck/backup.'}</span></span>
                </label>
              )}
            </>
          )}
          {precheckBlock.length > 0 && (
            <Notice tone="warn">
              <ul className="plain-list">{precheckBlock.map((p) => <li key={p}>{p}</li>)}</ul>
              {offVms.length > 0 && pcMode === 'required' && (
                <button type="button" className="btn small" onClick={onRefresh} disabled={refreshing}>{refreshing ? 'Checking...' : 'Check VM state again'}</button>
              )}
            </Notice>
          )}
        </section>
        )}

        <section className="panel stage" aria-labelledby="st-shutdown">
          <div className="stage-head"><h2 className="panel-title" id="st-shutdown"><span className="stage-num">2</span> Source VM shutdown</h2>{dryNote}</div>
          {fromVme && <p className="muted small">The source instance is stopped through VME Manager and stays stopped; it is never deleted.</p>}
          <fieldset className="opts" disabled={options.dryRun}>
            <legend className="sr-only">Shutdown options</legend>
            <label className="check"><input type="checkbox" checked={options.allowShutdown} onChange={(e) => setOpt('allowShutdown', e.target.checked)} /> Allow guest shutdown for VMs that are on{poweredOn.length > 0 && <span className="muted"> ({poweredOn.length} on)</span>}</label>
            <label className="check indent"><input type="checkbox" checked={options.allowHardStop} onChange={(e) => setOpt('allowHardStop', e.target.checked)} disabled={!options.allowShutdown} /> Force power off after the timeout</label>
            <Field label="Shutdown timeout (seconds)"><input type="number" min={60} step={30} value={options.shutdownTimeoutSec} onChange={(e) => setOpt('shutdownTimeoutSec', Number(e.target.value))} /></Field>
            {!fromVme && (
              <label className="check">
                <input type="checkbox" checked={!!options.ejectCdrom} onChange={(e) => setOpt('ejectCdrom', e.target.checked)} />
                <span>Eject CD-ROM media after shutdown
                  <span className="muted"> {withMedia.length ? 'The ISO path is written to the job log so it can be mounted again.' : 'None of the selected VMs has CD-ROM media.'}</span></span>
              </label>
            )}
            {withMedia.length > 0 && (
              <ul className="plain-list small media-list">
                {withMedia.map((d) => d.cdroms!.filter((c) => c.media !== 'none').map((c) => (
                  <li key={d.id + c.key}><strong>{d.name}</strong> <span className="mono">{c.iso ?? 'ESXi host physical drive'}</span></li>
                )))}
              </ul>
            )}
          </fieldset>
        </section>
        </>)}

        <section className="panel stage" aria-labelledby="st-disk">
          <div className="stage-head"><h2 className="panel-title with-help" id="st-disk"><span className="stage-num">3</span> Disk and drivers <HelpButton topic="windows" label="Windows drivers" /></h2>{dryNote}</div>
          <fieldset className="opts" disabled={options.dryRun}>
            <legend className="sr-only">Disk options</legend>
            {winVms.length > 0 && (
              <>
                {fromVme ? (
                  <p className="hint">VirtIO drivers: not installed again, the guest already runs on VME with them.</p>
                ) : (<>
                <label className="check">
                  <input type="checkbox" checked={options.offlineFix !== false} onChange={(e) => setOpt('offlineFix', e.target.checked)} />
                  <span>Install VirtIO drivers into the converted disk (virt-v2v)
                    <span className="muted"> Recommended for {winVms.length} Windows VM{winVms.length === 1 ? '' : 's'}. Only the qcow2 copy is changed; adds 2-5 minutes per VM.</span></span>
                </label>
                {options.offlineFix !== false && !v2vReady && (
                  <Notice tone="warn">The worker is not ready: {status?.tools.v2vReason ?? 'virt-v2v is missing'}. Run install.sh again. Until then, Windows migrations stop at preflight.</Notice>
                )}
                {options.offlineFix === false && <Notice tone="warn">Without this, Windows can stop with INACCESSIBLE_BOOT_DEVICE on VME even when the precheck passed.</Notice>}
                </>)}
                <div className="option-block">
                  <p className="option-title with-help">Windows legacy mode <HelpButton topic="legacywin" label="Windows legacy mode" /></p>
                  <Segmented label="Windows legacy mode" value={options.windowsLegacy ?? 'auto'} onChange={(v) => setOpt('windowsLegacy', v)}
                    options={[['auto', 'Automatic'], ['on', 'Always'], ['off', 'Never']]} />
                  <p className="hint">SATA disks and an e1000 NIC instead of VirtIO, with the inbox Windows drivers. Automatic uses it for Windows older than Server 2012{oldWinVms.length ? `: ${oldWinVms.map((d) => d.name).join(', ')}` : ' (none selected)'}. Slower than VirtIO; needs an HVM host.</p>
                  {options.windowsLegacy === 'off' && oldWinVms.length > 0 && <Notice tone="warn">{oldWinVms.map((d) => d.name).join(', ')}: current virtio-win has no drivers for this Windows. Expect a boot failure on VME.</Notice>}
                </div>
                <label className="check">
                  <input type="checkbox" checked={options.pauseEntraSync !== false} onChange={(e) => setOpt('pauseEntraSync', e.target.checked)} disabled={pcMode === 'skip'} />
                  <span>Pause Entra Connect sync before the shutdown, on VMs where the role check finds it
                    <span className="muted"> {pcMode === 'skip' ? 'Needs the precheck, which is skipped.' : 'Only one sync server may run per tenant. Turn it back on in the new VM once it is checked.'}</span></span>
                </label>
              </>
            )}
            {fromFiles || fromVme ? (
              <p className="hint">{fromFiles
                ? 'Static IP: imported files carry no IP settings, so the guest starts with the network configuration saved on its disk. Check the address after the first boot.'
                : 'Static IP: not read from a VME source. The new NIC gets another MAC address: Windows sees a new adapter without the old static address, so set it again after the first boot. Linux keeps its configuration when it is not bound to the MAC.'}</p>
            ) : (
              <label className="check">
                <input type="checkbox" checked={options.keepStaticIp !== false} onChange={(e) => setOpt('keepStaticIp', e.target.checked)} />
                <span>Keep the static IP <HelpButton topic="staticip" label="Static IP" />
                  <span className="muted"> Read from VMware Tools before the shutdown and set on the new NIC: Windows by a first-boot service, Linux by adjusting its network files on the converted disk. The VM must be on when the job starts.</span></span>
              </label>
            )}
            {multiVms.length > 0 && (
              <div className="option-block">
                <p className="option-title with-help">Data disks ({vmCount(multiVms.length)}) <HelpButton topic="multidisk" label="Multi-disk VMs" /></p>
                <p className="hint">The first disk becomes the VME image. VME creates one empty volume per data disk, and the job writes each converted disk into its volume over SSH on the HVM host, with the instance stopped. Volumes are matched by order and size; if they do not match, nothing is written.</p>
                <label className="check">
                  <input type="checkbox" checked={options.disksPrep !== false} onChange={(e) => setOpt('disksPrep', e.target.checked)} disabled={pcMode === 'skip'} />
                  <span>Run the kit's multi-disk check during precheck
                    <span className="muted"> {pcMode === 'skip' ? 'Precheck is skipped, so this does not run.' : 'Saves the disk layout in the VM. With automatic fixes on, also switches fstab to UUID (Linux) or the SAN policy to OnlineAll (Windows). nofail is never set automatically.'}</span></span>
                </label>
              </div>
            )}
            {slesVms.length > 0 && (
              <label className="check">
                <input type="checkbox" checked={options.slesConvert !== false} onChange={(e) => setOpt('slesConvert', e.target.checked)} />
                <span>Switch SLES 11 instances to SATA disks and an e1000 NIC on the HVM host <HelpButton topic="sles" label="SLES 11" />
                  <span className="muted"> {slesVms.map((d) => d.name).join(', ')}. The SLES 11 kernel has no VirtIO SCSI. The original definition is kept for a rollback.</span></span>
              </label>
            )}
            {hostVms.length > 0 && !hvmCount && (
              <Notice tone="warn">No HVM host saved. {vmCount(hostVms.length)} need{hostVms.length === 1 ? 's' : ''} SSH access to a VME node after provisioning: add one under <a href="#/connections">Connections</a>, HVM hosts. A dry run still checks everything else.</Notice>
            )}
            <label className="check"><input type="checkbox" checked={options.keepWorkFiles} onChange={(e) => setOpt('keepWorkFiles', e.target.checked)} /> Keep the VMDK/qcow2 files afterwards<span className="muted"> (not for a temporary vdisk)</span></label>
          </fieldset>
        </section>

        <section className="panel stage" aria-labelledby="st-vme">
          <div className="stage-head"><h2 className="panel-title" id="st-vme"><span className="stage-num">4</span> Instance in VME</h2></div>
          <fieldset className="opts">
            <legend className="sr-only">Instance names</legend>
            <div className="name-affix">
              <Field label="Prefix">
                <input value={options.namePrefix ?? ''} onChange={(e) => setOpt('namePrefix', e.target.value)} placeholder="for example: VME-"
                  aria-invalid={!!namePartProblem('Prefix', options.namePrefix)} spellCheck={false} autoCapitalize="off" />
              </Field>
              <Field label="Suffix">
                <input value={options.nameSuffix} onChange={(e) => setOpt('nameSuffix', e.target.value)} placeholder="for example: -vme"
                  aria-invalid={!!namePartProblem('Suffix', options.nameSuffix)} spellCheck={false} autoCapitalize="off" />
              </Field>
            </div>
            <p className="hint">Letters, digits and - only. Spaces, _ and other symbols in a VM name become -, because VME uses the name as the domain name on the HVM node.</p>
            {toRun.length > 0 && (
              <div className="table-wrap">
                <table className="grid names">
                  <thead><tr><th>VM in VMware</th><th>Name in VME (leave empty to keep it)</th><th>Instance name</th></tr></thead>
                  <tbody>
                    {toRun.map((d) => {
                      const typed = options.instanceNames?.[d.id] ?? '';
                      const o = { namePrefix: options.namePrefix, nameSuffix: options.nameSuffix, instanceName: typed };
                      const problem = instanceNameProblem(d.name, o) || (dupNames.has(instanceNameFor(d.name, o).toLowerCase()) ? 'Another VM gets the same name.' : '');
                      const id = `name-${d.id}`;
                      return (
                        <tr key={d.id}>
                          <td className="small">{d.name}</td>
                          <td>
                            <input id={id} className="name-input" value={typed} placeholder={cleanName(d.name)} aria-label={`Name in VME for ${d.name}`}
                              aria-invalid={!!problem} aria-describedby={problem ? `${id}-err` : undefined} spellCheck={false} autoCapitalize="off"
                              onChange={(e) => setOpt('instanceNames', { ...(options.instanceNames ?? {}), [d.id]: e.target.value })} />
                          </td>
                          <td>
                            {problem
                              ? <span id={`${id}-err`} className="error-text small">{problem}</span>
                              : <span className="mono small">{instanceNameFor(d.name, o)}</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </fieldset>
          <fieldset className="opts" disabled={options.dryRun}>
            <legend className="sr-only">Instance options</legend>
            <div className="option-block">
              <p className="option-title">After the instance is created {dryNote}</p>
              <Segmented label="After the instance is created" value={options.powerAfter ?? 'on'} onChange={(v) => setOpt('powerAfter', v)} disabled={options.dryRun}
                options={[['on', 'Leave it on'], ['off', 'Stop it']]} />
              <p className="hint">VME always starts an instance when it is created; "Stop it" stops it once it reports running.</p>
            </div>
            <div className="option-block">
              <p className="option-title">VME agent {dryNote}</p>
              <Segmented label="VME agent" value={options.vmeAgent ?? 'off'} onChange={(v) => setOpt('vmeAgent', v)} disabled={options.dryRun}
                options={[['auto', 'Install from the worker'], ['script', 'Prepare the script only'], ['off', 'Off']]} />
              <p className="hint">{options.vmeAgent === 'script'
                ? 'The job page offers the install script for this VM; you run it in the VM yourself.'
                : options.vmeAgent === 'off'
                  ? 'No agent. You can install it later from Toolkit, VME agents.'
                  : 'Once the instance runs, the worker signs in to it with the guest account above (WinRM 5985 or SSH 22) and installs the agent. The VM must reach the VME Manager on port 443. If it fails, the job ends with a warning and the script to run by hand.'}
                {options.powerAfter === 'off' && options.vmeAgent !== 'off' ? ' Skipped while "Stop it" is chosen.' : ''}</p>
            </div>
            <details className="advanced">
              <summary>Advanced</summary>
              <Field label="Image config key in the provisioning payload" hint="Default imageId. Match the payload of an HVM instance created in the VME UI.">
                <input value={target.imageConfigKey} onChange={(e) => setTarget((t) => ({ ...t, imageConfigKey: e.target.value }))} />
              </Field>
            </details>
          </fieldset>
        </section>
      </div>

      <aside className="review-side">
        <div className="panel">
          <h2 className="panel-title">Run type</h2>
          <Segmented label="Run type" value={options.dryRun ? 'dry' : 'real'} onChange={(v) => setOpt('dryRun', v === 'dry')}
            options={[['dry', 'Dry run (check only)'], ['real', 'Real migration']]} />
          <p className="hint">{options.dryRun
            ? 'Preflight and precheck only. The source VM is not touched.'
            : warm ? `The disks are copied while the source VMs run and synced every ${everyText}. Each VM is shut down only when you click Cut over on the Jobs page. The source VM is not deleted.`
            : 'The source VM is shut down, its disk is moved, and an instance is created in VME. The source VM is not deleted.'}</p>
          {err && <Notice tone="bad" title="The job could not be created">{err}</Notice>}
        </div>
        <div className="panel">
          <div className="stage-head">
            <h2 className="panel-title">Summary</h2>
            <button type="button" className="btn small" onClick={showPreview} disabled={!toRun.length}>View payload</button>
          </div>
          <dl className="summary">
            <dt>Source</dt><dd className="mono">{sourceLabelText}</dd>
            <dt>VME Manager</dt><dd>{vmeName}</dd>
            <dt>VM ({toRun.length})</dt><dd>{toRun.map((d) => d.name).join(', ')}</dd>
            <dt>Instance name{toRun.length === 1 ? '' : 's'}</dt><dd className="mono">{nameBlock ? <span className="bad-text">Fix the names in section 4</span> : toRun.map((d) => instanceNameFor(d.name, nameOf(d))).join(', ')}</dd>
            {excluded.length > 0 && <><dt>Skipped</dt><dd className="bad-text">{excluded.map((d) => d.name).join(', ')}</dd></>}
            <dt>Total disk</dt><dd>{fmtGiB(totalDisk)}</dd>
            <dt>Cloud / group</dt><dd>{name(opts?.clouds, target.cloudId)} / {name(opts?.groups, target.groupId)}</dd>
            <dt>Layout</dt><dd>{it?.name} / {name(it?.layouts, target.layoutId)}</dd>
            <dt>Datastore</dt><dd>{target.datastoreId === 'auto' ? 'Automatic' : name(cloudOpts?.datastores, target.datastoreId)}</dd>
            <dt>Sizing</dt><dd>{target.sizing.mode === 'source' ? 'Match source VM' : target.sizing.mode === 'custom' ? `${target.sizing.cores} vCPU / ${target.sizing.memoryGiB} GB` : name(cloudOpts?.plans, target.planId)}</dd>
            <dt>Network</dt><dd>{portGroups.map(([id, n]) => `${n} to ${name(cloudOpts?.networks, target.networkMap[id])}`).join('; ') || 'No NICs'}</dd>
            <dt>Migration</dt><dd>{warm ? `Warm: synced every ${everyText}, cutover from the Jobs page` : 'Cold: shut down first, then copied'}</dd>
            <dt>Transfer</dt><dd>{modes}{options.compress && options.compress !== 'off' && !warm ? `, qcow2 ${options.compress}` : ''}</dd>
            <dt>Precheck</dt><dd>{fromFiles ? 'Not for imported files' : fromVme ? 'Not for a VME source' : <>{PC_LABEL[pcMode]}{pcMode !== 'skip' && options.precheckFix ? `, fix: ${fixLabel}${options.dryRun ? ' (listed only)' : ''}` : ''}{pcMode !== 'skip' && linVms.length > 0 && options.legacyPrep !== false ? ', older Linux prepared' : ''}</>}</dd>
            {winVms.length > 0 && <><dt>Windows drivers</dt><dd>{fromVme ? 'Already in the guest' : options.offlineFix !== false ? 'Installed into the converted disk (virt-v2v)' : 'Not installed'}{legacyVms.length ? `; legacy mode (SATA + e1000) for ${legacyVms.map((d) => d.name).join(', ')}` : ''}</dd></>}
            <dt>Static IP</dt><dd>{fromFiles ? 'As saved inside the guest' : fromVme ? 'Not read: set it again on Windows' : options.keepStaticIp !== false ? 'Kept on the new NIC' : 'Not carried over (DHCP or set by hand)'}</dd>
            {multiVms.length > 0 && <><dt>Data disks</dt><dd>Written through the HVM host ({vmCount(multiVms.length)}, {multiVms.reduce((t, d) => t + d.disks.length - 1, 0)} disks)</dd></>}
            {slesVms.length > 0 && <><dt>SLES 11</dt><dd>{options.slesConvert !== false ? 'SATA disks and e1000 NIC on the HVM host' : 'Left on VirtIO (will most likely not boot)'}</dd></>}
            {withMedia.length > 0 && <><dt>CD-ROM</dt><dd>{options.ejectCdrom && !options.dryRun ? `Ejected after shutdown (${vmCount(withMedia.length)})` : `Media in ${vmCount(withMedia.length)}, left as is`}</dd></>}
            <dt>After creation</dt><dd>{options.powerAfter === 'off' ? 'Instance stopped' : 'Instance left on'}</dd>
            <dt>VME agent</dt><dd>{options.vmeAgent === 'auto' ? (options.powerAfter === 'off' ? 'Skipped (instance stopped)' : 'Installed from the worker') : options.vmeAgent === 'script' ? 'Script prepared, run by hand' : 'Off'}</dd>
          </dl>
        </div>
      </aside>

      {problemSlot && runBlock && createPortal(<span className="wizard-problem" role="status">{runBlock}</span>, problemSlot)}
      {footerSlot && createPortal(
        <>
          <button type="button" className={`btn ${options.dryRun || warm ? 'primary' : 'danger'}`} disabled={busy || !!runBlock}
            onClick={() => (options.dryRun ? submit() : setConfirming(true))}>
            {busy && options.dryRun ? 'Creating jobs...' : options.dryRun ? `Start dry run (${vmCount(toRun.length)})` : warm ? `Start warm sync for ${vmCount(toRun.length)}` : `Migrate ${vmCount(toRun.length)}`}
          </button>
        </>,
        footerSlot,
      )}

      {preview && (
        <Dialog title={`Payload for ${toRun[0]?.name}`} onClose={() => setPreview(null)} wide>
          <p className="muted small">What will be sent to VME Manager. The image ID is filled in after the upload.</p>
          <button type="button" className="btn small" onClick={() => navigator.clipboard?.writeText(preview).catch(() => {})}>Copy</button>
          <pre className="json">{preview}</pre>
        </Dialog>
      )}
      {confirming && warm && (
        <Dialog title={`Start the warm migration of ${vmCount(toRun.length)}?`} onClose={() => setConfirming(false)}>
          <ul className="confirm-list">
            <li><strong>Nothing is shut down now.</strong> The disks of {toRun.map((d) => d.name).join(', ')} are copied while the VMs run, then synced every {everyText}.</li>
            <li>Changed Block Tracking is turned on for each VM where it is off. Each copy takes a snapshot (no memory) and removes it when the disks are read.</li>
            <li>Each instance is created in VME from an empty image and stays stopped until its cutover.</li>
            {pcMode !== 'skip' && options.precheckFix && <li><strong>Automatic fixes on ({fixLabel}):</strong> the VirtIO drivers are installed in each running guest. No reboot.</li>}
            <li>The cutover (Jobs page, Cut over now) shuts the VM down, copies the last changes, {winVms.length && options.offlineFix !== false ? 'injects the drivers, ' : ''}{options.keepStaticIp !== false ? 'sets the static IP for the new NIC, ' : ''}and starts the instance. Downtime is that last step.</li>
            <li>The worker keeps a copy of each system disk until the cutover. Source VMs are never deleted.</li>
          </ul>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="btn primary" onClick={submit} disabled={busy}>{busy ? 'Creating jobs...' : `Yes, start warm sync for ${vmCount(toRun.length)}`}</button>
          </div>
        </Dialog>
      )}
      {confirming && !warm && (
        <Dialog title={`Migrate ${vmCount(toRun.length)}?`} onClose={() => setConfirming(false)}>
          <ul className="confirm-list">
            {poweredOn.length > 0 && <li><strong>{poweredOn.length} VM will be shut down:</strong> {poweredOn.map((d) => d.name).join(', ')}.</li>}
            <li>Transfer: {modes}. Downtime per VM lasts from shutdown until the instance runs in VME.</li>
            {pcMode !== 'skip' && options.precheckFix && <li><strong>Automatic fixes on ({fixLabel}):</strong> the items the kit offers are applied. Linux VMs reboot once in VMware when something changed; Windows VMs are shut down directly.</li>}
            {options.ejectCdrom && withMedia.length > 0 && <li>CD-ROM media is ejected in VMware for: {withMedia.map((d) => d.name).join(', ')}.</li>}
            {winVms.length > 0 && options.offlineFix !== false && !fromVme && <li>VirtIO drivers are installed into the converted disk of {winVms.length} Windows VM{winVms.length === 1 ? '' : 's'} before upload (virt-v2v). The first boot in VME can restart a few times.</li>}
            {hostVms.length > 0 && <li><strong>{vmCount(hostVms.length)} finish on the HVM host:</strong> VME starts each new instance once; the job stops it, {[multiVms.length ? 'writes the data disks' : '', (slesVms.length && options.slesConvert !== false) || legacyVms.length ? 'switches disks to SATA and the NIC to e1000' : ''].filter(Boolean).join(' and ')}, then {options.powerAfter === 'off' ? 'leaves it stopped' : 'starts it again'}.</li>}
            {options.keepStaticIp !== false && !fromFiles && !fromVme && <li>Static IP settings are read before the shutdown and set on the new NIC. Do not power the source VM on while the VME copy runs: both would use the same address.</li>}
            {options.powerAfter === 'off' && <li>Instances are stopped after provisioning.</li>}
            <li>Source VMs are not deleted and are not powered on again automatically. Roll back with the button on the Jobs page.</li>
          </ul>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="btn danger" onClick={submit} disabled={busy}>{busy ? 'Creating jobs...' : `Yes, migrate ${vmCount(toRun.length)}`}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
