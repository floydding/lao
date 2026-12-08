import { isIP } from "node:net";

function validateHostname(hostname: string, name: string): string {
  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error(`${name} must be a DNS hostname without a port`);
  }
  return hostname.toLowerCase();
}

export function networkConfig(env: NodeJS.ProcessEnv): { address: string; hostname?: string; serveHostname?: string } {
  const address = env.TAILSCALE_IP;
  const hostname = env.TAILSCALE_HOSTNAME;
  const serveHostname = env.TAILSCALE_SERVE_HOSTNAME;
  if (serveHostname !== undefined) {
    if (address !== undefined || hostname !== undefined) throw new Error("TAILSCALE_SERVE_HOSTNAME cannot be combined with TAILSCALE_IP or TAILSCALE_HOSTNAME");
    const validated = validateHostname(serveHostname, "TAILSCALE_SERVE_HOSTNAME");
    if (!validated.endsWith(".ts.net") || validated.split(".").length < 4) {
      throw new Error("TAILSCALE_SERVE_HOSTNAME must be a full Tailscale MagicDNS hostname ending in .ts.net");
    }
    return { address: "127.0.0.1", serveHostname: validated };
  }
  if (address === undefined && hostname === undefined) return { address: "127.0.0.1" };
  if (!address || !hostname) throw new Error("TAILSCALE_IP and TAILSCALE_HOSTNAME must both be set");

  const octets = address.split(".").map(Number);
  if (isIP(address) !== 4 || octets[0] !== 100 || octets[1] < 64 || octets[1] > 127) {
    throw new Error("TAILSCALE_IP must be a Tailscale IPv4 address in 100.64.0.0/10");
  }
  return { address, hostname: validateHostname(hostname, "TAILSCALE_HOSTNAME") };
}
