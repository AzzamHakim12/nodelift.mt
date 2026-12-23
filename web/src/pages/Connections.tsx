import { useEffect, useState } from 'react';
import {
  api, timeShort, type ConnTest, type HvmTest, type PublicGuestAccount, type PublicHvmHost, type PublicSource, type PublicVme, type SourceKind, type StatusInfo,
} from '../api';
import { HelpButton } from '../help';
import { Dialog, Empty, Field, Loading, Notice, Segmented, Tag } from '../ui';
import { PasswordConfirm } from './System';
import { PageHead } from './Wizard';

interface ChangedCert { host: string; port: number; was: string; now: string; at: string }

/** Self-signed certificates that differ from the one pinned on first contact: connections to these hosts are refused. */
function ChangedCerts() {
  const [list, setList] = useState<ChangedCert[]>([]);
  const [ask, setAsk] = useState<ChangedCert | null>(null);
  const load = () => { api.get<ChangedCert[]>('/api/tls/changed').then(setList).catch(() => setList([])); };
  useEffect(load, []);
  if (!list.length) return null;
  return (
    <Notice tone="warn" title="A certificate changed">
      <p>Nodelift refuses these hosts because their certificate is not the one it saw first. Trust the new certificate only if it was replaced on purpose (renewed, host reinstalled); compare the SHA-256 with the one shown on the host.</p>
      <ul className="cert-changes">
        {list.map((c) => (
          <li key={`${c.host}:${c.port}`}>
            <span className="mono">{c.host}:{c.port}</span>
            <span className="small">first seen <span className="mono">{c.was}</span></span>
            <span className="small">now <span className="mono">{c.now}</span></span>
            <button type="button" className="btn small" onClick={() => setAsk(c)}>Trust the new certificate</button>
          </li>
        ))}
      </ul>
      {ask && (
        <PasswordConfirm
          title={`Trust the new certificate of ${ask.host}?`}
          action="Trust certificate"
          onClose={() => setAsk(null)}
          onConfirm={async (password) => { await api.post('/api/tls/trust', { host: ask.host, password }); setAsk(null); load(); }}
        >
          <p>The next connection to <span className="mono">{ask.host}</span> pins the certificate it presents then. Its SHA-256 should be <span className="mono">{ask.now}</span>.</p>
        </PasswordConfirm>
      )}
    </Notice>
  );
}

type AddKind = 'vcenter' | 'esxi' | 'vme' | 'hvm';

/** Connections whose last test failed: the nav badge counts these. */
export function failingTests(status: StatusInfo | null) {
  if (!status) return 0;
  const tests = [...status.connections.sources.map((s) => s.lastTest), ...(status.connections.vmes ?? []).map((v) => v.lastTest), ...(status.hvmHosts ?? []).map((h) => h.lastTest)];
  return tests.filter((t) => t && !t.ok).length;
}

/** The result of the last Test, kept by the server: chip, time, and the reason when it failed. */
function LastTest({ t }: { t?: ConnTest }) {
  if (!t) return <Tag tone="skipped">Not tested</Tag>;
  return (
    <span className="last-test">
      <Tag tone={t.ok ? 'ok' : 'bad'}>{t.ok ? 'Passed' : 'Failed'}</Tag>
      <span className="small muted">{timeShort(t.at)}</span>
      {!t.ok && <span className="small bad-text last-test-why">{t.message}</span>}
    </span>
  );
}

/** Test button for one saved connection; the result is stored on the server and shown by LastTest after a refresh. */
function TestButton({ url, label, onDone, onResult }: { url: string; label: string; onDone: () => void; onResult?: (r: unknown, err?: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="btn small" disabled={busy} aria-label={`Test ${label}`} onClick={async () => {
      setBusy(true);
      // The request is made first: an optional call would skip evaluating its argument when there is no onResult.
      try { const r = await api.post(url); onResult?.(r); } catch (e) { onResult?.(null, (e as Error).message); }
      finally { setBusy(false); onDone(); }
    }}>{busy ? 'Testing...' : 'Test'}</button>
  );
}

export function Connections({ status, onSaved }: { status: StatusInfo | null; onSaved: () => void }) {
  const [adding, setAdding] = useState<AddKind | 'pick' | null>(null);
  const [addHostFor, setAddHostFor] = useState<string | undefined>(undefined);
  const vmes = status?.connections.vmes ?? [];

  const startAdd = (k: AddKind | 'pick', vmeId?: string) => { setAddHostFor(vmeId); setAdding(k); };
  const close = () => setAdding(null);
  const saved = () => { setAdding(null); onSaved(); };

  return (
    <>
      <PageHead
        title="Connections"
        lead="Where VMs are read from, the VME Managers instances are created in, and the logins the checks use."
        actions={status ? <button type="button" className="btn primary" onClick={() => startAdd('pick')}>Add connection</button> : undefined}
      />
      {!status && <Loading>Loading connections...</Loading>}
      <ChangedCerts />

      {status && <Sources status={status} onSaved={onSaved} onAdd={() => startAdd('pick')} />}
      {status && <Targets status={status} onSaved={onSaved} onAddVme={() => startAdd('vme')} onAddHost={(vmeId) => startAdd('hvm', vmeId)} />}
      {status && <GuestAccounts accounts={status.guestAccounts} onSaved={onSaved} />}
      {status && <ForgetCredentials onDone={onSaved} />}

      {adding === 'pick' && <AddPicker onClose={close} onPick={(k) => startAdd(k)} hasVme={vmes.length > 0} />}
      {(adding === 'vcenter' || adding === 'esxi') && <SourceDialog editing={{ kind: adding }} onClose={close} onSaved={saved} />}
      {adding === 'vme' && <VmeDialog vme={null} onClose={close} onSaved={saved} />}
      {adding === 'hvm' && <HvmHostDialog host={null} vmes={vmes} presetVme={addHostFor} onClose={close} onChanged={onSaved} />}
    </>
  );
}

/** One "Add connection" entry point: pick what to add, then its form. */
function AddPicker({ onClose, onPick, hasVme }: { onClose: () => void; onPick: (k: AddKind) => void; hasVme: boolean }) {
  const [kind, setKind] = useState<AddKind>('vcenter');
  const options: Array<{ k: AddKind; title: string; body: string; off?: string }> = [
    { k: 'vcenter', title: 'vCenter', body: 'Source. Inventory, HotAdd and the guest precheck through VMware Tools.' },
    { k: 'esxi', title: 'ESXi host', body: 'Source. VMs on a standalone host, or reading disks straight from a host instead of through vCenter.' },
    { k: 'vme', title: 'VME Manager', body: 'Target, where instances are created. It can also be read as a source (VME to VME).' },
    { k: 'hvm', title: 'HVM host (SSH)', body: 'A node of a VME cluster. Needed for data disks, SLES 11, Windows legacy mode and reading VME instances.', off: hasVme ? undefined : 'Add the VME Manager of that cluster first.' },
  ];
  return (
    <Dialog title="Add connection" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onPick(kind); }}>
        <fieldset className="choices">
          <legend className="sr-only">What to add</legend>
          {options.map((o) => (
            <label key={o.k} className={`choice${kind === o.k ? ' on' : ''}${o.off ? ' off' : ''}`}>
              <input type="radio" name="add-kind" value={o.k} checked={kind === o.k} disabled={!!o.off} onChange={() => setKind(o.k)} />
              <span className="choice-text">
                <span className="choice-title">{o.title}</span>
                <span className="choice-body">{o.body}</span>
                {o.off && <span className="choice-off">{o.off}</span>}
              </span>
            </label>
          ))}
        </fieldset>
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary">Continue</button>
        </div>
      </form>
    </Dialog>
  );
}

type Editing = { kind: Exclude<SourceKind, 'vme'>; source?: PublicSource } | null;

function Sources({ status, onSaved, onAdd }: { status: StatusInfo; onSaved: () => void; onAdd: () => void }) {
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<PublicSource | null>(null);
  const sources = status.connections.sources;
  const vmes = status.connections.vmes ?? [];
  return (
    <section className="panel" aria-labelledby="src-title">
      <div className="panel-head">
        <h2 className="panel-title" id="src-title">Sources</h2>
      </div>
      <p className="muted small">
        VMware endpoints VMs are read from. {vmes.length ? `The VME Manager${vmes.length > 1 ? 's' : ''} under Targets can be read as a source too, and ` : ''}OVA, OVF and VMDK files come from the <a href="#/import">import library</a>.
      </p>
      {sources.length === 0 ? (
        <Empty title="No VMware source yet" action={<button type="button" className="btn small" onClick={onAdd}>Add connection</button>}>
          Add a vCenter, or an ESXi host if the VMs are not managed by vCenter.
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>Host</th><th>Kind</th><th>User</th><th>Worker</th><th>Last test</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {sources.map((s) => {
                const w = status.workers.find((x) => x.sourceId === s.id);
                return (
                  <tr key={s.id}>
                    <td className="mono">{s.host}{s.kind === 'esxi' && s.hostAlias ? <span className="block small muted">in vCenter: {s.hostAlias}</span> : null}</td>
                    <td><Tag tone="plain">{s.kind === 'esxi' ? 'ESXi' : 'vCenter'}</Tag></td>
                    <td className="mono small">{s.username}</td>
                    <td className="small">{w ? <>VM <span className="mono">{w.name}</span></> : <span className="muted">not detected</span>}</td>
                    <td><LastTest t={s.lastTest} /></td>
                    <td className="row-actions">
                      <TestButton url={`/api/sources/${s.id}/test`} label={s.host} onDone={onSaved} />
                      <button type="button" className="btn small quiet" onClick={() => setEditing({ kind: s.kind === 'esxi' ? 'esxi' : 'vcenter', source: s })}>Edit</button>
                      <button type="button" className="btn small quiet" onClick={() => setRemoving(s)}>Remove</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing && <SourceDialog editing={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onSaved(); }} />}
      {removing && <RemoveDialog source={removing} onClose={() => setRemoving(null)} onDone={() => { setRemoving(null); onSaved(); }} />}
    </section>
  );
}

/** Each VME Manager with the HVM nodes of its cluster: a node always belongs to one Manager. */
function Targets({ status, onSaved, onAddVme, onAddHost }: { status: StatusInfo; onSaved: () => void; onAddVme: () => void; onAddHost: (vmeId: string) => void }) {
  const vmes = status.connections.vmes ?? [];
  const hosts = status.hvmHosts ?? [];
  const [editing, setEditing] = useState<PublicVme | null>(null);
  const [removing, setRemoving] = useState<PublicVme | null>(null);
  const [removeErr, setRemoveErr] = useState('');
  return (
    <section className="panel" aria-labelledby="tgt-title">
      <div className="panel-head">
        <h2 className="panel-title with-help" id="tgt-title">Targets: VME Managers <HelpButton topic="multidisk" label="HVM hosts and multi-disk VMs" /></h2>
        <button type="button" className="btn small" onClick={onAddVme}>Add VME Manager</button>
      </div>
      <p className="muted small">
        Instances are created in the VME Manager picked in New migration. Its HVM hosts are the cluster nodes the worker reaches over SSH: needed for data disks,
        SLES 11, Windows legacy mode and for reading VME instances as a source. Add every node, because VME may start an instance on any of them.
      </p>
      {vmes.length === 0 && (
        <Empty title="No VME Manager yet" action={<button type="button" className="btn small" onClick={onAddVme}>Add VME Manager</button>}>
          New migration needs one VME Manager to create the instances in.
        </Empty>
      )}
      {vmes.map((v, i) => {
        const mine = hosts.filter((h) => h.vmeId === v.id);
        return (
          <article key={v.id} className="target" aria-labelledby={`vme-${v.id}`}>
            <div className="target-head">
              <div>
                <h3 className="target-name" id={`vme-${v.id}`}>{v.name}{i === 0 && vmes.length > 1 ? <span className="small muted"> (default for older jobs)</span> : null}</h3>
                <p className="mono small">{v.url}</p>
                <p className="small muted">{v.authMode === 'token' ? 'API token' : `User ${v.username ?? ''}`}{v.hasSecret ? '' : ', no token or password saved'}</p>
              </div>
              <div className="target-side">
                <LastTest t={v.lastTest} />
                <div className="row-actions">
                  <TestButton url={`/api/vmes/${v.id}/test`} label={v.name} onDone={onSaved} />
                  <button type="button" className="btn small quiet" onClick={() => setEditing(v)}>Edit</button>
                  <button type="button" className="btn small quiet" onClick={() => { setRemoveErr(''); setRemoving(v); }}>Remove</button>
                </div>
              </div>
            </div>
            <HvmHosts vme={v} vmes={vmes} hosts={mine} onSaved={onSaved} onAdd={() => onAddHost(v.id)} />
          </article>
        );
      })}
      {editing && <VmeDialog vme={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onSaved(); }} />}
      {removing && (
        <Dialog title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)}>
          <p>The token or password for <span className="mono">{removing.url}</span> is deleted from the worker. Old jobs stay listed; Retry stops working for jobs that ran against it.</p>
          {removeErr && <Notice tone="bad">{removeErr}</Notice>}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={async () => {
              try { await api.del(`/api/vmes/${removing.id}`); setRemoving(null); onSaved(); } catch (x) { setRemoveErr((x as Error).message); }
            }}>Remove VME Manager</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function VmeDialog({ vme, onClose, onSaved }: { vme: PublicVme | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(vme?.name ?? '');
  const [url, setUrl] = useState(vme?.url ?? '');
  const [authMode, setAuthMode] = useState<'token' | 'password'>(vme?.authMode ?? 'token');
  const [token, setToken] = useState('');
  const [username, setUsername] = useState(vme?.username ?? '');
  const [password, setPassword] = useState('');
  const [selfSigned, setSelfSigned] = useState(vme?.allowSelfSigned ?? true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const hasSecret = !!vme?.hasSecret && vme.authMode === authMode && vme.url === url;
  return (
    <Dialog title={vme ? `Edit ${vme.name}` : 'Add VME Manager'} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setErr('');
        try {
          await api.put(`/api/vmes/${vme?.id ?? 'new'}`, { name, url, authMode, token, username, password, allowSelfSigned: selfSigned });
          onSaved();
        } catch (x) { setErr((x as Error).message); }
        finally { setBusy(false); }
      }}>
        <Field label="Name" hint="How this Manager is called in New migration and the job list, for example VME DC or VME DRC. Empty: the host name.">
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoComplete="off" placeholder="VME DC" />
        </Field>
        <Field label="VME Manager URL">
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://vme-manager.client.local" required autoComplete="off" />
        </Field>
        <Segmented label="Sign-in method" value={authMode} onChange={setAuthMode} options={[['token', 'API token'], ['password', 'Username and password']]} />
        {authMode === 'token' ? (
          <Field label="Access token" hint="Create one in VME Manager under User Settings, API Access.">
            <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off"
              placeholder={hasSecret ? 'Saved. Type to replace.' : ''} required={!hasSecret} />
          </Field>
        ) : (
          <div className="form-grid two">
            <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" required /></Field>
            <Field label="Password">
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password"
                placeholder={hasSecret ? 'Saved. Type to replace.' : ''} required={!hasSecret} />
            </Field>
          </div>
        )}
        <label className="check"><input type="checkbox" checked={selfSigned} onChange={(e) => setSelfSigned(e.target.checked)} /> Allow self-signed certificates</label>
        {selfSigned && <p className="field-hint">The certificate seen on the first connection is remembered. If it changes later, Nodelift stops and asks you to trust the new one.</p>}
        {err && <Notice tone="bad" title="Not saved">{err}</Notice>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Testing connection...' : 'Test and save'}</button>
        </div>
      </form>
    </Dialog>
  );
}

function SourceDialog({ editing, onClose, onSaved }: { editing: NonNullable<Editing>; onClose: () => void; onSaved: () => void }) {
  const s = editing.source;
  const esxi = editing.kind === 'esxi';
  const [host, setHost] = useState(s?.host ?? '');
  const [username, setUsername] = useState(s?.username ?? (esxi ? 'root' : ''));
  const [password, setPassword] = useState('');
  const [alias, setAlias] = useState(s?.hostAlias ?? '');
  const [selfSigned, setSelfSigned] = useState(s?.allowSelfSigned ?? true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  return (
    <Dialog title={`${s ? 'Edit' : 'Add'} ${esxi ? 'ESXi host' : 'vCenter'}`} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setErr('');
        try {
          await api.put(`/api/sources/${s?.id ?? 'new'}`, { kind: editing.kind, host, username, password, allowSelfSigned: selfSigned, hostAlias: alias || undefined });
          onSaved();
        } catch (x) { setErr((x as Error).message); }
        finally { setBusy(false); }
      }}>
        <p className="muted small">
          {esxi
            ? 'Log in to the host directly (usually root). Used for standalone host inventory and to read disks straight from the host.'
            : 'The user needs rights to read inventory, power VMs on and off, browse datastores and (for HotAdd) change the worker VM hardware.'}
        </p>
        <Field label={esxi ? 'ESXi host (IP or FQDN)' : 'vCenter host'}>
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder={esxi ? '10.12.130.21' : 'vcenter.client.local'} required autoComplete="off" />
        </Field>
        <div className="form-grid two">
          <Field label="Username">
            <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={esxi ? 'root' : 'administrator@vsphere.local'} required autoComplete="off" />
          </Field>
          <Field label="Password">
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password"
              placeholder={s ? 'Saved. Type to replace.' : ''} required={!s} />
          </Field>
        </div>
        {esxi && (
          <Field label="This host's name in vCenter (optional)" hint="Fill this in if vCenter lists the host under another name, such as its FQDN, so jobs from vCenter can read straight from this host.">
            <input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="esx01.client.local" autoComplete="off" />
          </Field>
        )}
        <label className="check"><input type="checkbox" checked={selfSigned} onChange={(e) => setSelfSigned(e.target.checked)} /> Allow self-signed certificates</label>
        {selfSigned && <p className="field-hint">The certificate seen on the first connection is remembered. If it changes later, Nodelift stops and asks you to trust the new one.</p>}
        {err && <Notice tone="bad" title="Could not connect">{err}</Notice>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Testing login...' : 'Test and save'}</button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveDialog({ source, onClose, onDone }: { source: PublicSource; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  return (
    <Dialog title={`Remove ${source.host}?`} onClose={onClose}>
      <p>The credentials for this connection are deleted from the worker. Old jobs stay listed, but Retry and rollback stop working for jobs from this source.</p>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy} onClick={async () => {
          setBusy(true); setErr('');
          try { await api.del(`/api/sources/${source.id}`); onDone(); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
        }}>{busy ? 'Removing...' : 'Remove connection'}</button>
      </div>
    </Dialog>
  );
}

function GuestAccounts({ accounts, onSaved }: { accounts: PublicGuestAccount[]; onSaved: () => void }) {
  const [editing, setEditing] = useState<PublicGuestAccount | 'new' | null>(null);
  const [removing, setRemoving] = useState<PublicGuestAccount | null>(null);
  const [err, setErr] = useState('');
  return (
    <section className="panel" aria-labelledby="ga-title">
      <div className="panel-head">
        <h2 className="panel-title" id="ga-title">Guest accounts for precheck</h2>
        <button type="button" className="btn small" onClick={() => setEditing('new')}>Add account</button>
      </div>
      <p className="muted small">
        Sign-ins inside the source VM, used to run the precheck scripts through VMware Tools. Windows: use the built-in Administrator (<code>.\Administrator</code>); other admin accounts are usually limited by UAC and the scripts get refused. Linux: root, or a user with sudo.
      </p>
      {accounts.length === 0 ? <p className="muted">No accounts yet. Required precheck needs at least one account matching the VM's OS.</p> : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>OS</th><th>Username</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.id}>
                  <td className="strong">{a.name}</td>
                  <td>{a.os === 'windows' ? 'Windows' : 'Linux'}</td>
                  <td className="mono small">{a.username}</td>
                  <td className="row-actions">
                    <button type="button" className="btn small quiet" onClick={() => setEditing(a)}>Edit</button>
                    <button type="button" className="btn small quiet" onClick={() => setRemoving(a)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <GuestAccountDialog account={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onSaved(); }} />}
      {removing && (
        <Dialog title={`Remove account ${removing.name}?`} onClose={() => setRemoving(null)}>
          <p>Jobs created with this account can no longer run precheck when retried.</p>
          {err && <Notice tone="bad">{err}</Notice>}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={async () => {
              try { await api.del(`/api/guest-accounts/${removing.id}`); setRemoving(null); onSaved(); } catch (x) { setErr((x as Error).message); }
            }}>Remove account</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function GuestAccountDialog({ account, onClose, onSaved }: { account: PublicGuestAccount | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(account?.name ?? '');
  const [os, setOs] = useState<'windows' | 'linux'>(account?.os ?? 'windows');
  const [username, setUsername] = useState(account?.username ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  return (
    <Dialog title={account ? `Edit account ${account.name}` : 'Add guest account'} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setErr('');
        try { await api.put(`/api/guest-accounts/${account?.id ?? 'new'}`, { name, os, username, password }); onSaved(); }
        catch (x) { setErr((x as Error).message); }
        finally { setBusy(false); }
      }}>
        <Field label="Name" hint="Shown when picking an account in New migration, for example Windows local admin.">
          <input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="off" />
        </Field>
        <Segmented label="OS" value={os} onChange={setOs} options={[['windows', 'Windows'], ['linux', 'Linux']]} />
        <div className="form-grid two">
          <Field label="Username">
            <input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" placeholder={os === 'windows' ? '.\\Administrator' : 'root'} />
          </Field>
          <Field label="Password">
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required={!account}
              placeholder={account ? 'Saved. Type to replace.' : ''} />
          </Field>
        </div>
        <p className="hint">The password is stored encrypted on the worker and is only sent to the VM through VMware Tools.</p>
        {err && <Notice tone="bad">{err}</Notice>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving...' : 'Save account'}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** One line per check, so a failing host says exactly what is missing. */
function TestSummary({ t }: { t: HvmTest }) {
  const items: Array<[boolean, string]> = [
    [true, `Signed in to ${t.hostname} as ${t.user}${t.root ? '' : ' (sudo)'}`],
    [t.virsh, t.virsh ? `virsh works, ${t.domains} domain(s)` : 'virsh not found'],
    [!!t.qemuImg, t.qemuImg ?? 'qemu-img not found'],
    [t.forwarding, t.forwarding ? 'SSH port forwarding allowed (data disks)' : 'SSH port forwarding refused (data disks cannot be written)'],
  ];
  return (
    <ul className="checks">
      {items.map(([ok, text]) => (
        <li key={text} className={ok ? 'ok' : 'bad'}><span className="check-word">{ok ? 'OK' : 'No'}</span><span>{text}</span></li>
      ))}
      {t.problems.filter((p) => !/forwarding|virsh not found|qemu-img not found/.test(p)).map((p) => (
        <li key={p} className="bad"><span className="check-word">No</span><span>{p}</span></li>
      ))}
    </ul>
  );
}

function HvmHosts({ vme, vmes, hosts, onSaved, onAdd }: { vme: PublicVme; vmes: PublicVme[]; hosts: PublicHvmHost[]; onSaved: () => void; onAdd: () => void }) {
  const [editing, setEditing] = useState<PublicHvmHost | null>(null);
  const [removing, setRemoving] = useState<PublicHvmHost | null>(null);
  const [results, setResults] = useState<Record<string, { t?: HvmTest; err?: string }>>({});
  return (
    <div className="target-hosts">
      <div className="target-hosts-head">
        <h4 className="small strong">HVM hosts of {vme.name}</h4>
        <button type="button" className="btn small" onClick={onAdd}>Add HVM host</button>
      </div>
      {hosts.length === 0 ? <p className="muted small">No node saved. Single-disk VMware migrations do not need one; everything listed above does.</p> : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>Host</th><th>User</th><th>Host key</th><th>Last test</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {hosts.map((h) => (
                <tr key={h.id}>
                  <td className="mono">{h.host}{h.port !== 22 ? `:${h.port}` : ''}</td>
                  <td className="mono small">{h.username}</td>
                  <td className="mono small hostkey" title={h.fingerprint}>{h.fingerprint ? h.fingerprint.slice(0, 22) + '...' : <span className="muted">not pinned yet</span>}</td>
                  <td><LastTest t={h.lastTest} /></td>
                  <td className="row-actions">
                    <TestButton url={`/api/hvm-hosts/${h.id}/test`} label={h.host} onDone={onSaved}
                      onResult={(r, err) => setResults((x) => ({ ...x, [h.id]: err ? { err } : { t: r as HvmTest } }))} />
                    <button type="button" className="btn small quiet" onClick={() => setEditing(h)}>Edit</button>
                    <button type="button" className="btn small quiet" onClick={() => setRemoving(h)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hosts.filter((h) => results[h.id]).map((h) => {
        const r = results[h.id];
        const ok = r.t && !r.t.problems.length;
        const keyChanged = !!r.err && /host key/i.test(r.err);
        return (
          <Notice key={h.id} tone={ok ? 'ok' : 'bad'} title={`${h.host}: ${ok ? 'ready' : 'not ready'}`}>
            {r.t ? <TestSummary t={r.t} /> : <p>{r.err}</p>}
            {keyChanged && <p className="small">If the node was reinstalled, open Edit and choose "Forget the pinned key and connect again". Otherwise treat it as a possible interception.</p>}
          </Notice>
        );
      })}
      {editing && <HvmHostDialog host={editing} vmes={vmes} onClose={() => setEditing(null)} onChanged={onSaved} />}
      {removing && (
        <Dialog title={`Remove ${removing.host}?`} onClose={() => setRemoving(null)}>
          <p>The SSH password for this host is deleted from the worker. Jobs that need an HVM host use the other saved nodes of {vme.name}.</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={async () => { await api.del(`/api/hvm-hosts/${removing.id}`).catch(() => {}); setRemoving(null); onSaved(); }}>Remove host</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function HvmHostDialog({ host, vmes, presetVme, onClose, onChanged }: { host: PublicHvmHost | null; vmes: PublicVme[]; presetVme?: string; onClose: () => void; onChanged: () => void }) {
  const [vmeId, setVmeId] = useState(host?.vmeId ?? presetVme ?? vmes[0]?.id ?? '');
  const [addr, setAddr] = useState(host?.host ?? '');
  const [port, setPort] = useState(String(host?.port ?? 22));
  const [username, setUsername] = useState(host?.username ?? 'root');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [result, setResult] = useState<HvmTest | null>(null);
  const keyChanged = /host key/.test(err);
  const save = async () => {
    setBusy(true); setErr(''); setResult(null);
    try {
      const r = await api.put<{ test: HvmTest }>(`/api/hvm-hosts/${host?.id ?? 'new'}`, { host: addr, port: Number(port) || 22, username, password, vmeId });
      setResult(r.test);
      onChanged();
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={host ? `Edit ${host.host}` : 'Add HVM host'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="muted small">A node of the VME cluster (the machine that runs virsh), not a VM. The host key is pinned at the first login; a changed key is refused.</p>
        {vmes.length > 1 ? (
          <Field label="VME Manager of this node's cluster">
            <select value={vmeId} onChange={(e) => setVmeId(e.target.value)} required>
              {vmes.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </Field>
        ) : vmes[0] ? <p className="small">Cluster of <span className="strong">{vmes[0].name}</span>.</p> : null}
        <div className="form-grid two">
          <Field label="Host (IP or name)"><input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="10.12.135.31" required autoComplete="off" /></Field>
          <Field label="SSH port"><input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" required /></Field>
          <Field label="Username" hint="root, or a user with sudo (the same password is used for sudo)."><input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" /></Field>
          <Field label="Password">
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required={!host} placeholder={host ? 'Saved. Type to replace.' : ''} />
          </Field>
        </div>
        {err && <Notice tone="bad" title="Not saved">{err}</Notice>}
        {keyChanged && (
          <Notice tone="warn" title="Host key changed">
            <p>Only continue if this node was reinstalled or its SSH keys were regenerated.</p>
            <button type="button" className="btn small" onClick={async () => {
              await api.post('/api/known-hosts/forget', { host: addr, port: Number(port) || 22 }).catch(() => {});
              void save();
            }}>Forget the pinned key and connect again</button>
          </Notice>
        )}
        {result && (
          <Notice tone={result.problems.length ? 'warn' : 'ok'} title={result.problems.length ? 'Saved, but not ready' : 'Saved and ready'}>
            <TestSummary t={result} />
            <p className="small mono">Host key {result.fingerprint}</p>
          </Notice>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>{result ? 'Close' : 'Cancel'}</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Connecting...' : 'Test and save'}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** End of a project: nothing that can sign in to the customer's systems stays on the worker. */
function ForgetCredentials({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const go = async () => {
    setBusy(true); setErr('');
    try {
      const n = await api.post<{ sources: number; guest: number; hvm: number; vmes: number }>('/api/credentials/forget', { password: typed });
      setDone(`Removed: ${n.sources} source password(s), ${n.vmes} VME token(s) or password(s), ${n.guest} guest account(s), ${n.hvm} HVM host(s).`);
      setOpen(false); setTyped(''); onDone();
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <section className="panel danger-zone" aria-labelledby="forget-title">
      <h2 className="panel-title" id="forget-title">End of the project</h2>
      <p className="small">Removes every saved password and token: vCenter and ESXi passwords, VME tokens and passwords, guest accounts and HVM hosts. Host names and the job history stay. Do this before the worker is handed over or archived.</p>
      {done && <Notice tone="ok" role="status">{done}</Notice>}
      <button type="button" className="btn small danger" onClick={() => { setOpen(true); setErr(''); }}>Remove all saved credentials</button>
      {open && (
        <Dialog title="Remove all saved credentials?" onClose={() => setOpen(false)}>
          <p>Migrations cannot run until the connections are entered again. This cannot be undone.</p>
          <Field label="Admin password" hint="The password you sign in with. Three wrong answers lock this for 5 minutes.">
            <input type="password" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="current-password" required />
          </Field>
          {err && <Notice tone="bad">{err}</Notice>}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setOpen(false)}>Keep them</button>
            <button type="button" className="btn danger" disabled={busy || !typed} onClick={go}>{busy ? 'Removing...' : 'Remove credentials'}</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
