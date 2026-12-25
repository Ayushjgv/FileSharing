# FileSharing

Desktop file sharing between PCs on the same Wi-Fi, Ethernet, or hotspot network.

## Transfer protocol

Files are split into 8 MiB chunks and sent concurrently over up to four TLS 1.2-or-newer connections per file. Larger chunks reduce connection setup and acknowledgement overhead; the receiver also uses a segmented input buffer to avoid repeated copies while assembling packets. Each chunk is SHA-256 checked by the receiver and acknowledged before sender progress advances; failed chunks are retried up to two times. The sender also includes a whole-file SHA-256 checksum, which the receiver verifies before moving a temporary file into its final location. Up to four files are transferred concurrently. The progress display reports the transfer rate in both kbps and Mbps.

Both PCs must run compatible versions of the app because the TLS-secured protocol is not compatible with earlier releases. Each installation creates and stores a self-signed TLS certificate in its Electron user-data directory. Connections encrypt data with TLS but do not independently authenticate the remote certificate; use a trusted local network or hotspot. The listener uses TCP port `47652` by default. Allow inbound connections to that port through the receiving PC's firewall. Received files are saved in the app's working directory with the prefix `received_`.

If another app instance already uses port `47652`, an additional instance binds an available port and remains discoverable locally. For transfers between different PCs, use the instance listening on the standard port unless you have configured the same custom port on both ends.

## Finding devices

Devices are discovered automatically over the local network using Bonjour and a private-subnet probe. VMware NAT and host-only networking may isolate a guest or block multicast discovery; use **Bridged** networking for access to other LAN devices. When discovery is blocked, enter the receiving PC's IPv4 address and port manually.

## Development

```powershell
npm install
npm test
npm start
```

## Export installers

Build the Windows installer on Windows:

```powershell
npm ci
npm run build:win
```

This creates a Windows NSIS installer in `release/`. The installer is currently unsigned; Windows may show a SmartScreen warning until the executable is signed with a trusted code-signing certificate.

Build Linux packages on Linux:

```bash
npm ci
npm run build:linux
```

This creates `.AppImage` and `.deb` packages in `release/`. Linux packages must be built on a Linux host; electron-builder does not support building Linux targets directly from Windows. The **Build desktop apps** GitHub Actions workflow builds Windows and Linux packages on their respective runners. Run it from the Actions tab and download the `FileSharing-win` and `FileSharing-linux` artifacts from the completed workflow run.
