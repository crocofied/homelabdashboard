// Gemeinsame Typen von Server und Oberfläche.

export type HostType = 'proxmox' | 'docker';
export type ItemKind = 'node' | 'guest' | 'container' | 'storage' | 'link';
export type Action = 'start' | 'stop' | 'restart';

/**
 * ok       läuft
 * down     gestoppt, abgestürzt oder "unhealthy"
 * starting Übergang (Healthcheck läuft noch, Backup) – weder Ausfall noch Entwarnung
 * unknown  keine aktuellen Daten, weil der Host nicht erreichbar ist
 */
export type ItemStatus = 'ok' | 'down' | 'starting' | 'unknown';
export type HostStatus = 'ok' | 'connecting' | 'unreachable';

export interface Metrics {
  /** Anteil 0..1 */
  cpu: number | null;
  cpus: number | null;
  mem: number | null;
  maxMem: number | null;
  /** Bei VMs kennt Proxmox die Belegung nicht, nur die Größe. */
  disk: number | null;
  maxDisk: number | null;
  uptime: number | null;
}

export interface PortMapping {
  ip: string;
  publicPort: number;
  privatePort: number;
  proto: string;
}

export interface GuestInfo {
  vmid: number;
  type: 'lxc' | 'qemu';
  node: string;
  ips: string[];
}

export interface ContainerInfo {
  id: string;
  image: string;
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  /** Docker-Text, z. B. "Up 3 hours (healthy)" */
  statusText: string;
  ports: PortMapping[];
  project: string | null;
  service: string | null;
  oneoff: boolean;
}

export interface StorageInfo {
  /** Bei gemeinsam genutztem Speicher einer von mehreren Nodes */
  node: string;
  shared: boolean;
  type: string;
}

/** Ein Objekt, wie eine Quelle es liefert – ohne eigene Anpassungen. */
export interface RawItem {
  key: string;
  kind: ItemKind;
  name: string;
  status: ItemStatus;
  /** Rohzustand, z. B. running, exited, unhealthy, offline */
  state: string;
  metrics?: Metrics;
  nodeIps?: string[];
  guest?: GuestInfo;
  container?: ContainerInfo;
  storage?: StorageInfo;
  /** Zeitpunkt der letzten echten Daten, falls status === 'unknown' */
  staleAt?: number | null;
}

export interface IconRef {
  kind: 'brand' | 'text';
  /** Slug bei brand, sonst Emoji oder Kürzel */
  value: string;
  /** Markenfarbe ohne # */
  color?: string;
}

/** Ergebnis der letzten Prüfung der Weboberfläche */
export interface ProbeView {
  status: 'pending' | 'ok' | 'fail';
  at: number | null;
  ms: number | null;
  /** HTTP-Status oder Fehlertext. Bei pending gesetzt, solange ein gestarteter Dienst noch nicht antwortet. */
  detail: string | null;
  /** Hat diese Adresse schon einmal geantwortet? Nur dann gilt Schweigen als Ausfall. */
  everOk: boolean;
}

export interface ItemView extends RawItem {
  /** 0 bei eigenen Links */
  hostId: number;
  displayName: string;
  icon: IconRef;
  /** Wirksamer Link oder null */
  url: string | null;
  urlSource: 'auto' | 'custom' | 'none';
  urlSuggestions: string[];
  visible: boolean;
  favorite: boolean;
  muted: boolean;
  /** Meldet sich auch während der Ruhezeit */
  important: boolean;
  groupId: number | null;
  position: number | null;
  probe: ProbeView | null;
  /** Belegung über der Warnschwelle */
  diskFull: boolean;
  /** Was manuell gesetzt ist; null = automatisch */
  custom: { name: string | null; icon: string | null; url: string | null; visible: boolean | null; probe: boolean | null };
  selfStopped: boolean;
  downSince: number | null;
  /** Gesetzt, wenn Aktionen für dieses Objekt gesperrt sind */
  protectedReason: string | null;
}

export interface HostAddress {
  url: string;
  fingerprint: string | null;
}

export interface HostView {
  id: number;
  type: HostType;
  name: string;
  addresses: HostAddress[];
  tokenId: string | null;
  hasSecret: boolean;
  actionsEnabled: boolean;
  muted: boolean;
  status: HostStatus;
  error: string | null;
  lastDataAt: number | null;
  unreachableSince: number | null;
  version: string | null;
  clusterName: string | null;
  /** auto = per IP, none = bewusst eigenständig, manual = von Hand gesetzt */
  parentMode: 'auto' | 'none' | 'manual';
  /** Schlüssel des LXC, der VM oder des Nodes, auf dem dieser Docker-Host läuft */
  parentKey: string | null;
  maintenanceUntil: number | null;
  /** false = Socket-Proxy gibt die Auslastung der Container nicht frei */
  statsAvailable: boolean | null;
}

export interface GroupView { id: number; name: string; position: number }

export interface JobView {
  id: number;
  key: string;
  label: string;
  action: Action;
  status: 'running' | 'ok' | 'error';
  message: string | null;
  startedAt: number;
}

export interface Meta {
  demo: boolean;
  alertDelaySeconds: number;
  ntfyReady: boolean;
  ntfyError: string | null;
  watchdogError: string | null;
  /** Wartung für alles */
  maintenanceUntil: number | null;
  /** Ändert sich, sobald der Verlauf neue Einträge hat */
  historyRevision: number;
}

export interface FullState {
  hosts: Record<string, HostView>;
  items: Record<string, ItemView>;
  jobs: Record<string, JobView>;
  groups: Record<string, GroupView>;
  meta: Meta;
}

export type StatePatch = {
  [C in 'hosts' | 'items' | 'jobs' | 'groups']?: Record<string, FullState[C][string] | null>;
} & { meta?: Meta };

export interface SessionInfo {
  needsSetup: boolean;
  authenticated: boolean;
  demo: boolean;
  /** Für die aufgerufene Adresse ist ein Passkey hinterlegt */
  passkey: boolean;
}

export interface HostInput {
  id?: number;
  type: HostType;
  name: string;
  addresses: HostAddress[];
  tokenId?: string | null;
  /** Leer lassen = gespeicherten Token behalten */
  secret?: string | null;
  actionsEnabled?: boolean;
  muted?: boolean;
  /** 'auto', 'none' oder Schlüssel des Ziels */
  parent?: string;
}

export interface AddressTest {
  url: string;
  ok: boolean;
  error: string | null;
  /** Fingerprint, den der Server gerade zeigt (nur bei nicht vertrautem Zertifikat) */
  seenFingerprint: string | null;
}

export interface TestResult {
  ok: boolean;
  summary: string;
  addresses: AddressTest[];
  warnings: string[];
  canAct: boolean | null;
}

export interface NotificationSettings {
  enabled: boolean;
  server: string;
  topic: string;
  hasToken: boolean;
}

export interface PrefsPatch {
  name?: string | null;
  icon?: string | null;
  url?: string | null;
  visible?: boolean | null;
  favorite?: boolean;
  muted?: boolean;
  important?: boolean;
  probe?: boolean | null;
  groupId?: number | null;
}

export interface LayoutInput {
  /** 'favorites', Gruppen-ID oder null für "ohne Gruppe" */
  section: 'favorites' | number | null;
  /** Alle Schlüssel des Abschnitts in neuer Reihenfolge */
  keys: string[];
}

export interface MonitoringSettings {
  disk: { enabled: boolean; percent: number };
  /** Uhrzeiten als HH:MM in der Zeitzone des Dashboards */
  quiet: { enabled: boolean; from: string; to: string };
}

export interface WatchdogSettings {
  enabled: boolean;
  hasUrl: boolean;
  /** Nur der Servername; die vollständige Adresse ist ein Geheimnis */
  host: string | null;
  intervalSeconds: number;
  lastOkAt: number | null;
  error: string | null;
}

export interface HistoryEntry {
  id: number;
  key: string;
  title: string;
  kind: string;
  host: string | null;
  cause: string;
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
  /** Warum keine Meldung kam */
  silent: string | null;
}

export interface PasskeyView { id: string; name: string; rpId: string; createdAt: number; lastUsedAt: number | null }
