import { useEffect, useState } from 'react';
import { api, type HvmTest, type PublicGuestAccount, type PublicHvmHost, type PublicSource, type SourceKind, type StatusInfo } from '../api';
import { HelpButton } from '../help';
import { Dialog, Empty, Field, Loading, Notice, Segmented, Tag } from '../ui';
import { PasswordConfirm } from './System';
import { PageHead } from './Wizard';

type Editing = { kind: SourceKind; source?: PublicSource } | null;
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

export function Connections({ status, onSaved }: { status: StatusInfo | null; onSaved: () => void }) {
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<PublicSource | null>(null);
  const sources = status?.connections.sources ?? [];

  return (
    <>
      <PageHead title="Connections" lead="The VMware sources VMs are read from, and the VME Manager where instances are created." />
      {!status && <Loading>Loading connections...</Loading>}
      <ChangedCerts />

      {status && (
        <section className="panel" aria-labelledby="src-title">
          <div className="panel-head">
            <h2 className="panel-title" id="src-title">VMware sources</h2>
            <div className="actions">
              <button type="button" className="btn small" onClick={() => setEditing({ kind: 'vcenter' })}>Add vCenter</button>
              <button type="button" className="btn small" onClick={() => setEditing({ kind: 'esxi' })}>Add ESXi host</button>
            </div>
          </div>
          <p className="muted small">
            vCenter for inventory and HotAdd. An ESXi host for VMs on standalone hosts, or to read data straight from the host instead of through vCenter.
          </p>
          {sources.length === 0 ? (
            <Empty title="No sources yet">Add a vCenter, or an ESXi host if the VMs are not managed by vCenter.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="grid">
                <thead><tr><th>Type</th><th>Host</th><th>User</th><th>Name in vCenter</th><th>Worker</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {sources.map((s) => {
                    const w = status.workers.find((x) => x.sourceId === s.id);
                    return (
                      <tr key={s.id}>
                        <td><Tag tone="plain">{s.kind === 'esxi' ? 'ESXi' : 'vCenter'}</Tag></td>
                        <td className="mono">{s.host}</td>
                        <td className="mono small">{s.username}</td>
                        <td className="mono small">{s.kind === 'esxi' ? s.hostAlias ?? '' : ''}</td>
                        <td className="small">{w ? <>VM <span className="mono">{w.name}</span></> : <span className="muted">not detected</span>}</td>
                        <td className="row-actions">
                          <button type="button" className="btn small quiet" onClick={() => setEditing({ kind: s.kind, source: s })}>Edit</button>
                          <button type="button" className="btn small quiet" onClick={() => setRemoving(s)}>Remove</button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {status && <VmeForm status={status} onSaved={onSaved} />}

      {status && <GuestAccounts accounts={status.guestAccounts} onSaved={onSaved} />}

      {status && <HvmHosts hosts={status.hvmHosts ?? []} onSaved={onSaved} />}

      {status && <ForgetCredentials onDone={onSaved} />}

      {editing && <SourceDialog editing={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onSaved(); }} />}
      {removing && <RemoveDialog source={removing} onClose={() => setRemoving(null)} onDone={() => { setRemoving(null); onSaved(); }} />}
    </>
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

function VmeForm({ status, onSaved }: { status: StatusInfo; onSaved: () => void }) {
  const saved = status.connections.vme;
  const [url, setUrl] = useState('');
  const [authMode, setAuthMode] = useState<'token' | 'password'>('token');
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [selfSigned, setSelfSigned] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (saved) { setUrl(saved.url); setAuthMode(saved.authMode); setUsername(saved.username ?? ''); setSelfSigned(saved.allowSelfSigned); }
  }, [saved?.url, saved?.authMode, saved?.username, saved?.allowSelfSigned]);

  const hasSecret = !!saved?.hasSecret && saved.authMode === authMode;

  return (
    <section className="panel" aria-labelledby="vme-title">
      <div className="panel-head">
        <h2 className="panel-title" id="vme-title">Destination: HPE VME Manager</h2>
        {saved ? <Tag tone="ok">Saved</Tag> : <Tag tone="warn">Not set</Tag>}
      </div>
      <form className="narrow" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setMsg(null);
        try {
          const r = await api.put<{ message: string }>('/api/connections/vme', { url, authMode, token, username, password, allowSelfSigned: selfSigned });
          setMsg({ ok: true, text: r.message }); setToken(''); setPassword(''); onSaved();
        } catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
        finally { setBusy(false); }
      }}>
        <Field label="VME Manager URL">
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://vme-manager.client.local" required />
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
        {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}
        <div className="actions start">
          <button className="btn primary" disabled={busy}>{busy ? 'Testing connection...' : 'Test and save'}</button>
        </div>
      </form>
    </section>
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

function HvmHosts({ hosts, onSaved }: { hosts: PublicHvmHost[]; onSaved: () => void }) {
  const [editing, setEditing] = useState<PublicHvmHost | 'new' | null>(null);
  const [removing, setRemoving] = useState<PublicHvmHost | null>(null);
  const [tests, setTests] = useState<Record<string, { busy?: boolean; t?: HvmTest; err?: string }>>({});
  const test = async (h: PublicHvmHost) => {
    setTests((x) => ({ ...x, [h.id]: { busy: true } }));
    try { const t = await api.post<HvmTest>(`/api/hvm-hosts/${h.id}/test`); setTests((x) => ({ ...x, [h.id]: { t } })); }
    catch (e) { setTests((x) => ({ ...x, [h.id]: { err: (e as Error).message } })); }
  };
  const shown = hosts.filter((h) => tests[h.id] && !tests[h.id].busy);
  return (
    <section className="panel" aria-labelledby="hvm-title">
      <div className="panel-head">
        <h2 className="panel-title with-help" id="hvm-title">HVM hosts (SSH) <HelpButton topic="multidisk" label="Multi-disk VMs" /></h2>
        <button type="button" className="btn small" onClick={() => setEditing('new')}>Add host</button>
      </div>
      <p className="muted small">
        VME cluster nodes the worker reaches over SSH. Needed for VMs with more than one disk (the data disks are written into the instance's
        volumes there) and for SLES 11 (SATA disks and an e1000 NIC). Use root, or a user with sudo. SSH port forwarding must be allowed, which is the sshd default.
      </p>
      {hosts.length === 0 ? <p className="muted">No HVM host yet. Single-disk migrations do not need one.</p> : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>Host</th><th>User</th><th>Host key</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {hosts.map((h) => (
                <tr key={h.id}>
                  <td className="mono">{h.host}{h.port !== 22 ? `:${h.port}` : ''}</td>
                  <td className="mono small">{h.username}</td>
                  <td className="mono small hostkey" title={h.fingerprint}>{h.fingerprint ? h.fingerprint.slice(0, 22) + '...' : <span className="muted">not pinned yet</span>}</td>
                  <td className="row-actions">
                    <button type="button" className="btn small" disabled={tests[h.id]?.busy} onClick={() => test(h)}>{tests[h.id]?.busy ? 'Testing...' : 'Test'}</button>
                    <button type="button" className="btn small quiet" onClick={() => setEditing(h)}>Edit</button>
                    <button type="button" className="btn small quiet" onClick={() => setRemoving(h)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shown.map((h) => {
        const r = tests[h.id];
        const ok = r.t && !r.t.problems.length;
        return (
          <Notice key={h.id} tone={ok ? 'ok' : 'bad'} title={`${h.host}: ${ok ? 'ready' : 'not ready'}`}>
            {r.t ? <TestSummary t={r.t} /> : r.err}
          </Notice>
        );
      })}
      {editing && <HvmHostDialog host={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onChanged={onSaved} />}
      {removing && (
        <Dialog title={`Remove ${removing.host}?`} onClose={() => setRemoving(null)}>
          <p>The SSH password for this host is deleted from the worker. Jobs with data disks or SLES 11 need another saved host on the same cluster.</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={async () => { await api.del(`/api/hvm-hosts/${removing.id}`).catch(() => {}); setRemoving(null); onSaved(); }}>Remove host</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function HvmHostDialog({ host, onClose, onChanged }: { host: PublicHvmHost | null; onClose: () => void; onChanged: () => void }) {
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
      const r = await api.put<{ test: HvmTest }>(`/api/hvm-hosts/${host?.id ?? 'new'}`, { host: addr, port: Number(port) || 22, username, password });
      setResult(r.test);
      onChanged();
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={host ? `Edit ${host.host}` : 'Add HVM host'} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="muted small">A node of the VME cluster (the machine that runs virsh), not a VM. The host key is pinned at the first login; a changed key is refused.</p>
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
      const n = await api.post<{ sources: number; guest: number; hvm: number; vme: boolean }>('/api/credentials/forget', { password: typed });
      setDone(`Removed: ${n.sources} source password(s), ${n.vme ? 'the VME token or password, ' : ''}${n.guest} guest account(s), ${n.hvm} HVM host(s).`);
      setOpen(false); setTyped(''); onDone();
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <section className="panel danger-zone" aria-labelledby="forget-title">
      <h2 className="panel-title" id="forget-title">End of the project</h2>
      <p className="small">Removes every saved password and token: vCenter and ESXi passwords, the VME token or password, guest accounts and HVM hosts. Host names and the job history stay. Do this before the worker is handed over or archived.</p>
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
