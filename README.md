# FileSharing

Desktop file transfers over a local network or a private Tailscale tailnet.

## Tailnet transfers

1. Install Tailscale on both PCs and sign them in to the same tailnet.
2. Install Node.js and the Tailscale CLI on each PC. The CLI must be available on `PATH`, or set `TAILSCALE_CLI` to its full path.
3. Install app dependencies with `npm install`, then start the app with `npm start`.
4. Use the globe button, refresh devices, select the receiving PC by its Tailscale name, and choose files or a folder.
5. The receiving PC must accept the incoming request before data transfer starts.

The transfer listener uses TCP port `47652` by default on both PCs. Override it with `PORT` only if both devices use the same custom port. Tailscale ACLs and the operating-system firewall must allow the receiver to accept TCP connections on that port. Tailnet transfers require receiver approval. For Windows, an administrator can allow only tailnet source addresses with:

```powershell
New-NetFirewallRule -DisplayName "FileSharing tailnet" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 47652 -RemoteAddress 100.64.0.0/10
```

Tailscale encrypts traffic between tailnet devices and may relay traffic when a direct peer-to-peer route is unavailable. Transfer files are also checked with SHA-256. Received files are stored in the app's working directory. Both sender and receiver need a compatible version of this app for tailnet transfers because the transfer protocol includes explicit receiver approval.

When two app instances run on the same PC, the first uses port `47652` and later instances automatically use an available port. These same-PC instances are discoverable over the local device list and are also shown in the Internet-sharing screen as local apps. Only the instance on the standard tailnet port is reachable by other PCs; close extra instances before receiving over Tailscale.

Device names are visible only to devices allowed by the tailnet's Tailscale access controls; there is no public device directory. Keep Tailscale ACLs restricted to trusted users and devices.

## Development

```powershell
npm install
npm test
npm start
```
