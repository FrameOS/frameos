import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

// The address a frame is told to dial (`cloud_url` in an ESP32's NVS, an SD
// image, an install command): the deployment's public URL, and on a dev
// server reached as localhost this machine's LAN address. Read by the frames
// SPA's shell (app/frames) and by the flasher's approval page
// (app/device/flasher), which hands it to flash.frameos.net with the claim
// code.

export const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// RFC1918 space, shared by enrollmentOrigin (picking this machine's LAN
// address) and the frames shell's hub-origin injection (recognizing that a request
// arrived through that address).
const rfc1918Prefix = /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/;

// A complete private IPv4 literal — the hostname a dev machine is browsed
// through from elsewhere on its LAN (a phone, a second laptop). Requires the
// full dotted-quad shape, not just the prefix: "10.4.evil.example" is a
// public hostname.
export function isPrivateLanIPv4(hostname: string) {
  return (
    /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) &&
    rfc1918Prefix.test(hostname)
  );
}

// Interfaces a frame on the WiFi cannot reach even when their address is
// RFC1918: VM/Internet-Sharing bridges, container networks, tunnels. macOS
// Internet Sharing's bridge100 (192.168.139.x) once beat the real en0 LAN
// address purely by enumeration order, and every provisioned frame dialed a
// host-only bridge forever.
const virtualInterfacePrefix =
  /^(bridge|vmnet|vboxnet|docker|veth|virbr|utun|tun|tap|zt|ts|tailscale|llw|awdl|anpi|ap)\d*$/i;

// Ask the routing table which source address reaches the internet: connecting
// a UDP socket sends no packets, it only makes the OS pick the outbound
// interface for the destination. Same trick the firmware's primaryIpAddress()
// uses. Returns undefined on machines with no route at all.
function defaultRouteAddress(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const done = (address?: string) => {
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(address);
    };
    socket.once("error", () => done(undefined));
    try {
      socket.connect(53, "8.8.8.8", () => {
        try {
          done(socket.address().address);
        } catch {
          done(undefined);
        }
      });
    } catch {
      done(undefined);
    }
  });
}

// The enrollment origin is written into ESP32 NVS and SD images — a frame on
// the WiFi then dials it. On a dev server reached as localhost that origin is
// useless (the frame would dial itself and never connect), so substitute this
// machine's LAN IPv4, which the device firmware accepts over plain http for
// private-network hosts. Real hostnames are never touched, and with no LAN
// address the localhost origin is kept (still correct for wasm previews).
//
// Which IPv4? The default route's source address when it is RFC1918 — that is
// the LAN the machine actually shares with the frame. When the default route
// goes elsewhere (full-tunnel VPN, carrier NAT), fall back to scanning
// interfaces, preferring RFC1918 addresses on physical-looking interfaces
// over virtual bridges.
export async function enrollmentOrigin(accountOrigin: string): Promise<string> {
  const url = new URL(accountOrigin);
  if (!localHosts.has(url.hostname)) {
    return accountOrigin;
  }
  let lan = await defaultRouteAddress();
  if (!lan || !rfc1918Prefix.test(lan)) {
    const candidates = Object.entries(networkInterfaces())
      .flatMap(([name, entries]) =>
        (entries ?? []).map((entry) => ({ name, ...entry })),
      )
      .filter((entry) => entry.family === "IPv4" && !entry.internal);
    // Prefer RFC1918 space (a machine can also hold carrier or VPN addresses
    // a frame on the home network cannot reach), and within it real NICs over
    // virtual bridges.
    lan = (
      candidates.find(
        (entry) =>
          rfc1918Prefix.test(entry.address) &&
          !virtualInterfacePrefix.test(entry.name),
      ) ??
      candidates.find((entry) => rfc1918Prefix.test(entry.address)) ??
      candidates[0]
    )?.address;
  }
  if (!lan) {
    return accountOrigin;
  }
  url.hostname = lan;
  return url.origin;
}
