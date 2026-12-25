# FileSharing

Desktop file sharing between PCs on the same Wi-Fi, Ethernet, or hotspot network.

## Transfer protocol

Files are split into 4 MiB chunks and sent concurrently over up to four TCP connections per file. Each chunk is SHA-256 checked by the receiver, acknowledged before sender progress advances, and retried up to two times if a connection fails. Files are written to temporary paths and moved into place only after every chunk arrives successfully. Up to four files are transferred concurrently.

Both PCs must run compatible versions of the app because chunked TCP transfer replaces the previous single-stream protocol. The listener uses TCP port `47652` by default. Allow inbound connections to that port through the receiving PC's firewall. Received files are saved in the app's working directory with the prefix `received_`. Transfers are not application-encrypted; use a trusted local network or hotspot.

If another app instance already uses port `47652`, an additional instance binds an available port and remains discoverable locally. For transfers between different PCs, use the instance listening on the standard port unless you have configured the same custom port on both ends.

## Finding devices

Devices are discovered automatically over the local network using Bonjour and a private-subnet probe. VMware NAT and host-only networking may isolate a guest or block multicast discovery; use **Bridged** networking for access to other LAN devices. When discovery is blocked, enter the receiving PC's IPv4 address and port manually.

## Development

```powershell
npm install
npm test
npm start
```
