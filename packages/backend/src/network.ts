import { isIP } from "node:net";

export function networkConfig(env: NodeJS.ProcessEnv): { address: string; hostname?: string } {
  const address = env.TAILSCALE_IP;
  const hostname = env.TAILSCALE_HOSTNAME;
  if (address === undefined && hostname === undefined) return { address: "127.0.0.1" };
  if (!address || !hostname) throw new Error("TAILSCALE_IP and TAILSCALE_HOSTNAME must both be set");

  const octets = address.split(".").map(Number);
  if (isIP(address) !== 4 || octets[0] !== 100 || octets[1] < 64 || octets[1] > 127) {
    throw new Error("TAILSCALE_IP must be a Tailscale IPv4 address in 100.64.0.0/10");
  }
  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error("TAILSCALE_HOSTNAME must be a DNS hostname without a port");
  }
  return { address, hostname: hostname.toLowerCase() };
}
