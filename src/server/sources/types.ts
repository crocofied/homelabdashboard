import type { Action, HostAddress, HostType, RawItem, TestResult } from '../../shared/types.ts';

export interface SourceConfig {
  hostId: number;
  addresses: HostAddress[];
  tokenId: string | null;
  secret: string | null;
  timeoutMs: number;
}

export interface Snapshot {
  items: RawItem[];
  version: string | null;
  clusterName: string | null;
  /** Nur Docker: Gibt der Socket-Proxy die Auslastung frei? null = noch nicht gefragt */
  statsAvailable?: boolean | null;
}

export interface PollOptions {
  /** Auslastung der Container mitlesen. Kostet eine Anfrage pro Container, deshalb nur, wenn jemand zusieht. */
  stats: boolean;
}

/**
 * Eine Quelle kennt genau einen Host. Neue Quellen brauchen nur diese Schnittstelle
 * und einen Eintrag in sources/index.ts.
 */
export interface Source {
  readonly type: HostType;
  /** Wirft HostError, wenn keine verlässlichen Daten vorliegen. */
  poll(previous: RawItem[], options?: PollOptions): Promise<Snapshot>;
  test(): Promise<TestResult>;
  /** Kehrt erst zurück, wenn die Aktion abgeschlossen ist. */
  act(item: RawItem, action: Action): Promise<void>;
  close(): void;
}
