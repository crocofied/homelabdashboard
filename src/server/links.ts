import type { PortMapping } from '../shared/types.ts';

/** Bekannte Ports ohne Weboberfläche. */
const NOT_WEB = new Set([
  21, 22, 25, 53, 67, 68, 69, 110, 123, 137, 138, 139, 143, 161, 162, 389, 445, 465, 514, 546, 547, 587, 636, 853, 873,
  993, 995, 1883, 2049, 2375, 2376, 3306, 3478, 5060, 5061, 5432, 5433, 5671, 5672, 6379, 8883, 9092, 11211, 25565, 27017, 51820,
]);
const HTTPS_PORTS = new Set([443, 4443, 8006, 8443, 9443, 10443]);
const PREFERRED = [80, 443, 8080, 3000, 8000, 8443, 9443, 5000, 8081];

/** Der Port im Container verrät den Dienst; der veröffentlichte ist oft willkürlich gewählt. */
const isHttps = (p: PortMapping): boolean => HTTPS_PORTS.has(p.privatePort) || p.publicPort === 443;

export function suggestLinks(ports: PortMapping[], hostAddress: string): string[] {
  const host = hostAddress.includes(':') && !hostAddress.startsWith('[') ? `[${hostAddress}]` : hostAddress;
  const rank = (p: PortMapping) => {
    const i = PREFERRED.indexOf(p.privatePort);
    return i === -1 ? PREFERRED.length : i;
  };
  const urls = ports
    .filter((p) => p.proto === 'tcp' && !NOT_WEB.has(p.privatePort) && !NOT_WEB.has(p.publicPort))
    .filter((p) => !p.ip.startsWith('127.') && p.ip !== '::1')
    .sort((a, b) => rank(a) - rank(b) || a.publicPort - b.publicPort)
    .map((p) => {
      const scheme = isHttps(p) ? 'https' : 'http';
      const bound = p.ip === '0.0.0.0' || p.ip === '::' || p.ip === '' ? host : p.ip.includes(':') ? `[${p.ip}]` : p.ip;
      const standard = (scheme === 'http' && p.publicPort === 80) || (scheme === 'https' && p.publicPort === 443);
      return `${scheme}://${bound}${standard ? '' : `:${p.publicPort}`}`;
    });
  return [...new Set(urls)];
}

/** Lässt nur http(s) zu, damit ein Link nie Skript ausführen kann. */
export function cleanUrl(value: string): string | null {
  const text = value.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href.replace(/^([^/]+\/\/[^/]+)\/$/, '$1') : null;
  } catch {
    return null;
  }
}
