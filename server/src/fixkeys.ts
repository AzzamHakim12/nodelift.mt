// Fix keys understood by the precheck kit (-Fix key1,key2 / --fix=key1,key2).
// Shared by the server and the web UI, so this file must stay free of Node imports.

export interface FixKey { key: string; label: string; note?: string }
export interface FixGroup { id: 'windows' | 'linux' | 'sles11'; title: string; keys: FixKey[] }

export const FIX_GROUPS: FixGroup[] = [
  {
    id: 'windows', title: 'Windows',
    keys: [
      { key: 'storage', label: 'VirtIO storage driver as boot-start', note: 'Without this, Windows fails to boot in VME.' },
      { key: 'guesttools', label: 'virtio-win guest tools package', note: 'Network, balloon and guest agent drivers.' },
    ],
  },
  {
    id: 'linux', title: 'Linux',
    keys: [
      { key: 'virtio', label: 'VirtIO drivers in initramfs', note: 'Without this, Linux fails to boot in VME.' },
      { key: 'agent', label: 'Install qemu-guest-agent', note: 'Needs repository access from the VM.' },
      { key: 'fstab', label: 'fstab to UUID', note: 'An fstab backup is made automatically. Also applies to SLES 11.' },
    ],
  },
  {
    id: 'sles11', title: 'SLES 11 / older RHEL',
    keys: [
      { key: 'devicemap', label: 'device.map: by-id to /dev/sdX' },
      { key: 'menulst', label: 'menu.lst: root/resume by-id to /dev/sdXN' },
      { key: 'modules', label: 'Fix INITRD_MODULES' },
      { key: 'mkinitrd', label: 'Run mkinitrd', note: 'Can take a while on servers with long uptime.' },
      { key: 'udev', label: 'Empty 70-persistent-net.rules', note: 'The NIC becomes eth0 in VME.' },
      { key: 'ifcfg', label: 'ifcfg-eth0 from the production NIC, without the old MAC binding' },
    ],
  },
];

export const ALL_FIX_KEYS = [...new Set(FIX_GROUPS.flatMap((g) => g.keys.map((k) => k.key)))];
