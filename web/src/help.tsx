import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog } from './ui';

export type HelpTopic = 'flow' | 'warm' | 'read' | 'work' | 'compress' | 'choose' | 'multidisk' | 'windows' | 'legacywin' | 'staticip' | 'sles' | 'legacy'
  | 'clusters' | 'limits' | 'toolkit' | 'agent' | 'worker' | 'about';

const EVENT = 'vmm-help';

/** Opens the guide from anywhere (App listens). */
export function openHelp(topic: HelpTopic = 'flow') {
  window.dispatchEvent(new CustomEvent<HelpTopic>(EVENT, { detail: topic }));
}

export function useHelpRequests(onOpen: (t: HelpTopic) => void) {
  const cb = useRef(onOpen);
  cb.current = onOpen;
  useEffect(() => {
    const h = (e: Event) => cb.current((e as CustomEvent<HelpTopic>).detail);
    window.addEventListener(EVENT, h);
    return () => window.removeEventListener(EVENT, h);
  }, []);
}

/** The "?" next to a setting. Opens the guide at the section that explains it. */
export function HelpButton({ topic, label }: { topic: HelpTopic; label: string }) {
  return (
    <button type="button" className="help-q" onClick={() => openHelp(topic)} aria-label={`Guide: ${label}`} title={`Guide: ${label}`}>?</button>
  );
}

const TOPICS: Array<{ id: HelpTopic; title: string }> = [
  { id: 'flow', title: 'How a migration runs' },
  { id: 'warm', title: 'Warm migration' },
  { id: 'read', title: 'Reading the disk' },
  { id: 'work', title: 'Work location' },
  { id: 'compress', title: 'Compression' },
  { id: 'choose', title: 'Which method when' },
  { id: 'multidisk', title: 'Multi-disk VMs' },
  { id: 'windows', title: 'Windows drivers' },
  { id: 'legacywin', title: 'Windows legacy mode' },
  { id: 'staticip', title: 'Static IP and server roles' },
  { id: 'sles', title: 'SLES 11' },
  { id: 'legacy', title: 'Older Linux' },
  { id: 'clusters', title: 'Clusters and shared disks' },
  { id: 'limits', title: 'Large VMs: waits, space, resume' },
  { id: 'toolkit', title: 'Toolkit' },
  { id: 'agent', title: 'VME agent' },
  { id: 'worker', title: 'Sizing the worker' },
  { id: 'about', title: 'About' },
];

export function HelpDialog({ topic, onTopic, onClose, version, demo }: {
  topic: HelpTopic;
  onTopic: (t: HelpTopic) => void;
  onClose: () => void;
  version: string;
  demo: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [first, setFirst] = useState(true);
  useEffect(() => {
    if (first) { setFirst(false); return; }
    body.current?.scrollTo({ top: 0 });
    body.current?.querySelector<HTMLElement>('h3')?.focus();
  }, [topic]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Dialog title="Guide" onClose={onClose} wide className="help-dialog">
      <div className="help">
        <label className="help-pick">
          <span className="sr-only">Guide section</span>
          <select value={topic} onChange={(e) => onTopic(e.target.value as HelpTopic)}>
            {TOPICS.map((t, i) => <option key={t.id} value={t.id}>{i + 1}. {t.title}</option>)}
          </select>
        </label>
        <nav className="help-nav" aria-label="Guide sections">
          <ol>
            {TOPICS.map((t) => (
              <li key={t.id}>
                <button type="button" aria-current={topic === t.id ? 'true' : undefined} onClick={() => onTopic(t.id)}>{t.title}</button>
              </li>
            ))}
          </ol>
        </nav>
        <article className="help-body" ref={body}>
          {CONTENT[topic]({ version, demo })}
        </article>
      </div>
    </Dialog>
  );
}

function H({ children }: { children: ReactNode }) {
  return <h3 tabIndex={-1}>{children}</h3>;
}

const CONTENT: Record<HelpTopic, (p: { version: string; demo: boolean }) => ReactNode> = {
  flow: () => (
    <>
      <H>How a migration runs</H>
      <p>
        This is a cold migration. The source VM is shut down, its disk is copied and converted to qcow2 on the worker,
        and the result is uploaded to VME Manager as a virtual image that a new HVM instance boots from. The source VM is
        never deleted: it stays powered off in VMware as your fallback.
      </p>
      <ol className="help-steps">
        <li><strong>Preflight.</strong> Checks the VM (no snapshots, every disk readable), the network mapping, the VME target, the work space and, for data disks or SLES 11, the HVM host.</li>
        <li><strong>Precheck.</strong> Runs the precheck kit inside the running VM through VMware Tools. It confirms the VirtIO drivers
          and, if you allow it, fixes what it offers. Needs a guest account from Connections. When VMware Tools runs but Guest Operations
          are not available, the check runs over WinRM (Windows) or SSH (Linux) on the IP vCenter reports, without fixes.</li>
        <li><strong>Shutdown.</strong> Guest shutdown, optionally forced after a timeout. CD-ROM media can be ejected once the VM is off.</li>
        <li><strong>Read the disk.</strong> With the method you picked: NFS mount, HotAdd, Stream or Export.</li>
        <li><strong>Convert.</strong> <code>qemu-img</code> writes a qcow2. For Windows, virt-v2v then adds the VirtIO storage driver to that copy.</li>
        <li><strong>Upload.</strong> The qcow2 becomes a virtual image in VME Manager.</li>
        <li><strong>Provision.</strong> The instance is created on the cloud, layout and plan you chose, with one empty volume per data disk, and the tool waits until it runs.</li>
        <li><strong>HVM host.</strong> Only for VMs with data disks or SLES 11: the instance is stopped, the data disks are written into their volumes and SLES 11 is switched to SATA and e1000 over SSH on the VME node, then the instance starts again.</li>
        <li><strong>Clean up.</strong> Disks attached to the worker are detached and temporary files deleted.</li>
      </ol>
      <p>
        <strong>Dry run</strong> stops after preflight and precheck. Nothing is shut down or copied, so it is the safe way to see
        whether a VM is ready. Run it first for every new VM.
      </p>
      <p>
        <strong>Rollback</strong> means powering the source VM on again: the button is on the job page. The VME instance and image
        stay until you delete them.
      </p>
    </>
  ),

  read: () => (
    <>
      <H>Reading the disk</H>
      <p>The transfer method decides how the worker gets the source VMDK. All of them read only; the source disk is never written.</p>
      <dl className="help-defs">
        <dt>Read from NFS mount</dt>
        <dd>For NFS datastores. The worker mounts the same export ESXi uses, read-only, and <code>qemu-img</code> reads the VMDK in place.
          No download and no HTTP. Set it per datastore under Storage. The export must allow the worker IP.</dd>
        <dt>HotAdd</dt>
        <dd>The source VMDK is attached to the worker VM as an independent non-persistent disk and read as a local block device.
          The fastest option for VMFS on SAN or iSCSI. The worker must run on a host that sees the datastore, as root, with a free SCSI slot.</dd>
        <dt>Stream</dt>
        <dd>Read over HTTPS from the datastore browser with 4 parallel connections and converted on the fly. Works from anywhere the
          worker can reach the host on port 443. Only for disks stored as one file.</dd>
        <dt>Export</dt>
        <dd>Downloads the whole VMDK, then converts it. The slowest, and it needs room for the VMDK plus the qcow2, but it handles every disk layout.</dd>
        <dt>Automatic</dt>
        <dd>Tries NFS mount, then HotAdd, then Stream, then Export, per VM. The "Check result per VM" table shows what each VM will get.</dd>
      </dl>
      <p>
        With vCenter as the source, Stream and Export can read straight from the ESXi host instead of through vCenter when the host's
        credentials are saved under Connections. That takes vCenter out of the data path and is usually faster.
      </p>
    </>
  ),

  work: () => (
    <>
      <H>Work location</H>
      <p>Temporary files live here during a job: the qcow2 for every method, plus the full VMDK for Export.</p>
      <dl className="help-defs">
        <dt>Work folder</dt>
        <dd>A path on the worker, set under Storage. It can be the worker's own disk, a Windows (SMB) share or an NFS export.
          Use "Test write and speed" there: below about 400 Mb/s, conversion slows down with it.</dd>
        <dt>Temporary vdisk</dt>
        <dd>A thin disk is created on a datastore the worker host sees, attached to the worker, formatted, used for one job and deleted.
          Good when the worker disk is small, and it keeps each job's files apart.</dd>
        <dt>Automatic</dt>
        <dd>The work folder when it has room, otherwise a temporary vdisk.</dd>
      </dl>
      <h4>How much space</h4>
      <p>
        A qcow2 holds only used blocks, but it can grow to the full provisioned size if the disk is full. Plan for the provisioned size
        of the largest disk you migrate at the same time, or about twice that for Export. A job that runs out of space fails midway and
        the source VM stays off until you power it on.
      </p>
      <p>Failed jobs keep their files for troubleshooting. Remove them under Storage, Migration leftovers.</p>
    </>
  ),

  compress: () => (
    <>
      <H>Compression</H>
      <p>Compression applies to the qcow2 that is uploaded to VME. It trades worker CPU for a smaller upload.</p>
      <dl className="help-defs">
        <dt>Off</dt>
        <dd>The fastest conversion. The upload is as large as the used data in the disk. Best when the worker and VME Manager are on the same fast network.</dd>
        <dt>zstd</dt>
        <dd>Fast compression with a good ratio. Use it when the link to VME is slower than about 1 Gbps or crosses a WAN, and the worker has spare vCPUs.
          Needs a recent <code>qemu-img</code> (Ubuntu 22.04 or later); the Worker page shows whether it is supported.</dd>
        <dt>zlib</dt>
        <dd>Works with every <code>qemu-img</code>, but is much slower than zstd. Use it only when zstd is not available.</dd>
      </dl>
      <p>
        KVM reads compressed qcow2 directly, so the instance boots the same way. Data the VM writes later is stored uncompressed.
        Disks full of already compressed data (backups, media, encrypted volumes) gain little; leave compression off for those.
      </p>
    </>
  ),

  warm: () => (
    <>
      <H>Warm migration</H>
      <p>
        A cold migration shuts the VM down first, so the downtime lasts the whole copy. A warm migration copies the disks
        while the VM keeps running, keeps the copy up to date, and shuts the VM down only at the cutover. The downtime is
        then the last sync plus the first boot in VME.
      </p>
      <ol>
        <li><strong>Start.</strong> The precheck with fixes installs the VirtIO drivers in the running guest, without a reboot. Changed Block Tracking (CBT) is turned on for the VM where it is off.</li>
        <li><strong>Instance.</strong> The instance is created in VME from an empty image of the system disk's size, then stopped. It has nothing to boot, so VME's first start writes nothing to it.</li>
        <li><strong>Base copy.</strong> A snapshot of the running VM (no memory) is attached to the worker with HotAdd, read, and written into the instance's volumes on the HVM node. The snapshot is removed right after.</li>
        <li><strong>Syncs.</strong> On the schedule you picked, or with Sync now, a new snapshot is taken and vCenter reports which areas changed since the last copy. Only those areas are read and merged into the volumes. A sync that fails is simply repeated: the next one copies the same areas again.</li>
        <li><strong>Cutover.</strong> Cut over now shuts the VM down, runs a final sync, injects the Windows drivers and the static IP for the new NIC, and starts the instance.</li>
      </ol>
      <p>
        Needs: a vCenter or ESXi source, HotAdd (the worker VM sees the VM's datastores), and an HVM host of the target VME
        Manager. The worker keeps a copy of the system disk until the cutover. The source VM is never deleted; after the
        cutover it stays off, as after a cold migration.
      </p>
      <p>
        Cancel between syncs: the source keeps running unchanged, the job's snapshots and files are removed, and the stopped
        instance stays in VME for you to delete. If a cutover cannot shut the VM down, the job goes back to syncing.
      </p>
    </>
  ),

  choose: () => (
    <>
      <H>Which method when</H>
      <p>Start from where the source disk lives and where the worker runs. The first matching row is usually the right choice.</p>
      <div className="table-wrap">
        <table className="grid help-table">
          <thead><tr><th>Situation</th><th>Use</th><th>Why</th></tr></thead>
          <tbody>
            <tr><td>Disk on an NFS datastore</td><td>NFS mount</td><td>Reads in place with no copy and no load on vCenter.</td></tr>
            <tr><td>VMFS on SAN or iSCSI, worker in the same cluster</td><td>HotAdd</td><td>Block reads straight from storage; the fastest path.</td></tr>
            <tr><td>Worker cannot see the datastore (other cluster or site)</td><td>Stream, with the ESXi host saved</td><td>Needs only HTTPS to the host, and no raw copy.</td></tr>
            <tr><td>Stream not offered, or the disk has several extents</td><td>Export</td><td>Always works; plan for twice the disk size.</td></tr>
            <tr><td>Worker disk too small for the largest VM</td><td>Temporary vdisk</td><td>Space comes from a datastore and goes away after the job.</td></tr>
            <tr><td>Link to VME under 1 Gbps or over a WAN</td><td>zstd compression</td><td>Smaller upload for some extra worker CPU.</td></tr>
            <tr><td>Worker and VME on the same 10 GbE network</td><td>Compression off</td><td>Upload is not the bottleneck, so save the CPU.</td></tr>
            <tr><td>Windows VM</td><td>Precheck Required, drivers via virt-v2v on</td><td>Prevents the INACCESSIBLE_BOOT_DEVICE stop on first boot.</td></tr>
            <tr><td>VM with more than one disk</td><td>An HVM host saved, multi-disk check on</td><td>Data disks are written into the instance's volumes; the layout record lets you check disks and drive letters afterwards.</td></tr>
            <tr><td>SLES 11 VM</td><td>SATA + e1000 switch on</td><td>The SLES 11 kernel has no VirtIO SCSI and boots from SATA.</td></tr>
            <tr><td>VM restored by Veeam or Zerto</td><td>Toolkit</td><td>Runs the same kit checks and the SLES 11 convert outside a migration job.</td></tr>
            <tr><td>A VM you have not migrated before</td><td>Dry run first</td><td>Shows every blocker without shutting the VM down.</td></tr>
          </tbody>
        </table>
      </div>
      <p>When in doubt, leave both settings on Automatic and read the per-VM check table before you start.</p>
    </>
  ),

  multidisk: () => (
    <>
      <H>Multi-disk VMs</H>
      <p>
        A VME virtual image fills only the root disk of an instance. Data disks therefore take a second path: the instance is
        created with one empty volume per data disk, and the job writes each converted disk into its volume on the HVM node.
      </p>
      <ol className="help-steps">
        <li>Every source disk is read and converted, one at a time, with the transfer method of the job. A HotAdd disk is detached as soon as it is converted.</li>
        <li>Disk 1 is uploaded as the image. VME creates the instance with data volumes sized like the source disks (rounded up to whole GB).</li>
        <li>VME starts the new instance once. The job stops it right away (through VME, or <code>virsh destroy</code> if VME cannot).</li>
        <li>Over SSH on the node that runs the instance, the job reads the domain definition, pairs each volume with a source disk by order and size, and writes it with <code>qemu-img</code>. The worker serves the disk read-only; the node pulls it through a reverse SSH tunnel, so only port 22 is used.</li>
        <li>The instance starts again, unless you asked to leave it stopped.</li>
      </ol>
      <p>If the number or sizes of the volumes do not line up, nothing is written and the job stops with the instance stopped. The source VM stays off until you roll back.</p>
      <h4>Inside the guest</h4>
      <ul>
        <li><strong>Linux:</strong> disk names change (sdb becomes vdb). The multi-disk check switches fstab to <code>UUID=</code> and records the layout; LVM volume groups spread over several disks come along as long as every disk does.</li>
        <li><strong>Windows:</strong> the default SAN policy can bring data disks up Offline. The check sets it to OnlineAll, and the job also sets it on the converted system disk. Drive letters are recorded so the after check can restore them.</li>
        <li><strong>Databases:</strong> keep the database service on Manual until the after check is clean. <code>nofail</code> is never set automatically: with a missing disk, a database could start on an empty folder.</li>
      </ul>
      <p>After the migration, run Toolkit, Multi-disk check, phase After, against the new instance.</p>
    </>
  ),

  sles: () => (
    <>
      <H>SLES 11</H>
      <p>
        The SLES 11 kernel (2.6.27) has no <code>virtio_scsi</code>. On VME it boots from SATA disks (driver <code>ahci</code>) with an e1000
        NIC. The precheck kit's SLES 11 script prepares the guest: device.map, menu.lst and fstab references, <code>INITRD_MODULES</code>,
        <code>mkinitrd</code>, and an <code>ifcfg-eth0</code> without the old MAC binding.
      </p>
      <h4>In a migration job</h4>
      <p>
        With "Switch SLES 11 instances to SATA disks and an e1000 NIC" on, the job stops the new instance and edits its libvirt definition on the
        HVM node: every VirtIO or SCSI disk moves to SATA, the NIC model becomes e1000 and its queues go. The original definition is kept in
        <code> ~/vm-xml/&lt;instance&gt;.xml.bak</code> on the node, the same place the kit script uses, so the kit's rollback works on it.
      </p>
      <h4>After a Veeam restore</h4>
      <p>
        Use Toolkit, SLES 11 convert. Preview shows the kit script's diff; Apply defines it. The kit script changes SCSI disks (what Veeam
        creates). For an instance VME created, whose disks are VirtIO, tick "Also switch VirtIO disks".
      </p>
      <p>Before you start the instance, power off the source VM or disconnect its NIC on VMware to avoid an IP conflict. Then check from the console: <code>ip a</code>, <code>ip route</code>, ping the gateway.</p>
    </>
  ),

  legacy: () => (
    <>
      <H>Older Linux</H>
      <p>
        A Linux guest that lived on VMware for years carries VMware-only settings. On VME they show up as a login prompt where the desktop
        should be, or an interface named <code>eth4</code> that the IP settings do not cover. <code>vme-linux-legacy.sh</code> checks four of them:
      </p>
      <dl className="help-defs">
        <dt>X display driver</dt>
        <dd><code>xorg.conf</code> loads the <code>vmware</code> or <code>vmwlegacy</code> driver, which finds no screen on VME: "no screens found", and GDM gives up. The fix writes a config with the generic <code>vesa</code> driver (<code>cirrus</code> on a Cirrus card); VME's QXL card works with vesa.</dd>
        <dt>VMware Tools at boot</dt>
        <dd>On some guests the Tools service puts its own <code>xorg.conf</code> back at every boot. The fix stops it from starting at boot; nothing is uninstalled.</dd>
        <dt>NIC names (udev)</dt>
        <dd><code>70-persistent-net.rules</code> keeps the VMware MAC as <code>eth0</code>, so the NIC on VME becomes <code>eth1</code> or higher and the <code>ifcfg-eth0</code> settings are not used.</dd>
        <dt>ifcfg HWADDR</dt>
        <dd>On RHEL and CentOS, an <code>ifcfg</code> file with the VMware <code>HWADDR</code> is skipped: the interface stays down.</dd>
      </dl>
      <h4>In a migration job</h4>
      <p>
        With "Prepare older Linux for VME" on (Review and run, stage 1), the before phase runs after the precheck and applies its fixes even
        without the precheck's auto-fix, because none of them changes how the VM runs on VMware. The display driver and VMware Tools are
        still in use there, so the script installs a one-time boot step instead: on the first boot outside VMware it switches X to vesa,
        stops VMware Tools at boot, then removes itself. Its log is <code>/var/lib/vme-precheck/firstboot.log</code>.
      </p>
      <h4>After a Veeam restore, or a VM already moved</h4>
      <p>Toolkit, Older Linux, After migration, over SSH. Backups of every changed file go to <code>/var/lib/vme-precheck/backup</code>. After the X fix, restart the display (<code>rcxdm restart</code> on SLES) or reboot; NIC renaming takes effect at the next reboot.</p>
    </>
  ),

  legacywin: () => (
    <>
      <H>Windows legacy mode</H>
      <p>
        Windows Server 2008 and 2008 R2 (and Windows 7) cannot use the current VirtIO drivers: virtio-win no longer ships them, and drivers
        signed with SHA-2 need SP1 and KB4474419. The precheck kit needs PowerShell 3.0 or later, which these versions only get with SP1 and WMF.
      </p>
      <p>
        Legacy mode avoids VirtIO. The instance gets SATA disks and an e1000 NIC, which Windows supports with its own drivers. On the
        converted disk the job makes the inbox SATA and IDE drivers start at boot (<code>msahci</code>, <code>storahci</code>, <code>intelide</code>,
        <code>pciide</code>, <code>atapi</code>); after provisioning it switches the instance to SATA and e1000 on the HVM host, like SLES 11.
      </p>
      <h4>When it applies</h4>
      <ul>
        <li>Automatic: Windows older than Server 2012. The kit precheck is not run for these; a short role check still runs.</li>
        <li>Always: every Windows VM in the batch, for example a 2012 VM whose drivers you do not want to touch.</li>
        <li>Never: VirtIO for all. Only sensible after SP1, KB4474419 and an older virtio-win version that still has drivers for this Windows.</li>
      </ul>
      <p>SATA and e1000 are slower than VirtIO. For a busy server, plan an upgrade of the guest OS later. Try a clone of the VM first.</p>
    </>
  ),
  agent: () => (
    <>
      <H>VME agent</H>
      <p>
        VME Manager installs its agent from the Manager, over WinRM or SSH, and often stops without saying why. Nodelift installs it from the
        worker instead, with the guest account you pick, and reports each check on the way.
      </p>
      <h4>What happens</h4>
      <ul>
        <li>The worker reads the server from the VME API: OS, IP and the server's apiKey. The key stays on the worker and is masked in every log.</li>
        <li>It signs in to the VM (WinRM 5985 for Windows, SSH 22 for Linux) and checks from inside: TLS 1.2 for .NET on Windows, curl or wget on Linux, name resolution and port 443 to the Appliance URL, and QEMU Guest Agent.</li>
        <li>Install: Windows downloads <code>MorpheusAgentSetup</code> from the Manager and runs msiexec; Linux runs the Manager's install script. The guest login is saved on the server record in VME.</li>
        <li>VME is asked again until it shows the agent. Up to five VMs run at once.</li>
        <li>In a migration job, when the worker cannot reach the VM, VME Manager is asked to install it from its side.</li>
      </ul>
      <h4>When it fails</h4>
      <ul>
        <li>"Download agent script" gives the script for that VM. Run it in the VM as Administrator (PowerShell) or root (bash), then delete it: it holds the VM's agent key.</li>
        <li>The VM must reach the Appliance URL on port 443. The worker can only report this, not fix it.</li>
        <li>No IP in VME: install QEMU Guest Agent, or type the IP in the list.</li>
      </ul>
    </>
  ),
  staticip: () => (
    <>
      <H>Static IP and server roles</H>
      <p>
        On VME the NIC is new hardware with a new MAC. Windows then treats it as a new adapter with DHCP, and the old VMXNET3 adapter stays
        hidden, still holding the old address. Linux configuration bound to the old name or MAC does not apply to the new NIC.
      </p>
      <h4>What "Keep the static IP" does</h4>
      <ul>
        <li>Before the shutdown, the job reads address, prefix, gateway and DNS of each NIC from VMware Tools. The VM must be running.</li>
        <li>Windows: on the converted disk the hidden adapter gives up the address, and a first-boot service sets it on the new adapter, in NIC order. It removes itself once every adapter is set, and tries again on the next boots (up to five) when an adapter is not there yet. Its log is <code>C:\Windows\Temp\nodelift-network.log</code>.</li>
        <li>After provisioning, the network of each instance NIC is compared with the one chosen here. When VME used another network, the instance is stopped before the guest takes a DHCP address there; fix it in VME Manager and click Resume.</li>
        <li>Linux: MAC bindings are removed from ifcfg, NetworkManager and netplan files and from the udev rules. With one NIC, a systemd <code>.link</code> file gives the new NIC its old name, so the existing configuration applies as it was. Every changed file keeps a <code>.nodelift-bak</code> copy.</li>
      </ul>
      <p>With more than one NIC, check names and addresses after the first boot. Never run the source VM next to the copy: both have the same address.</p>
      <h4>Domain controllers</h4>
      <p>
        The role check finds a domain controller, DNS server or Entra Connect server. For a domain controller the static IP is mandatory, the
        source VM's NICs are disconnected in vSphere after the shutdown, and powering the source on again asks you to confirm the VME copy is
        deleted: a DC that ran in both places causes a USN rollback. For production, adding a new DC on VME, moving the FSMO roles and demoting
        the old one is the safer path.
      </p>
      <h4>Entra Connect</h4>
      <p>
        Only one sync server may run per tenant. The job pauses the sync scheduler in the source before the shutdown. After checking the new
        VM, turn it back on there: <code>Set-ADSyncScheduler -SyncCycleEnabled $true</code>, then <code>Start-ADSyncSyncCycle -PolicyType Delta</code>.
      </p>
    </>
  ),
  clusters: () => (
    <>
      <H>Clusters and shared disks</H>
      <p>
        SAP on SUSE HA, Windows failover clusters and similar setups share disks between VMs: a multi-writer VMDK, an RDM, or a SCSI controller
        with bus sharing. They also fence each other, often through the vCenter API. Moving one node breaks all of this: the partner keeps
        writing to the shared disk while it is copied, and VME gets two private copies of what must be one disk.
      </p>
      <p>
        The tool refuses these VMs: shared disks in preflight (with the partner VM named), and Pacemaker, Corosync or SBD found by the role
        check in a Linux guest.
      </p>
      <h4>Moving a cluster</h4>
      <ol className="help-steps">
        <li>Plan it as a project with the application owner. Put the cluster in maintenance mode and stop it on all nodes.</li>
        <li>Detach the shared disks from the nodes in vCenter, then migrate each node's own disks.</li>
        <li>Move the shared disk once, and attach it to the nodes on VME as a shared volume. Whether VME supports a disk shared by two instances must be checked for your version first.</li>
        <li>Reconfigure fencing for KVM (for example <code>fence_virsh</code> or SBD on the shared volume) before the cluster starts.</li>
      </ol>
    </>
  ),
  limits: () => (
    <>
      <H>Large VMs: waits, space, resume</H>
      <p>Limits are on the Worker page, Job limits.</p>
      <h4>Waits</h4>
      <p>
        A wait fails when nothing changes for 30 minutes, not after a fixed time. Provisioning also has an upper bound that grows with the OS
        disk, because VME copies the image first: 30 minutes plus 10 per 100 GB by default. When VME stays in "Finalizing" while the VM already
        runs on the HVM host, the job goes on after 5 minutes. After the upload, the job asks VME for the image status instead of holding the
        request open.
      </p>
      <h4>Space</h4>
      <p>
        The temporary vdisk is thin, but fills with the converted data. A VMFS datastore that reaches 100% pauses every VM on it that writes.
        Before the job starts, the free space is compared with what the VM uses; the job is blocked if the datastore would drop below 10% free.
        During the convert it stops at 5% free and removes the temporary vdisk. The free space of the VME datastore is shown where VME reports it.
      </p>
      <h4>Resume</h4>
      <p>
        A job that fails at the upload, provisioning or HVM host step keeps its converted files: in the work folder, or on the temporary vdisk,
        which then stays attached (Worker page). Resume continues from that step without reading the source VM again, and reuses the image or
        instance that already exists. Data disks are written with a 48-hour limit per disk; a 9 TB disk at 400 Mb/s needs about 50 hours.
      </p>
      <p>
        Downtime is the whole job, because the source is off from the shutdown. For multi-TB file servers, moving the system disk with this tool
        and the data at file level while the source still runs (robocopy, rsync) usually means hours of downtime instead of days.
      </p>
    </>
  ),
  toolkit: () => (
    <>
      <H>Toolkit</H>
      <p>The Toolkit runs the kit scripts on demand, outside a migration job: for VMs moved by Veeam, Zerto or VME's own migration plan, or to check an instance after a job.</p>
      <dl className="help-defs">
        <dt>Multi-disk check, Before</dt>
        <dd>Runs <code>vme-disks</code> inside the source VM through VMware Tools, with a guest account. No network access to the VM is needed.</dd>
        <dt>Multi-disk check, After</dt>
        <dd>Runs it inside the VM on VME: over SSH for Linux (port 22, root or sudo), over WinRM for Windows (port 5985, the built-in Administrator). It brings disks online, restores drive letters, activates LVM and mounts filesystems.</dd>
        <dt>Older Linux</dt>
        <dd>Runs <code>vme-linux-legacy.sh</code> in the same two ways (Linux only): the VMware display driver, VMware Tools at boot, NIC names and <code>HWADDR</code>.</dd>
        <dt>SLES 11 convert</dt>
        <dd>Runs the kit's <code>hvm-sles11-rhellold-convert.sh</code> on an HVM node: preview, apply, roll back.</dd>
      </dl>
      <p>Every run starts with a check. Fixes run only after you tick them and confirm. The full output of each run stays on the page until the server restarts.</p>
    </>
  ),

  windows: () => (
    <>
      <H>Windows drivers</H>
      <p>
        On VME the boot disk sits behind a VirtIO controller. Windows only boots from it when the <code>viostor</code> driver is installed
        and starts with the system (boot-start). Without it the first boot stops with <code>INACCESSIBLE_BOOT_DEVICE</code>.
      </p>
      <h4>Why the precheck alone is not enough</h4>
      <p>
        Windows re-checks boot drivers at every start. When it boots on VMware, where no VirtIO controller exists, it writes a
        <code> StartOverride</code> value that turns the driver off again. So the tool does not reboot a Windows VM after the precheck fixes,
        and it fixes the copy instead of the source.
      </p>
      <h4>What the tool does</h4>
      <ol className="help-steps">
        <li>The precheck confirms or installs the VirtIO drivers inside the running VM (optional fixes).</li>
        <li>After conversion, <code>virt-v2v-in-place</code> adds <code>viostor</code> to the qcow2 copy, using the drivers from the precheck kit.</li>
        <li>The boot registry of the copy is aligned: Start=0 and any StartOverride removed, then read back from disk to confirm.</li>
        <li>If the drivers are still not boot-start, the image is not uploaded and the job stops, so nothing broken reaches VME.</li>
      </ol>
      <p>
        On first boot in VME, Windows installs the remaining drivers and the QEMU guest agent and may restart a few times. Give it a few minutes.
      </p>
      <h4>Before you migrate</h4>
      <ul>
        <li>Use the built-in <code>.\Administrator</code> account for precheck; other admins are limited by UAC.</li>
        <li>Turn off Fast Startup. A hibernated Windows cannot be changed offline.</li>
        <li>Take a snapshot or backup if you let the precheck fix the source VM.</li>
      </ul>
    </>
  ),

  worker: () => (
    <>
      <H>Sizing the worker</H>
      <p>The worker is the Ubuntu VM this tool runs on. Conversion and the Windows driver step are CPU-bound; reading and uploading are network-bound.</p>
      <div className="table-wrap">
        <table className="grid help-table">
          <thead><tr><th /><th>Lab or a few VMs</th><th>Production waves</th></tr></thead>
          <tbody>
            <tr><td>vCPU</td><td>4</td><td>8</td></tr>
            <tr><td>RAM</td><td>8 GB</td><td>16 GB</td></tr>
            <tr><td>System disk</td><td>40 GB</td><td>40 GB</td></tr>
            <tr><td>Work space</td><td>Largest VM disk</td><td>Sum of disks running in parallel, or a temporary vdisk</td></tr>
            <tr><td>Network</td><td>1 GbE</td><td>10 GbE to ESXi and VME</td></tr>
          </tbody>
        </table>
      </div>
      <ul>
        <li><strong>Hardware virtualization.</strong> Turn on "Expose hardware assisted virtualization to the guest" for the worker VM.
          virt-v2v then runs with KVM; without it the Windows driver step is several times slower.</li>
        <li><strong>PVSCSI controller.</strong> Add a VMware Paravirtual SCSI controller for HotAdd. The LSI Logic controller does not report
          removed disks, which leaves stale devices behind.</li>
        <li><strong>One worker per cluster</strong> when you use HotAdd, since the worker host must see the source datastore.</li>
        <li><strong>HVM host access.</strong> For data disks and SLES 11, the worker needs SSH (port 22) to the VME nodes, as root or a user with sudo, with TCP forwarding allowed in sshd.</li>
        <li><strong>Leftover disks.</strong> If a hard disk stays attached to the worker after a failed job, detach it on the Worker page.
          For a HotAdd source disk, choose "Remove from virtual machine" in vSphere, never "Delete files from datastore".</li>
      </ul>
    </>
  ),

  about: ({ version, demo }) => (
    <>
      <H>About</H>
      <p className="help-product">Nodelift Migration Tools</p>
      <p>Version <span className="mono">{version || 'dev'}</span>{demo ? ', running in demo mode with simulated sources' : ''}.</p>
      <p>Cold migration of VMs from VMware vSphere to KVM-based HPE VM Essentials.</p>
      <p>Tool idea by hfzhakim.</p>
      <h4>Notes</h4>
      <ul>
        <li>Independent tool, not affiliated with or endorsed by HPE or Broadcom. VMware, vSphere and HPE VM Essentials are trademarks of their owners.</li>
      </ul>
    </>
  ),
};
