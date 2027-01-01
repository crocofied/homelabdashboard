import type { HostType } from '../../shared/types.ts';
import { DockerSource } from './docker.ts';
import { ProxmoxSource } from './proxmox.ts';
import type { Source, SourceConfig } from './types.ts';

const factories: Record<HostType, (config: SourceConfig) => Source> = {
  proxmox: (config) => new ProxmoxSource(config),
  docker: (config) => new DockerSource(config),
};

export const createSource = (type: HostType, config: SourceConfig): Source => factories[type](config);
